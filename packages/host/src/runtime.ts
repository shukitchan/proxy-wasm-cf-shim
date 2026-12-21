import { Action } from "./constants.js";
import { filterBody, readAll, BodyTooLargeError } from "./body.js";
import type { LocalResponse, StreamContext } from "./context.js";
import { HeaderMap } from "./headers.js";
import type {
  ProxyWasmHandlerOptions,
  ResolvedOptions,
  UpstreamResolver,
  UpstreamTarget,
} from "./options.js";
import { resolveOptions } from "./options.js";
import { applyAuthority, applyBase } from "./url.js";
import { ProxyWasmVm } from "./vm.js";

export interface ProxyWasmHandler<Env = unknown> {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
  /** Cron Trigger entry point: forces proxy_on_tick. */
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void>;
  /** Instantiate and start the VM without serving a request. Idempotent. */
  init(env: Env): Promise<void>;
  /** Force proxy_on_tick now. */
  tick(env: Env): Promise<void>;
}

const BODYLESS_STATUS = new Set([101, 204, 205, 304]);

/**
 * Build the Worker handler for one plugin module. The VM is created lazily on the first request
 * (or `init`) and reused by every request the isolate serves afterwards.
 */
export function createProxyWasmHandler<Env = unknown>(
  options: ProxyWasmHandlerOptions<Env>,
): ProxyWasmHandler<Env> {
  let resolved: Promise<ResolvedOptions> | null = null;
  let vm: ProxyWasmVm | null = null;
  let starting: Promise<ProxyWasmVm> | null = null;
  let lastFailureAt = Number.NEGATIVE_INFINITY;

  const getOptions = (env: Env): Promise<ResolvedOptions> => {
    resolved ??= resolveOptions(options, env);
    return resolved;
  };

  const startVm = async (opts: ResolvedOptions): Promise<ProxyWasmVm> => {
    const fresh = new ProxyWasmVm(options.module, opts);
    if (opts.sharedDataStore) {
      await fresh.sharedData.load(opts.sharedDataStore);
    }
    fresh.start();
    return fresh;
  };

  const getVm = async (env: Env): Promise<ProxyWasmVm | null> => {
    const opts = await getOptions(env);
    if (vm?.failure) {
      lastFailureAt = vm.failedAt;
      vm = null;
    }
    if (vm) {
      return vm;
    }
    const now = opts.clock();
    if (now - lastFailureAt < opts.recreateDelayMs) {
      return null;
    }
    starting ??= startVm(opts).finally(() => {
      starting = null;
    });
    try {
      vm = await starting;
      return vm;
    } catch (error) {
      lastFailureAt = now;
      opts.logger(4, `plugin VM failed to start: ${String(error)}`);
      return null;
    }
  };

  const afterRequest = (ctx: ExecutionContext, active: ProxyWasmVm, opts: ResolvedOptions) => {
    ctx.waitUntil(active.drain());
    if (opts.sharedDataStore) {
      ctx.waitUntil(active.sharedData.flush(opts.sharedDataStore));
    }
    if (opts.metricsSink) {
      ctx.waitUntil(Promise.resolve(opts.metricsSink(active.metrics.snapshot())));
    }
  };

  return {
    async init(env) {
      await getVm(env);
    },

    async tick(env) {
      const opts = await getOptions(env);
      const active = await getVm(env);
      active?.tick(opts.clock());
    },

    async scheduled(_controller, env, ctx) {
      const opts = await getOptions(env);
      const active = await getVm(env);
      if (!active) {
        return;
      }
      try {
        active.tick(opts.clock());
      } finally {
        afterRequest(ctx, active, opts);
      }
    },

    async fetch(request, env, ctx) {
      const opts = await getOptions(env);
      const active = await getVm(env);
      if (!active) {
        return failResponse(request, env, opts, "plugin VM unavailable");
      }
      try {
        active.maybeTick(opts.clock());
        const extra = opts.properties ? () => opts.properties!(request, env) : undefined;
        const stream = active.createStreamContext(request, opts.clock(), extra);
        return await runStream(active, stream, env, ctx, opts);
      } catch (error) {
        return failResponse(request, env, opts, String(error));
      } finally {
        afterRequest(ctx, active, opts);
      }
    },
  };
}

