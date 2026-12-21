import { describe, expect, it } from "vitest";
import {
  CodecError,
  HeaderMap,
  decodeHeaderMap,
  decodePropertyPath,
  encodeHeaderMap,
  encodeI64,
} from "../src/index.js";
import { replaceRange } from "../src/body.js";
import { applyAuthority, applyBase } from "../src/url.js";

describe("header map codec", () => {
  it("round-trips pairs including empty values and unicode", () => {
    const pairs: [string, string][] = [
      [":path", "/héllo"],
      ["x-empty", ""],
      ["set-cookie", "a=1"],
      ["set-cookie", "b=2"],
    ];
    expect(decodeHeaderMap(encodeHeaderMap(pairs))).toEqual(pairs);
  });

  it("encodes the documented layout", () => {
    const bytes = encodeHeaderMap([["a", "bc"]]);
    expect([...bytes]).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 0x61, 0, 0x62, 0x63, 0]);
  });

  it("treats an empty buffer as an empty map", () => {
    expect(decodeHeaderMap(new Uint8Array(0))).toEqual([]);
  });

  it("rejects a count that exceeds the buffer", () => {
    expect(() => decodeHeaderMap(Uint8Array.of(9, 0, 0, 0))).toThrow(CodecError);
  });

  it("rejects pair lengths that run past the end", () => {
    const bytes = encodeHeaderMap([["name", "value"]]);
    bytes[8] = 200;
    expect(() => decodeHeaderMap(bytes)).toThrow(CodecError);
  });
});

describe("property path codec", () => {
  it("splits NUL-terminated segments and keeps dots inside segments", () => {
    const bytes = new TextEncoder().encode("request\0headers\0x-a.b\0");
    expect(decodePropertyPath(bytes)).toEqual(["request", "headers", "x-a.b"]);
  });

  it("returns an empty path for empty input", () => {
    expect(decodePropertyPath(new Uint8Array(0))).toEqual([]);
  });
});

describe("integer encoding", () => {
  it("writes little-endian i64", () => {
    expect([...encodeI64(-2n)]).toEqual([254, 255, 255, 255, 255, 255, 255, 255]);
  });
});

describe("HeaderMap", () => {
  it("lowercases names, joins duplicates and replaces in place", () => {
    const map = new HeaderMap([
      ["X-A", "1"],
      ["x-b", "2"],
      ["x-a", "3"],
    ]);
    expect(map.get("x-a")).toBe("1, 3");
    map.replace("X-A", "9");
    expect(map.pairs()).toEqual([
      ["x-a", "9"],
      ["x-b", "2"],
    ]);
    map.remove("x-b");
    expect(map.size).toBe(1);
  });

  it("drops pseudo and hop-by-hop headers when forwarding", () => {
    const map = new HeaderMap([
      [":method", "GET"],
      ["connection", "close"],
      ["content-length", "3"],
      ["x-ok", "yes"],
      ["bad name", "x"],
    ]);
    const { headers, rejected } = map.toHeaders({ forward: true });
    expect([...headers.keys()]).toEqual(["x-ok"]);
    expect(rejected).toEqual(["bad name"]);
  });
});

describe("replaceRange", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const text = (data: Uint8Array) => new TextDecoder().decode(data);

  it("replaces a window", () => {
    expect(text(replaceRange(bytes("hello world"), 6, 5, bytes("there")))).toBe("hello there");
  });

  it("prepends when size is zero and replaces everything when size is huge", () => {
    expect(text(replaceRange(bytes("abc"), 0, 0, bytes("x")))).toBe("xabc");
    expect(text(replaceRange(bytes("abc"), 0, 0xffffffff, bytes("x")))).toBe("x");
  });
});

describe("url helpers", () => {
  it("drops the incoming port when the base has none", () => {
    const url = new URL("http://localhost:8799/path?q=1");
    applyBase(url, new URL("https://example.com"));
    expect(url.href).toBe("https://example.com/path?q=1");
  });

  it("keeps an explicit base port", () => {
    const url = new URL("https://public.example/x");
    applyBase(url, new URL("http://origin.internal:8080"));
    expect(url.href).toBe("http://origin.internal:8080/x");
  });

  it("applies :authority with and without a port and rejects junk", () => {
    const url = new URL("https://a.example:444/x");
    expect(applyAuthority(url, "b.example")).toBe(true);
    expect(url.host).toBe("b.example");
    expect(applyAuthority(url, "c.example:8443")).toBe(true);
    expect(url.host).toBe("c.example:8443");
    expect(applyAuthority(url, "evil.example/path")).toBe(false);
    expect(url.host).toBe("c.example:8443");
  });
});
