import { LogLevel } from "./constants.js";
import type { MetricType } from "./constants.js";
import { utf8Encode } from "./codec.js";

/** Anything with a Fetch-shaped `fetch`, such as a Service Binding. */
export interface FetchLike {
  fetch(input: Request): Promise<Response>;
}

export type UpstreamTarget = string | FetchLike;
export type ConfigValue = string | Uint8Array;
export type BodyMode = "buffered" | "streaming";
export type MaybeFromEnv<T, Env> = T | ((env: Env) => T | Promise<T>);
export type UpstreamResolver<Env> = (
  request: Request,
  env: Env,
) => UpstreamTarget | undefined | Promise<UpstreamTarget | undefined>;
export type Logger = (level: LogLevel, message: string) => void;

export interface MetricSnapshot {
  id: number;
  type: MetricType;
  name: string;
  value: bigint;
}

/** Optional persistence for proxy_{get,set}_shared_data. Loaded once per VM, saved after requests. */
export interface SharedDataStore {
  load(): Promise<Record<string, Uint8Array | string>>;
  save(entries: Record<string, Uint8Array>): Promise<void>;
}

export interface ProxyWasmHandlerOptions<Env = unknown> {
  /** The plugin, imported as a `WebAssembly.Module` (wrangler `CompiledWasm` rule). */
  module: WebAssembly.Module;
  pluginConfig?: MaybeFromEnv<ConfigValue, Env>;
  vmConfig?: MaybeFromEnv<ConfigValue, Env>;
  rootId?: string;
  pluginName?: string;
  vmId?: string;
  /**
   * Where filtered requests go. Omitted: the incoming URL (Worker on a route in front of the
   * origin). A URL string replaces scheme and host. A Service Binding receives the request.
   */
  upstream?: UpstreamTarget | UpstreamResolver<Env>;
  /** Cluster names the plugin may pass to proxy_http_call, mapped to a URL or Service Binding. */
  clusters?: MaybeFromEnv<Record<string, UpstreamTarget>, Env>;
  /** Let proxy_http_call target an http(s) URL that is not in `clusters`. Default false. */
  allowUrlClusters?: boolean;
  bodyMode?: { request?: BodyMode; response?: BodyMode };
  /** Largest body the shim buffers for the plugin. Default 1 MiB. */
  maxBufferedBody?: number;
  /** Largest proxy_http_call response body kept for the plugin. Default 4 MiB. */
  maxHttpCallBody?: number;
  /** Longest wait for proxy_continue_stream after a Pause. Default 10 s. */
  pauseTimeoutMs?: number;
  /** Longest wait for proxy_done after proxy_on_done returned false. Default 5 s. */
  doneTimeoutMs?: number;
  /** On plugin failure forward the request unfiltered instead of answering 500. Default false. */
  failOpen?: MaybeFromEnv<boolean, Env>;
  /** Wait this long after a VM failure before instantiating a fresh VM. Default 1 s. */
  recreateDelayMs?: number;
  /** Level reported by proxy_get_log_level and used to drop quieter plugin logs. Default Info. */
  logLevel?: LogLevel;
  /** Receives plugin and shim log lines. Default: console. */
  logger?: Logger;
  /** Time source, mainly for tests. Default Date.now. */
  clock?: () => number;
  /** Extra properties readable through proxy_get_property, keyed by dotted path. */
  properties?: (request: Request, env: Env) => Record<string, string | Uint8Array>;
  nodeId?: string;
  clusterName?: string;
  /** Called with all metric values after each request, for export to Analytics Engine etc. */
  metricsSink?: (metrics: MetricSnapshot[]) => void | Promise<void>;
  sharedDataStore?: SharedDataStore;
}

export interface ResolvedOptions {
  pluginConfig: Uint8Array;
  vmConfig: Uint8Array;
  rootId: string;
  pluginName: string;
  vmId: string;
  upstream: UpstreamTarget | UpstreamResolver<unknown> | undefined;
  clusters: Record<string, UpstreamTarget>;
  allowUrlClusters: boolean;
  bodyMode: { request: BodyMode; response: BodyMode };
  maxBufferedBody: number;
  maxHttpCallBody: number;
  pauseTimeoutMs: number;
  doneTimeoutMs: number;
  failOpen: boolean;
  recreateDelayMs: number;
  logLevel: LogLevel;
  logger: Logger;
  clock: () => number;
  properties: ((request: Request, env: unknown) => Record<string, string | Uint8Array>) | undefined;
  nodeId: string;
  clusterName: string;
  metricsSink: ((metrics: MetricSnapshot[]) => void | Promise<void>) | undefined;
  sharedDataStore: SharedDataStore | undefined;
}

const LEVEL_NAMES = ["trace", "debug", "info", "warn", "error", "critical"] as const;

export function consoleLogger(level: LogLevel, message: string): void {
  const line = `[proxy-wasm] ${LEVEL_NAMES[level] ?? level}: ${message}`;
  if (level >= LogLevel.Error) {
    console.error(line);
  } else if (level === LogLevel.Warn) {
    console.warn(line);
  } else {
    console.log(line);
  }
}

async function fromEnv<T, Env>(
  value: MaybeFromEnv<T, Env> | undefined,
  env: Env,
): Promise<T | undefined> {
  if (typeof value === "function") {
    return (value as (env: Env) => T | Promise<T>)(env);
  }
  return value;
}

function toBytes(value: ConfigValue | undefined): Uint8Array {
  if (value === undefined) {
    return new Uint8Array(0);
  }
  return typeof value === "string" ? utf8Encode(value) : value;
}

export async function resolveOptions<Env>(
  options: ProxyWasmHandlerOptions<Env>,
  env: Env,
): Promise<ResolvedOptions> {
  return {
    pluginConfig: toBytes(await fromEnv(options.pluginConfig, env)),
    vmConfig: toBytes(await fromEnv(options.vmConfig, env)),
    rootId: options.rootId ?? "",
    pluginName: options.pluginName ?? "proxy-wasm-cf-shim",
    vmId: options.vmId ?? "",
    upstream: options.upstream as UpstreamTarget | UpstreamResolver<unknown> | undefined,
    clusters: (await fromEnv(options.clusters, env)) ?? {},
    allowUrlClusters: options.allowUrlClusters ?? false,
    bodyMode: {
      request: options.bodyMode?.request ?? "buffered",
      response: options.bodyMode?.response ?? "streaming",
    },
    maxBufferedBody: options.maxBufferedBody ?? 1 << 20,
    maxHttpCallBody: options.maxHttpCallBody ?? 4 << 20,
    pauseTimeoutMs: options.pauseTimeoutMs ?? 10_000,
    doneTimeoutMs: options.doneTimeoutMs ?? 5_000,
    failOpen: (await fromEnv(options.failOpen, env)) ?? false,
    recreateDelayMs: options.recreateDelayMs ?? 1_000,
    logLevel: options.logLevel ?? LogLevel.Info,
    logger: options.logger ?? consoleLogger,
    clock: options.clock ?? Date.now,
    properties: options.properties as ResolvedOptions["properties"],
    nodeId: options.nodeId ?? "",
    clusterName: options.clusterName ?? "",
    metricsSink: options.metricsSink,
    sharedDataStore: options.sharedDataStore,
  };
}
