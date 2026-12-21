import { describe, expect, it } from "vitest";
import httpBody from "./fixtures/http_body.wasm";
import { harness, mockService, send, textResponse } from "./helpers.js";

describe("http_body example", () => {
  const secret = "this is a secret message";

  it("buffers a streamed response body on Pause and lets the plugin replace it", async () => {
    const origin = mockService(() => textResponse(secret));
    const h = harness({ module: httpBody, upstream: origin });

    const { response, body } = await send(h, new Request("https://public.example/"));
    expect(response.status).toBe(200);
    expect(body).toBe(`Original message body (${secret.length} bytes) redacted.\n`);
    expect(response.headers.has("content-length")).toBe(false);
  });

  it("accumulates several chunks before the plugin sees the whole body", async () => {
    const chunks = ["this is a ", "secret ", "message"];
    const origin = mockService(() => {
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });
    const h = harness({ module: httpBody, upstream: origin });
    const { body } = await send(h, new Request("https://public.example/"));
    expect(body).toBe(`Original message body (${secret.length} bytes) redacted.\n`);
  });

  it("passes other bodies through unchanged", async () => {
    const origin = mockService(() => textResponse("nothing to see"));
    const h = harness({ module: httpBody, upstream: origin });
    const { body } = await send(h, new Request("https://public.example/"));
    expect(body).toBe("nothing to see");
  });

  it("works in buffered response mode too", async () => {
    const origin = mockService(() => textResponse(secret));
    const h = harness({
      module: httpBody,
      upstream: origin,
      bodyMode: { response: "buffered" },
    });
    const { body } = await send(h, new Request("https://public.example/"));
    expect(body).toBe(`Original message body (${secret.length} bytes) redacted.\n`);
  });

  it("refuses request bodies above the buffer limit", async () => {
    const origin = mockService(() => textResponse("unreachable"));
    const h = harness({ module: httpBody, upstream: origin, maxBufferedBody: 8 });
    const { response } = await send(
      h,
      new Request("https://public.example/", { method: "POST", body: "more than eight bytes" }),
    );
    expect(response.status).toBe(413);
    expect(origin.calls).toHaveLength(0);
  });
});
