export class ProxyWasmError extends Error {
  override name = "ProxyWasmError";
}

/** A pointer/length pair from the module pointed outside its linear memory. */
export class MemoryAccessError extends ProxyWasmError {
  override name = "MemoryAccessError";
}

/** Header-map or property bytes from the module were malformed. */
export class CodecError extends ProxyWasmError {
  override name = "CodecError";
}

/** The module could not be instantiated or started. */
export class VmStartError extends ProxyWasmError {
  override name = "VmStartError";
}

/** A module export trapped or a hostcall failed while a callback was running. */
export class PluginError extends ProxyWasmError {
  override name = "PluginError";
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
  }
}

/** Thrown by the WASI shim when the module calls proc_exit. */
export class WasiExit extends ProxyWasmError {
  override name = "WasiExit";
  constructor(readonly code: number) {
    super(`module called proc_exit(${code})`);
  }
}

/** The plugin paused a stream and never resumed it within the configured timeout. */
export class PauseTimeoutError extends ProxyWasmError {
  override name = "PauseTimeoutError";
}
