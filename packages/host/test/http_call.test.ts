import { describe, expect, it } from "vitest";
import httpAuthRandom from "./fixtures/http_auth_random.wasm";
import { harness, hasLog, mockService, send, textResponse } from "./helpers.js";
import type { MockService, Responder } from "./helpers.js";

function authHarness(httpbin: Responder, overrides: Record<string, unknown> = {}) {
  const origin = mockService(() => textResponse("welcome"));
  const cluster: MockService = mockService(httpbin);
  const h = harness({
    module: httpAuthRandom,
    upstream: origin,
    clusters: { httpbin: cluster },
    ...overrides,
  });
  return { ...h, origin, cluster };
}

const byte = (value: number) => new Response(Uint8Array.of(value), { status: 200 });

describe("http_auth_random example (proxy_http_call + pause/resume)", () => {
  it("resumes the request when the callout body is even", async () => {
    const h = authHarness(() => byte(2));

    const { response, body } = await send(h, new Request("https://public.example/"));
    expect(response.status).toBe(200);
    expect(body).toBe("welcome");
    expect(response.headers.get("powered-by")).toBe("proxy-wasm");
    expect(hasLog(h.logs, "Access granted.")).toBe(true);
    expect(h.cluster.calls).toHaveLength(1);
    expect(h.cluster.calls[0]!.request.url).toBe("https://httpbin.org/bytes/1");
    expect(h.cluster.calls[0]!.request.method).toBe("GET");
    expect(h.origin.calls).toHaveLength(1);
  });

  it("sends the plugin's 403 when the callout body is odd", async () => {
    const h = authHarness(() => byte(1));

    const { response, body } = await send(h, new Request("https://public.example/"));
    expect(response.status).toBe(403);
    expect(body).toBe("Access forbidden.\n");
    expect(response.headers.get("powered-by")).toBe("proxy-wasm");
    expect(hasLog(h.logs, "Access forbidden.")).toBe(true);
    expect(h.origin.calls).toHaveLength(0);
  });

  it("delivers an empty callout response when the cluster fails", async () => {
    const h = authHarness(() => {
      throw new Error("boom");
    });

    const { response } = await send(h, new Request("https://public.example/"));
    expect(response.status).toBe(403);
    expect(hasLog(h.logs, "proxy_http_call to https://httpbin.org/bytes/1 failed")).toBe(true);
  });

  it("answers 504 when the plugin never resumes within pauseTimeoutMs", async () => {
    const h = authHarness(
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return byte(2);
      },
      { pauseTimeoutMs: 50 },
    );

    const { response } = await send(h, new Request("https://public.example/"));
    expect(response.status).toBe(504);
    expect(hasLog(h.logs, "never resumed")).toBe(true);
  });

  it("rejects callouts to clusters that are not configured", async () => {
    const origin = mockService(() => textResponse("welcome"));
    const h = harness({ module: httpAuthRandom, upstream: origin, clusters: {} });
    const { response } = await send(h, new Request("https://public.example/"));
    // dispatch_http_call(...).unwrap() panics on BadArgument, which fails the VM.
    expect(response.status).toBe(500);
    expect(hasLog(h.logs, 'unknown cluster "httpbin"')).toBe(true);
  });
});
