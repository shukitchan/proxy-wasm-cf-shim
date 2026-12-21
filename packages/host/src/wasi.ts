import { LogLevel, WasiErrno } from "./constants.js";
import { WasiExit } from "./errors.js";
import type { ProxyWasmVm } from "./vm.js";

/**
 * The subset of wasi_snapshot_preview1 that proxy-wasm plugins built for wasm32-wasip1 import.
 * Nothing here touches a file system or a socket: stdout and stderr go to the logger, the clock is
 * the Worker's, random bytes come from Web Crypto, everything else reports ENOSYS or EBADF.
 */
export function wasiImports(vm: ProxyWasmVm): Record<string, (...args: never[]) => number> {
  const mem = () => vm.memory;
  return {
    fd_write(fd: number, iovsPtr: number, iovsLen: number, nwrittenPtr: number): number {
      if (fd !== 1 && fd !== 2) {
        return WasiErrno.BadFd;
      }
      const chunks: Uint8Array[] = [];
      let total = 0;
      for (let index = 0; index < iovsLen; index++) {
        const base = iovsPtr + index * 8;
        const ptr = mem().readU32(base);
        const len = mem().readU32(base + 4);
        chunks.push(mem().read(ptr, len));
        total += len;
      }
      const text = new TextDecoder().decode(concat(chunks)).replace(/\n$/, "");
      if (text.length > 0) {
        vm.log(fd === 2 ? LogLevel.Error : LogLevel.Info, `[wasi stdio] ${text}`);
      }
      mem().writeU32(nwrittenPtr, total);
      return WasiErrno.Success;
    },
    fd_read(): number {
      return WasiErrno.BadFd;
    },
    fd_close(): number {
      return WasiErrno.Success;
    },
    fd_seek(): number {
      return WasiErrno.BadFd;
    },
    fd_fdstat_get(): number {
      return WasiErrno.BadFd;
    },
    fd_prestat_get(): number {
      return WasiErrno.BadFd;
    },
    fd_prestat_dir_name(): number {
      return WasiErrno.BadFd;
    },
    path_open(): number {
      return WasiErrno.NoSys;
    },
    environ_sizes_get(countPtr: number, bufSizePtr: number): number {
      mem().writeU32(countPtr, 0);
      mem().writeU32(bufSizePtr, 0);
      return WasiErrno.Success;
    },
    environ_get(): number {
      return WasiErrno.Success;
    },
    args_sizes_get(countPtr: number, bufSizePtr: number): number {
      mem().writeU32(countPtr, 0);
      mem().writeU32(bufSizePtr, 0);
      return WasiErrno.Success;
    },
    args_get(): number {
      return WasiErrno.Success;
    },
    clock_time_get(_clockId: number, _precision: bigint, timePtr: number): number {
      mem().writeU64(timePtr, BigInt(Math.trunc(vm.options.clock())) * 1_000_000n);
      return WasiErrno.Success;
    },
    clock_res_get(_clockId: number, resolutionPtr: number): number {
      mem().writeU64(resolutionPtr, 1_000_000n);
      return WasiErrno.Success;
    },
    random_get(ptr: number, len: number): number {
      mem().fillRandom(ptr, len);
      return WasiErrno.Success;
    },
    sched_yield(): number {
      return WasiErrno.Success;
    },
    poll_oneoff(): number {
      return WasiErrno.NoSys;
    },
    proc_exit(code: number): number {
      throw new WasiExit(code);
    },
  };
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
