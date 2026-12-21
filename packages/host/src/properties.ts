import { ListenerDirection, WasmResult } from "./constants.js";
import { encodeF64, encodeI64, utf8Decode, utf8Encode } from "./codec.js";
import type { StreamContext } from "./context.js";
import type { ResolvedOptions } from "./options.js";

const HOSTNAME = /^[A-Za-z0-9.-]{1,253}$/;

function text(value: string | null | undefined): Uint8Array | null {
  return value === null || value === undefined ? null : utf8Encode(value);
}

function int(value: number | bigint): Uint8Array {
  return encodeI64(BigInt(value));
}

function nanos(ms: number): Uint8Array {
  return encodeI64(BigInt(Math.trunc(ms)) * 1_000_000n);
}

function bool(value: boolean): Uint8Array {
  return Uint8Array.of(value ? 1 : 0);
}

function fromUnknown(value: unknown): Uint8Array | null {
  switch (typeof value) {
    case "string":
      return utf8Encode(value);
    case "number":
      return Number.isInteger(value) ? int(value) : encodeF64(value);
    case "bigint":
      return int(value);
    case "boolean":
      return bool(value);
    case "object":
      return value === null ? null : utf8Encode(JSON.stringify(value));
    default:
      return null;
  }
}

/** Walk nested objects such as `request.cf` by path segments. */
function walk(root: unknown, path: readonly string[]): unknown {
  let current: unknown = root;
  for (const segment of path) {
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function requestProperty(
  ctx: StreamContext,
  path: readonly string[],
  now: number,
): Uint8Array | null {
  const url = new URL(ctx.request.url);
  const headers = ctx.requestHeaders;
  switch (path[0]) {
    case "path":
      return text(headers.get(":path") ?? url.pathname + url.search);
    case "url_path":
      return text(url.pathname);
    case "host":
      return text(headers.get(":authority") ?? url.host);
    case "scheme":
      return text(headers.get(":scheme") ?? url.protocol.replace(/:$/, ""));
    case "method":
      return text(headers.get(":method") ?? ctx.request.method);
    case "query":
      return text(url.search.replace(/^\?/, ""));
    case "headers":
      return path.length > 1 ? text(headers.get(path.slice(1).join("."))) : null;
    case "referer":
      return text(headers.get("referer"));
    case "useragent":
      return text(headers.get("user-agent"));
    case "id":
      return text(headers.get("x-request-id") ?? headers.get("cf-ray"));
    case "protocol":
      return text((ctx.cf["httpProtocol"] as string | undefined) ?? "HTTP/1.1");
    case "time":
      return nanos(ctx.startedAt);
    case "duration":
      return nanos(now - ctx.startedAt);
    case "size":
      return int(ctx.bodyBytes.request);
    case "total_size":
      return int(ctx.bodyBytes.request + headerBytes(headers.pairs()));
    default:
      return null;
  }
}

function responseProperty(ctx: StreamContext, path: readonly string[]): Uint8Array | null {
  if (ctx.phase !== "response") {
    return null;
  }
  const headers = ctx.responseHeaders;
  switch (path[0]) {
    case "code":
      return int(Number(headers.get(":status") ?? ctx.response?.status ?? 0));
    case "code_details":
      return text("via_upstream");
    case "flags":
      return int(0);
    case "headers":
      return path.length > 1 ? text(headers.get(path.slice(1).join("."))) : null;
    case "size":
      return int(ctx.bodyBytes.response);
    case "total_size":
      return int(ctx.bodyBytes.response + headerBytes(headers.pairs()));
    default:
      return null;
  }
}

function headerBytes(pairs: readonly [string, string][]): number {
  return pairs.reduce((sum, [name, value]) => sum + name.length + value.length + 4, 0);
}

function sourceAddress(ctx: StreamContext): string | null {
  const ip = ctx.requestHeaders.get("cf-connecting-ip");
  if (ip === null) {
    return null;
  }
  return ip.includes(":") ? `[${ip}]:0` : `${ip}:0`;
}

function connectionProperty(ctx: StreamContext, path: readonly string[]): Uint8Array | null {
  const url = new URL(ctx.request.url);
  switch (path[0]) {
    case "tls_version":
      return text(ctx.cf["tlsVersion"] as string | undefined);
    case "requested_server_name":
      return text(url.hostname);
    case "mtls":
      return bool(Boolean(walk(ctx.cf, ["tlsClientAuth", "certPresented"]) === "1"));
    case "subject_peer_certificate":
      return text(walk(ctx.cf, ["tlsClientAuth", "certSubjectDN"]) as string | undefined);
    case "subject_local_certificate":
      return text(url.hostname);
    default:
      return null;
  }
}

export function getProperty(
  options: ResolvedOptions,
  ctx: StreamContext | null,
  path: readonly string[],
): Uint8Array | null {
  const key = path.join(".");
  const override = ctx?.properties.get(key);
  if (override !== undefined) {
    return override;
  }
  const [head, ...rest] = path;
  switch (head) {
    case "plugin_root_id":
      return text(options.rootId);
    case "plugin_name":
      return text(options.pluginName);
    case "plugin_vm_id":
      return text(options.vmId);
    case "listener_direction":
      return int(ListenerDirection.Inbound);
    case "cluster_name":
      return text(options.clusterName);
    case "node":
      if (rest[0] === "id") {
        return text(options.nodeId);
      }
      return rest[0] === "cluster" ? text(options.clusterName) : null;
  }
  if (ctx === null) {
    return null;
  }
  switch (head) {
    case "request":
      return requestProperty(ctx, rest, options.clock());
    case "response":
      return responseProperty(ctx, rest);
    case "source":
      if (rest[0] === "address") {
        return text(sourceAddress(ctx));
      }
      return rest[0] === "port" ? int(0) : null;
    case "destination": {
      const url = new URL(ctx.request.url);
      const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
      if (rest[0] === "address") {
        return text(`${url.hostname}:${port}`);
      }
      return rest[0] === "port" ? int(port) : null;
    }
    case "connection":
      return connectionProperty(ctx, rest);
    case "cf":
      return fromUnknown(walk(ctx.cf, rest));
    default: {
      const extra = ctx.extraProperty(key);
      if (extra === undefined) {
        return null;
      }
      return typeof extra === "string" ? utf8Encode(extra) : extra;
    }
  }
}

/** Plugin-set properties. `cf.fetch.*` keys steer the upstream fetch; others round-trip. */
export function setProperty(
  ctx: StreamContext | null,
  path: readonly string[],
  value: Uint8Array | null,
): WasmResult {
  if (ctx === null) {
    return WasmResult.BadArgument;
  }
  const key = path.join(".");
  if (path[0] === "cf" && path[1] === "fetch") {
    return setFetchHint(ctx, path[2] ?? "", value === null ? null : utf8Decode(value));
  }
  if (value === null) {
    ctx.properties.delete(key);
  } else {
    ctx.properties.set(key, value);
  }
  return WasmResult.Ok;
}

function setFetchHint(ctx: StreamContext, name: string, value: string | null): WasmResult {
  switch (name) {
    case "cache_ttl": {
      const ttl = value === null ? undefined : Number(value);
      if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 0)) {
        return WasmResult.BadArgument;
      }
      if (ttl === undefined) {
        delete ctx.fetchHints.cacheTtl;
      } else {
        ctx.fetchHints.cacheTtl = ttl;
      }
      return WasmResult.Ok;
    }
    case "cache_everything":
      if (value === null) {
        delete ctx.fetchHints.cacheEverything;
      } else {
        ctx.fetchHints.cacheEverything = value === "true" || value === "1";
      }
      return WasmResult.Ok;
    case "resolve_override":
      if (value !== null && !HOSTNAME.test(value)) {
        return WasmResult.BadArgument;
      }
      if (value === null) {
        delete ctx.fetchHints.resolveOverride;
      } else {
        ctx.fetchHints.resolveOverride = value;
      }
      return WasmResult.Ok;
    default:
      return WasmResult.BadArgument;
  }
}
