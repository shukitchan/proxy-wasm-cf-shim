import { describe, expect, it } from "vitest";
import helloWorld from "./fixtures/hello_world.wasm";
import { ORIGIN, harness, hasLog, mockService, send, textResponse } from "./helpers.js";

describe("VM lifecycle with hello_world", () => {
  it("starts the VM and runs vm_start", async () => {
    const h = harness({ module: helloWorld });
    await h.handler.init({});
    expect(hasLog(h.logs, "Hello, World!")).toBe(true);
  });

  it("drives proxy_on_tick through tick() and the lazy tick", async () => {
    const origin = mockService(() => textResponse("origin"));
    const h = harness({ module: helloWorld, failOpen: true, upstream: origin });
    await h.handler.init({});
    expect(hasLog(h.logs, "lucky number")).toBe(false);

    await h.handler.tick({});
    expect(h.logs.filter((line) => line.includes("lucky number"))).toHaveLength(1);

    // hello_world asks for a 5 s tick period; a request after that long triggers the lazy tick.
    h.clock.now += 5_000;
    const { response, body } = await send(h, new Request(`${ORIGIN}/`));
    expect(response.status).toBe(200);
    expect(body).toBe("origin");
    expect(h.logs.filter((line) => line.includes("lucky number"))).toHaveLength(2);
  });

  it("fails closed with 500 when the plugin traps and recreates the VM after the delay", async () => {
    // hello_world has no HTTP context, so creating a stream context panics inside the SDK.
    const h = harness({ module: helloWorld, recreateDelayMs: 1_000 });
    const first = await send(h, new Request(`${ORIGIN}/`));
    expect(first.response.status).toBe(500);
    expect(hasLog(h.logs, "proxy_on_context_create failed")).toBe(true);

    const second = await send(h, new Request(`${ORIGIN}/`));
    expect(second.response.status).toBe(500);
    expect(h.logs.filter((line) => line.includes("Hello, World!"))).toHaveLength(1);

    h.clock.now += 1_000;
    const third = await send(h, new Request(`${ORIGIN}/`));
    expect(third.response.status).toBe(500);
    expect(h.logs.filter((line) => line.includes("Hello, World!"))).toHaveLength(2);
  });

  it("forwards the request untouched when failOpen is set", async () => {
    const origin = mockService(() => textResponse("passed through"));
    const h = harness({ module: helloWorld, failOpen: true, upstream: origin });
    const { response, body } = await send(
      h,
      new Request("https://public.example/pass", { headers: { "x-client": "yes" } }),
    );
    expect(response.status).toBe(200);
    expect(body).toBe("passed through");
    expect(origin.calls).toHaveLength(1);
    expect(new URL(origin.calls[0]!.request.url).pathname).toBe("/pass");
    expect(origin.calls[0]!.request.headers.get("x-client")).toBe("yes");
  });
});
