import type { HeaderPair } from "./codec.js";

/** Header names the shim never forwards to an upstream or a client. */
const FORBIDDEN_FORWARD = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "host",
  "content-length",
]);

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const INVALID_VALUE = /[\0\r\n]/;

export function isValidHeaderName(name: string): boolean {
  return name.length > 0 && name.length <= 256 && TOKEN.test(name);
}

export function isValidHeaderValue(value: string): boolean {
  return value.length <= 16384 && !INVALID_VALUE.test(value);
}

/**
 * Ordered, case-insensitive header list in the shape the proxy-wasm ABI expects: pseudo headers
 * (":method", ":path", ...) live in the same map as regular headers.
 */
export class HeaderMap {
  private entries: HeaderPair[] = [];

  constructor(pairs: readonly HeaderPair[] = []) {
    for (const [name, value] of pairs) {
      this.entries.push([name.toLowerCase(), value]);
    }
  }

  /** Build from Fetch `Headers`, preserving separate set-cookie values. */
  static fromHeaders(headers: Headers, pseudo: readonly HeaderPair[] = []): HeaderMap {
    const map = new HeaderMap(pseudo);
    for (const [name, value] of headers) {
      if (name === "set-cookie") {
        continue;
      }
      map.entries.push([name, value]);
    }
    for (const cookie of headers.getSetCookie()) {
      map.entries.push(["set-cookie", cookie]);
    }
    return map;
  }

  get size(): number {
    return this.entries.length;
  }

  pairs(): HeaderPair[] {
    return this.entries.map(([name, value]) => [name, value]);
  }

  /** All values for a name joined with ", " like Envoy, or null if absent. */
  get(name: string): string | null {
    const key = name.toLowerCase();
    const values = this.entries.filter(([entryName]) => entryName === key).map(([, v]) => v);
    return values.length === 0 ? null : values.join(", ");
  }

  has(name: string): boolean {
    const key = name.toLowerCase();
    return this.entries.some(([entryName]) => entryName === key);
  }

  add(name: string, value: string): void {
    this.entries.push([name.toLowerCase(), value]);
  }

  /** Replace every existing value with one value, keeping the first position; add if absent. */
  replace(name: string, value: string): void {
    const key = name.toLowerCase();
    const index = this.entries.findIndex(([entryName]) => entryName === key);
    if (index === -1) {
      this.entries.push([key, value]);
      return;
    }
    this.entries = this.entries.filter(([entryName], i) => i === index || entryName !== key);
    this.entries[index] = [key, value];
  }

  remove(name: string): void {
    const key = name.toLowerCase();
    this.entries = this.entries.filter(([entryName]) => entryName !== key);
  }

  replaceAll(pairs: readonly HeaderPair[]): void {
    this.entries = pairs.map(([name, value]) => [name.toLowerCase(), value]);
  }

  /**
   * Convert to Fetch `Headers`, dropping pseudo headers, hop-by-hop headers and anything that
   * would make the `Headers` constructor throw. Rejected names are returned for logging.
   */
  toHeaders(options: { forward: boolean }): { headers: Headers; rejected: string[] } {
    const headers = new Headers();
    const rejected: string[] = [];
    for (const [name, value] of this.entries) {
      if (name.startsWith(":")) {
        continue;
      }
      if (options.forward && FORBIDDEN_FORWARD.has(name)) {
        continue;
      }
      if (!isValidHeaderName(name) || !isValidHeaderValue(value)) {
        rejected.push(name);
        continue;
      }
      try {
        headers.append(name, value);
      } catch {
        rejected.push(name);
      }
    }
    return { headers, rejected };
  }
}
