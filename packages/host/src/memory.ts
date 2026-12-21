import { MemoryAccessError } from "./errors.js";
import { utf8Decode } from "./codec.js";

/**
 * Bounds-checked access to the module's linear memory. Every pointer and length that arrives from
 * the module goes through here, so a buggy or hostile plugin cannot make the host read or write
 * outside the module's own memory.
 */
export class WasmMemory {
  constructor(
    private readonly memory: WebAssembly.Memory,
    private readonly allocate: (size: number) => number,
  ) {}

  get byteLength(): number {
    return this.memory.buffer.byteLength;
  }

  private check(ptr: number, len: number): void {
    if (!Number.isInteger(ptr) || !Number.isInteger(len) || ptr < 0 || len < 0) {
      throw new MemoryAccessError(`invalid pointer/length ${ptr}/${len}`);
    }
    if (ptr + len > this.memory.buffer.byteLength) {
      throw new MemoryAccessError(
        `access [${ptr}, ${ptr + len}) exceeds memory size ${this.memory.buffer.byteLength}`,
      );
    }
  }

  /** Copy bytes out of the module. The copy stays valid if memory grows later. */
  read(ptr: number, len: number): Uint8Array {
    this.check(ptr, len);
    return new Uint8Array(this.memory.buffer, ptr, len).slice();
  }

  readString(ptr: number, len: number): string {
    return utf8Decode(this.read(ptr, len));
  }

  write(ptr: number, bytes: Uint8Array): void {
    this.check(ptr, bytes.length);
    new Uint8Array(this.memory.buffer, ptr, bytes.length).set(bytes);
  }

  writeU32(ptr: number, value: number): void {
    this.check(ptr, 4);
    new DataView(this.memory.buffer).setUint32(ptr, value >>> 0, true);
  }

  writeI32(ptr: number, value: number): void {
    this.check(ptr, 4);
    new DataView(this.memory.buffer).setInt32(ptr, value | 0, true);
  }

  writeU64(ptr: number, value: bigint): void {
    this.check(ptr, 8);
    new DataView(this.memory.buffer).setBigUint64(ptr, BigInt.asUintN(64, value), true);
  }

  readU32(ptr: number): number {
    this.check(ptr, 4);
    return new DataView(this.memory.buffer).getUint32(ptr, true);
  }

  /** Fill a region with random bytes without copying through JS land. */
  fillRandom(ptr: number, len: number): void {
    this.check(ptr, len);
    const view = new Uint8Array(this.memory.buffer, ptr, len);
    for (let offset = 0; offset < len; offset += 65536) {
      crypto.getRandomValues(view.subarray(offset, Math.min(len, offset + 65536)));
    }
  }

  /** Ask the module for a buffer (proxy_on_memory_allocate / malloc) and copy bytes into it. */
  allocateAndWrite(bytes: Uint8Array): number {
    if (bytes.length === 0) {
      return 0;
    }
    const ptr = this.allocate(bytes.length) >>> 0;
    if (ptr === 0) {
      throw new MemoryAccessError(`module failed to allocate ${bytes.length} bytes`);
    }
    this.write(ptr, bytes);
    return ptr;
  }

  /**
   * Common hostcall return convention: allocate in the module, then store pointer and size into
   * the two out-parameters. Empty data is reported as a null pointer and zero size, matching
   * proxy-wasm-cpp-host.
   */
  writeReturnBuffer(ptrPtr: number, sizePtr: number, bytes: Uint8Array | null): void {
    const data = bytes ?? new Uint8Array(0);
    const ptr = this.allocateAndWrite(data);
    if (ptrPtr !== 0) {
      this.writeU32(ptrPtr, ptr);
    }
    if (sizePtr !== 0) {
      this.writeU32(sizePtr, data.length);
    }
  }
}