async function runStream(
  vm: ProxyWasmVm,
  stream: StreamContext,
  env: unknown,
  ctx: ExecutionContext,
  opts: ResolvedOptions,
): Promise<Response> {
  const request = stream.request;
  const upstream = await requestPhase(vm, stream, env, opts);
  let response = upstream.response;
  if (upstream.generated || response.webSocket) {
    ctx.waitUntil(finalize(vm, stream, opts));
    return response;
  }

  stream.beginResponse(response);
  await headersPhase(vm, stream, "response", response.body === null, opts);
  const local = stream.takeLocalResponse();
  if (local) {
    response = buildLocalResponse(local, request.method);
    stream.beginResponse(response);
  }

  const { headers, rejected } = stream.responseHeaders.toHeaders({ forward: false });
  warnRejected(vm, rejected, "response");
  const status = responseStatus(stream, response);
  const bodyless =
    response.body === null || request.method === "HEAD" || BODYLESS_STATUS.has(status);
  if (bodyless) {
    ctx.waitUntil(finalize(vm, stream, opts));
    return new Response(null, { status, headers });
  }

  const filtered = filterBody(
    {
      vm,
      ctx: stream,
      direction: "response",
      mode: opts.bodyMode.response,
      maxBuffered: opts.maxBufferedBody,
      pauseTimeoutMs: opts.pauseTimeoutMs,
      failOpen: opts.failOpen,
    },
    response.body!,
  );
  ctx.waitUntil(filtered.done.then(() => finalize(vm, stream, opts)));
  return new Response(filtered.readable, { status, headers });
}

interface RequestPhaseResult {
  response: Response;
  /** True when the shim produced the response itself; it then skips the plugin's response phase. */
  generated: boolean;
}

/** Request headers, request body and the upstream fetch. Returns the response to filter. */
async function requestPhase(
  vm: ProxyWasmVm,
  stream: StreamContext,
  env: unknown,
  opts: ResolvedOptions,
): Promise<RequestPhaseResult> {
  const request = stream.request;
  await headersPhase(vm, stream, "request", request.body === null, opts);
  let local = stream.takeLocalResponse();
  if (local) {
    return { response: buildLocalResponse(local, request.method), generated: false };
  }
  if (stream.closed.request) {
    return { response: new Response("stream closed by plugin", { status: 500 }), generated: true };
  }

  let body: BodyInit | null = null;
  if (request.body !== null) {
    const filtered = filterBody(
      {
        vm,
        ctx: stream,
        direction: "request",
        mode: opts.bodyMode.request,
        maxBuffered: opts.maxBufferedBody,
        pauseTimeoutMs: opts.pauseTimeoutMs,
        failOpen: opts.failOpen,
      },
      request.body,
    );
    if (opts.bodyMode.request === "buffered") {
      try {
        const bytes = await readAll(filtered.readable, opts.maxBufferedBody);
        stream.bodyBytes.request = bytes.length;
        body = bytes;
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          return {
            response: new Response("request body too large", { status: 413 }),
            generated: true,
          };
        }
        throw error;
      }
      local = stream.takeLocalResponse();
      if (local) {
        return { response: buildLocalResponse(local, request.method), generated: false };
      }
    } else {
      body = filtered.readable;
    }
  }

  const target = await resolveUpstream(opts.upstream, request, env);
  const upstreamRequest = buildUpstreamRequest(vm, stream, body, target);
  return { response: await upstreamFetch(vm, upstreamRequest, target), generated: false };
}

async function headersPhase(
  vm: ProxyWasmVm,
  stream: StreamContext,
  direction: "request" | "response",
  endOfStream: boolean,
  opts: ResolvedOptions,
): Promise<void> {
  const callback =
    direction === "request" ? "proxy_on_request_headers" : "proxy_on_response_headers";
  const action = vm.call<number>(
    callback,
    stream.id,
    stream.id,
    stream.headers(direction).size,
    endOfStream,
  );
  if (action === Action.Pause) {
    const outcome = await stream.waitForResume(direction, opts.pauseTimeoutMs);
    if (outcome === "timeout") {
      vm.log(3, `${callback} paused stream ${stream.id} and never resumed it`);
      if (!opts.failOpen) {
        stream.setLocalResponse(timeoutResponse());
      }
    }
  }
  if (stream.failure) {
    throw stream.failure;
  }
}

function timeoutResponse(): LocalResponse {
  return {
    status: 504,
    details: "proxy-wasm pause timeout",
    body: new TextEncoder().encode("plugin did not resume the stream\n"),
    headers: [["content-type", "text/plain"]],
    grpcStatus: -1,
  };
}

function buildLocalResponse(local: LocalResponse, method: string): Response {
  const status = local.status >= 200 && local.status <= 599 ? local.status : 500;
  const { headers } = new HeaderMap(local.headers).toHeaders({ forward: false });
  const bodyless = method === "HEAD" || BODYLESS_STATUS.has(status) || local.body.length === 0;
  return new Response(bodyless ? null : local.body, { status, headers });
}

