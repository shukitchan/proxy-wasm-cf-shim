import { describe, expect, it } from "vitest";
import httpHeaders from "./fixtures/http_headers.wasm";
import httpConfig from "./fixtures/http_config.wasm";
import { ORIGIN, harness, hasLog, mockService, send, textResponse } from "./helpers.js";

describe("http_headers example", () => {
  it("answers /hello locally and still runs the response callbacks", async () => {
    const h = harness({ module: httpHeaders });
    const { response, body } = await send(
      h,
      new Request(`${ORIGIN}/hello`, { headers: { "x-test": "1" } }),
    );
    expect(response.status).toBe(200);
    expect(body).toBe("Hello, World!\n");
    expect(response.headers.get("hello")).toBe("World");
    expect(response.headers.get("powered-by")).toBe("proxy-wasm");

    expect(hasLog(h.logs, "#2 -> :path: /hello")).toBe(true);
    expect(hasLog(h.logs, "#2 -> :authority: origin.example")).toBe(true);
    expect(hasLog(h.logs, "#2 -> :method: GET")).toBe(true);
    expect(hasLog(h.logs, "#2 -> x-test: 1")).toBe(true);
    expect(hasLog(h.logs, "#2 <- :status: 200")).toBe(true);
    expect(hasLog(h.logs, "#2 <- hello: World")).toBe(true);
    expect(hasLog(h.logs, "#2 completed.")).toBe(true);
  });

  it("forwards other paths upstream with the client's headers and body", async () => {
    const origin = mockService(() =>
      textResponse("created", {
        status: 201,
        headers: { "x-origin": "1", "content-type": "text/plain" },
      }),
    );
    const h = harness({ module: httpHeaders, upstream: origin });

    const { response, body } = await send(
      h,
      new Request("https://public.example/api?x=1", {
        method: "POST",
        headers: { "x-client": "abc" },
        body: "payload",
      }),
    );
    expect(response.status).toBe(201);
    expect(body).toBe("created");
    expect(response.headers.get("x-origin")).toBe("1");
    expect(hasLog(h.logs, "#2 <- x-origin: 1")).toBe(true);
    expect(hasLog(h.logs, "#2 completed.")).toBe(true);

    const forwarded = origin.calls[0]!;
    expect(forwarded.request.method).toBe("POST");
    expect(new URL(forwarded.request.url).pathname + new URL(forwarded.request.url).search).toBe(
      "/api?x=1",
    );
    expect(forwarded.request.headers.get("x-client")).toBe("abc");
    expect(forwarded.body).toBe("payload");
  });

  it("gives every request its own context id", async () => {
    const h = harness({ module: httpHeaders });
    await send(h, new Request(`${ORIGIN}/hello`));
    await send(h, new Request(`${ORIGIN}/hello`));
    expect(hasLog(h.logs, "#2 completed.")).toBe(true);
    expect(hasLog(h.logs, "#3 completed.")).toBe(true);
  });
});

describe("http_config example", () => {
  it("hands the plugin configuration to on_configure", async () => {
    const origin = mockService(() => textResponse("ok"));
    const h = harness({ module: httpConfig, pluginConfig: "configured-value", upstream: origin });
    const { response } = await send(h, new Request("https://public.example/"));
    expect(response.status).toBe(200);
    expect(response.headers.get("custom-header")).toBe("configured-value");
  });
});
