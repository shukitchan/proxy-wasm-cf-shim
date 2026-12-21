import { CodecError } from "./errors.js";

export type HeaderPair = [name: string, value: string];

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

export function utf8Encode(text: string): Uint8Array {
  return encoder.encode(text);
}

export function utf8Decode(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/**
 * Serialize header pairs in the proxy-wasm map format:
 * u32 count, then (u32 nameLen, u32 valueLen) per pair, then name\0value\0 per pair. Little endian.
 */
export function encodeHeaderMap(pairs: readonly HeaderPair[]): Uint8Array {
  const encoded = pairs.map(([name, value]) => [utf8Encode(name), utf8Encode(value)] as const);
  let size = 4 + encoded.length * 8;
  for (const [name, value] of encoded) {
    size += name.length + value.length + 2;
  }
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, encoded.length, true);
  let offset = 4;
  for (const [name, value] of encoded) {
    view.setUint32(offset, name.length, true);
    view.setUint32(offset + 4, value.length, true);
    offset += 8;
  }
  for (const [name, value] of encoded) {
    out.set(name, offset);
    offset += name.length;
    out[offset++] = 0;
    out.set(value, offset);
    offset += value.length;
    out[offset++] = 0;
  }
  return out;
}

/** Parse the proxy-wasm map format. Throws CodecError on any inconsistency. */
export function decodeHeaderMap(bytes: Uint8Array): HeaderPair[] {
  if (bytes.length === 0) {
    return [];
  }
  if (bytes.length < 4) {
    throw new CodecError("header map shorter than its count field");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const count = view.getUint32(0, true);
  const headerSize = 4 + count * 8;
  if (headerSize > bytes.length) {
    throw new CodecError(`header map declares ${count} pairs but is ${bytes.length} bytes`);
  }
  const pairs: HeaderPair[] = [];
  let offset = headerSize;
  for (let index = 0; index < count; index++) {
    const nameLength = view.getUint32(4 + index * 8, true);
    const valueLength = view.getUint32(8 + index * 8, true);
    const end = offset + nameLength + valueLength + 2;
    if (end > bytes.length) {
      throw new CodecError("header map pair runs past the end of the buffer");
    }
    const name = utf8Decode(bytes.subarray(offset, offset + nameLength));
    offset += nameLength + 1;
    const value = utf8Decode(bytes.subarray(offset, offset + valueLength));
    offset += valueLength + 1;
    pairs.push([name, value]);
  }
  return pairs;
}

/** Property paths arrive as NUL-terminated segments ("a\0b\0"). Dots are not separators. */
export function decodePropertyPath(bytes: Uint8Array): string[] {
  if (bytes.length === 0) {
    return [];
  }
  const text = utf8Decode(bytes);
  const parts = text.split("\0");
  if (parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

export function encodeU64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt.asUintN(64, value), true);
  return out;
}

export function encodeI64(value: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigInt64(0, BigInt.asIntN(64, value), true);
  return out;
}

export function encodeF64(value: number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setFloat64(0, value, true);
  return out;
}

export function decodeU64(bytes: Uint8Array): bigint {
  if (bytes.length !== 8) {
    throw new CodecError(`expected 8 bytes for u64, got ${bytes.length}`);
  }
  return new DataView(bytes.buffer, bytes.byteOffset, 8).getBigUint64(0, true);
}

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1) {
    return chunks[0] ?? new Uint8Array(0);
  }
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.length;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