function responseStatus(stream: StreamContext, response: Response): number {
  const pseudo = Number(stream.responseHeaders.get(":status"));
  return Number.isInteger(pseudo) && pseudo >= 200 && pseudo <= 599 ? pseudo : response.status;
}

async function resolveUpstream(
  upstream: UpstreamTarget | UpstreamResolver<unknown> | undefined,
  request: Request,
  env: unknown,
): Promise<UpstreamTarget | undefined> {
  if (typeof upstream === "function") {
    return upstream(request, env);
  }
  return upstream;
}

/** Apply the plugin's header and pseudo-header mutations to the request we send upstream. */
function buildUpstreamRequest(
  vm: ProxyWasmVm,
  stream: StreamContext,
  body: BodyInit | null,
  target: UpstreamTarget | undefined,
): Request {
  const original = stream.request;
  const url = new URL(original.url);
  const pseudo = stream.requestHeaders;
  const method = (pseudo.get(":method") ?? original.method).toUpperCase();

  const path = pseudo.get(":path");
  if (path !== null) {
    const parsed = new URL(path, url);
    if (parsed.origin === url.origin) {
      url.pathname = parsed.pathname;
      url.search = parsed.search;
    } else {
      vm.log(3, `ignoring :path mutation that changes the origin: ${path}`);
    }
  }
  const authority = pseudo.get(":authority");
  if (authority !== null && authority !== url.host && !applyAuthority(url, authority)) {
    vm.log(3, `ignoring invalid :authority mutation: ${authority}`);
  }
  const scheme = pseudo.get(":scheme");
  if (scheme === "http" || scheme === "https") {
    url.protocol = `${scheme}:`;
  }
  if (typeof target === "string") {
    applyBase(url, new URL(target));
  }

  const { headers, rejected } = stream.requestHeaders.toHeaders({ forward: true });
  warnRejected(vm, rejected, "request");
  const init: RequestInit & { cf?: Record<string, unknown> } = {
    method,
    headers,
    redirect: "manual",
  };
  if (body !== null && method !== "GET" && method !== "HEAD") {
    init.body = body;
  }
  if (Object.keys(stream.fetchHints).length > 0) {
    init.cf = { ...stream.fetchHints };
  }
  return new Request(url, init);
}

async function upstreamFetch(
  vm: ProxyWasmVm,
  request: Request,
  target: UpstreamTarget | undefined,
): Promise<Response> {
  try {
    if (target !== undefined && typeof target !== "string") {
      return await target.fetch(request);
    }
    return await fetch(request);
  } catch (error) {
    vm.log(4, `upstream fetch to ${request.url} failed: ${String(error)}`);
    return new Response("upstream unavailable", { status: 502 });
  }
}

/** Fail-open: forward the original request untouched. Fail-closed: answer 500. */
async function failResponse(
  request: Request,
  env: unknown,
  opts: ResolvedOptions,
  reason: string,
): Promise<Response> {
  opts.logger(4, `request failed: ${reason}`);
  if (!opts.failOpen) {
    return new Response("proxy-wasm plugin failure\n", {
      status: 500,
      headers: { "content-type": "text/plain" },
    });
  }
  const target = await resolveUpstream(opts.upstream, request, env);
  const url = new URL(request.url);
  if (typeof target === "string") {
    applyBase(url, new URL(target));
  }
  const forwarded = new Request(url, request);
  try {
    return target !== undefined && typeof target !== "string"
      ? await target.fetch(forwarded)
      : await fetch(forwarded);
  } catch {
    return new Response("upstream unavailable", { status: 502 });
  }
}

/** on_done, on_log, on_delete once the response body has been fully sent. */
async function finalize(
  vm: ProxyWasmVm,
  stream: StreamContext,
  opts: ResolvedOptions,
): Promise<void> {
  if (vm.failure) {
    vm.deleteContext(stream.id);
    return;
  }
  try {
    let done = true;
    if (vm.hasExport("proxy_on_done")) {
      done = Boolean(vm.call("proxy_on_done", stream.id, stream.id));
    }
    if (!done) {
      await stream.waitForDone(opts.doneTimeoutMs);
    }
    if (vm.hasExport("proxy_on_log")) {
      vm.call("proxy_on_log", stream.id, stream.id);
    }
    if (vm.hasExport("proxy_on_delete")) {
      vm.call("proxy_on_delete", stream.id, stream.id);
    }
  } catch (error) {
    vm.log(3, `finalizing stream ${stream.id} failed: ${String(error)}`);
  } finally {
    vm.deleteContext(stream.id);
  }
}

function warnRejected(vm: ProxyWasmVm, rejected: string[], direction: string): void {
  if (rejected.length > 0) {
    vm.log(3, `dropped invalid ${direction} headers from plugin: ${rejected.join(", ")}`);
  }
}
