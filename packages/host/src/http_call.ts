import { WasmResult } from "./constants.js";
import type { HeaderPair } from "./codec.js";
import { HeaderMap, isValidHeaderName, isValidHeaderValue } from "./headers.js";
import type { HttpCallResult, StreamContext } from "./context.js";
import type { ResolvedOptions, UpstreamTarget } from "./options.js";
import { readAll } from "./body.js";
import type { ProxyWasmVm } from "./vm.js";

const BODYLESS_METHODS = new Set(["GET", "HEAD"]);

function emptyResult(): HttpCallResult {
  return { headers: new HeaderMap(), body: new Uint8Array(0), trailers: new HeaderMap() };
}

function resolveCluster(options: ResolvedOptions, name: string): UpstreamTarget | null {
  const configured = options.clusters[name];
  if (configured !== undefined) {
    return configured;
  }
  if (options.allowUrlClusters && /^https?:\/\//.test(name)) {
    return name;
  }
  return null;
}

function buildCallRequest(
  target: UpstreamTarget,
  headers: readonly HeaderPair[],
  body: Uint8Array | null,
): Request | null {
  const pseudo = new Map<string, string>();
  const plain = new Headers();
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (key.startsWith(":")) {
      pseudo.set(key, value);
      continue;
    }
    if (!isValidHeaderName(key) || !isValidHeaderValue(value) || key === "host") {
      continue;
    }
    plain.append(key, value);
  }
  const method = (pseudo.get(":method") ?? "GET").toUpperCase();
  const path = pseudo.get(":path") ?? "/";
  let url: URL;
  if (typeof target === "string") {
    const base = new URL(target);
    url = new URL(path, base);
    if (url.origin !== base.origin) {
      return null;
    }
  } else {
    const authority = pseudo.get(":authority") ?? "cluster";
    url = new URL(path, `https://${authority}`);
    if (url.host !== authority) {
      return null;
    }
  }
  const init: RequestInit = { method, headers: plain, redirect: "manual" };
  if (body !== null && body.length > 0 && !BODYLESS_METHODS.has(method)) {
    init.body = body;
  }
  return new Request(url, init);
}

/** proxy_http_call: issue the callout with fetch and deliver proxy_on_http_call_response later. */
export class HttpCallManager {
  private nextToken = 1;

  dispatch(
    vm: ProxyWasmVm,
    ctx: StreamContext | null,
    cluster: string,
    headers: readonly HeaderPair[],
    body: Uint8Array | null,
    timeoutMs: number,
  ): { token: number } | { error: WasmResult } {
    const target = resolveCluster(vm.options, cluster);
    if (target === null) {
      vm.log(3, `proxy_http_call to unknown cluster "${cluster}" rejected`);
      return { error: WasmResult.BadArgument };
    }
    const request = buildCallRequest(target, headers, body);
    if (request === null) {
      vm.log(
        3,
        `proxy_http_call to cluster "${cluster}" rejected: path escapes the cluster origin`,
      );
      return { error: WasmResult.BadArgument };
    }
    const token = this.nextToken++;
    const contextId = ctx?.id ?? vm.rootId;
    vm.track(
      this.run(vm, target, request, timeoutMs).then((result) => {
        vm.deliverHttpCallResponse(token, contextId, result);
      }),
    );
    return { token };
  }

  private async run(
    vm: ProxyWasmVm,
    target: UpstreamTarget,
    request: Request,
    timeoutMs: number,
  ): Promise<HttpCallResult> {
    const controller = new AbortController();
    const timer =
      timeoutMs > 0
        ? setTimeout(() => controller.abort("proxy_http_call timeout"), timeoutMs)
        : null;
    try {
      const signalled = new Request(request, { signal: controller.signal });
      const response =
        typeof target === "string" ? await fetch(signalled) : await target.fetch(signalled);
      const body = response.body
        ? await readAll(response.body, vm.options.maxHttpCallBody)
        : new Uint8Array(0);
      return {
        headers: HeaderMap.fromHeaders(response.headers, [[":status", String(response.status)]]),
        body,
        trailers: new HeaderMap(),
      };
    } catch (error) {
      vm.log(3, `proxy_http_call to ${request.url} failed: ${String(error)}`);
      return emptyResult();
    } finally {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
  }
}
