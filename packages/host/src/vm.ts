import { ROOT_CONTEXT_ID } from "./constants.js";
import type { AbiVersion, LogLevel } from "./constants.js";
import type { HttpCallResult } from "./context.js";
import { StreamContext } from "./context.js";
import { PluginError, VmStartError, WasiExit } from "./errors.js";
import { buildImports } from "./hostcalls.js";
import { HttpCallManager } from "./http_call.js";
import { WasmMemory } from "./memory.js";
import type { ResolvedOptions } from "./options.js";
import { Metrics, SharedData, SharedQueues } from "./state.js";

type WasmFn = (...args: (number | bigint | boolean)[]) => number | bigint | undefined;

/**
 * One instantiated plugin: the Wasm instance, its root context and all live stream contexts.
 * A Worker isolate holds one VM at a time; every request becomes a stream context on it.
 */
export class ProxyWasmVm {
  readonly rootId = ROOT_CONTEXT_ID;
  readonly memory: WasmMemory;
  readonly abi: AbiVersion;
  readonly contexts = new Map<number, StreamContext>();
  readonly sharedData = new SharedData();
  readonly queues = new SharedQueues();
  readonly metrics = new Metrics();
  readonly httpCalls = new HttpCallManager();
  currentHttpCall: HttpCallResult | null = null;
  tickPeriodMs = 0;
  lastTickAt: number;
  failure: PluginError | null = null;
  failedAt = 0;
  private readonly exports: Record<string, WasmFn>;
  private nextContextId = ROOT_CONTEXT_ID + 1;
  private currentContextId = 0;
  private effectiveContextId = 0;
  private readonly pending = new Set<Promise<unknown>>();
  private readonly warned = new Set<string>();

  constructor(
    module: WebAssembly.Module,
    readonly options: ResolvedOptions,
  ) {
    this.lastTickAt = options.clock();
    const instance = new WebAssembly.Instance(module, buildImports(this, module));
    this.exports = instance.exports as unknown as Record<string, WasmFn>;
    const memory = instance.exports["memory"];
    if (!(memory instanceof WebAssembly.Memory)) {
      throw new VmStartError("module does not export its linear memory");
    }
    const allocate = this.exports["proxy_on_memory_allocate"] ?? this.exports["malloc"];
    if (typeof allocate !== "function") {
      throw new VmStartError("module exports neither proxy_on_memory_allocate nor malloc");
    }
    this.memory = new WasmMemory(memory, (size) => Number(allocate(size)));
    this.abi = detectAbi(this.exports);
  }

  /** Run module initializers and bring the root context up: vm_start then configure. */
  start(): void {
    this.runInitializer();
    this.call("proxy_on_context_create", this.rootId, this.rootId, 0);
    const vmStarted = this.call(
      "proxy_on_vm_start",
      this.rootId,
      this.rootId,
      this.options.vmConfig.length,
    );
    if (!vmStarted) {
      throw new VmStartError("proxy_on_vm_start returned false");
    }
    const configured = this.call(
      "proxy_on_configure",
      this.rootId,
      this.rootId,
      this.options.pluginConfig.length,
    );
    if (!configured) {
      throw new VmStartError("proxy_on_configure returned false");
    }
  }

  private runInitializer(): void {
    const initializer = this.exports["_initialize"] ?? this.exports["_start"];
    if (typeof initializer !== "function") {
      return;
    }
    try {
      initializer();
    } catch (error) {
      if (error instanceof WasiExit && error.code === 0) {
        return;
      }
      throw new VmStartError(`module initializer failed: ${String(error)}`);
    }
  }

  hasExport(name: string): boolean {
    return typeof this.exports[name] === "function";
  }

  /**
   * Invoke a module export on behalf of a context. A trap or a hostcall error marks the whole VM
   * failed, because the module's internal state can no longer be trusted (Envoy does the same).
   */
  call<T = number>(name: string, contextId: number, ...args: (number | bigint | boolean)[]): T {
    if (this.failure) {
      throw this.failure;
    }
    const fn = this.exports[name];
    if (typeof fn !== "function") {
      throw new PluginError(`module has no export ${name}`);
    }
    const previousCurrent = this.currentContextId;
    const previousEffective = this.effectiveContextId;
    this.currentContextId = contextId;
    this.effectiveContextId = contextId;
    try {
      return fn(...args) as T;
    } catch (error) {
      this.fail(new PluginError(`${name} failed: ${describe(error)}`, error));
      throw this.failure;
    } finally {
      this.currentContextId = previousCurrent;
      this.effectiveContextId = previousEffective;
    }
  }

  private fail(error: PluginError): void {
    if (this.failure) {
      return;
    }
    this.failure = error;
    this.failedAt = this.options.clock();
    this.log(4, error.message);
    for (const ctx of this.contexts.values()) {
      ctx.fail(error);
    }
  }

  get activeContext(): StreamContext | null {
    return this.contexts.get(this.effectiveContextId) ?? null;
  }

  setEffectiveContext(contextId: number): boolean {
    if (contextId !== this.rootId && !this.contexts.has(contextId)) {
      return false;
    }
    this.effectiveContextId = contextId;
    return true;
  }

  createStreamContext(
    request: Request,
    now: number,
    extraProperties?: () => Record<string, string | Uint8Array>,
  ): StreamContext {
    const id = this.nextContextId++;
    const cf = ((request as Request & { cf?: Record<string, unknown> }).cf ?? {}) as Record<
      string,
      unknown
    >;
    const ctx = new StreamContext(id, request, cf, now, extraProperties);
    this.contexts.set(id, ctx);
    this.call("proxy_on_context_create", id, id, this.rootId);
    return ctx;
  }

  deleteContext(id: number): void {
    this.contexts.delete(id);
  }

  log(level: LogLevel | number, message: string): void {
    this.options.logger(level as LogLevel, message);
  }

  warnOnce(key: string, message: string): void {
    if (this.warned.has(key)) {
      return;
    }
    this.warned.add(key);
    this.log(3, message);
  }

  /** Keep a promise alive for the fetch handler's waitUntil and surface its errors in the log. */
  track(promise: Promise<unknown>): void {
    const tracked = promise.catch((error: unknown) => {
      this.log(4, `background work failed: ${describe(error)}`);
    });
    this.pending.add(tracked);
    void tracked.finally(() => this.pending.delete(tracked));
  }

  /** Resolve once every tracked promise, including ones added meanwhile, has settled. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending]);
    }
  }

  maybeTick(now: number): void {
    if (this.tickPeriodMs > 0 && now - this.lastTickAt >= this.tickPeriodMs) {
      this.tick(now);
    }
  }

  tick(now: number): void {
    this.lastTickAt = now;
    if (this.hasExport("proxy_on_tick")) {
      this.call("proxy_on_tick", this.rootId, this.rootId);
    }
  }

  deliverHttpCallResponse(token: number, contextId: number, result: HttpCallResult): void {
    if (this.failure) {
      return;
    }
    this.currentHttpCall = result;
    try {
      this.call(
        "proxy_on_http_call_response",
        this.rootId,
        this.rootId,
        token,
        result.headers.size,
        result.body.length,
        result.trailers.size,
      );
    } catch {
      // Already logged by call(); the waiting stream was failed by fail().
    } finally {
      this.currentHttpCall = null;
    }
    void contextId;
  }

  scheduleQueueReady(queueId: number): void {
    this.track(
      Promise.resolve().then(() => {
        if (!this.failure && this.hasExport("proxy_on_queue_ready")) {
          this.call("proxy_on_queue_ready", this.rootId, this.rootId, queueId);
        }
      }),
    );
  }
}

function detectAbi(exports: Record<string, unknown>): AbiVersion {
  if ("proxy_abi_version_0_2_1" in exports) {
    return "0.2.1";
  }
  if ("proxy_abi_version_0_2_0" in exports) {
    return "0.2.0";
  }
  if ("proxy_abi_version_0_1_0" in exports) {
    return "0.1.0";
  }
  throw new VmStartError("module does not export a proxy_abi_version_* marker");
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
