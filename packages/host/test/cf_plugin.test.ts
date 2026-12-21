import { describe, expect, it } from "vitest";
import cfPlugin from "./fixtures/cf_plugin.wasm";
import type { MetricSnapshot } from "../src/index.js";
import { harness, hasLog, mockService, send, textResponse } from "./helpers.js";

type CfRequestInit = RequestInit & { cf?: Record<string, unknown> };

describe("cf-plugin example (cf.* properties, metrics, fetch hints)", () => {
  it("blocks configured countries", async () => {
    const origin = mockService(() => textResponse("unreachable"));
    const h = harness({ module: cfPlugin, pluginConfig: "xx, yy", upstream: origin });
    const init: CfRequestInit = { cf: { country: "XX", colo: "SJC" } };
    const { response, body } = await send(h, new Request("https://public.example/", init));
    expect(response.status).toBe(403);
    expect(body).toBe("blocked by country\n");
    expect(hasLog(h.logs, "blocking request from XX")).toBe(true);
    expect(origin.calls).toHaveLength(0);
  });

  it("stamps headers from cf.* and source.address and reports metrics", async () => {
    let latest: MetricSnapshot[] = [];
    const origin = mockService(() => textResponse("ok"));
    const h = harness({
      module: cfPlugin,
      pluginConfig: "XX",
      upstream: origin,
      metricsSink: (metrics) => {
        latest = metrics;
      },
    });

    const init: CfRequestInit = {
      headers: { "cf-connecting-ip": "203.0.113.9" },
      cf: { country: "US", colo: "SJC" },
    };
    const first = await send(h, new Request("https://public.example/", init));
    expect(first.response.status).toBe(200);
    expect(first.response.headers.get("x-cf-shim")).toBe("SJC");
    expect(first.response.headers.get("x-cf-shim-source")).toBe("203.0.113.9:0");
    expect(origin.calls[0]!.request.headers.get("x-cf-country")).toBe("US");
    expect(
      (origin.calls[0]!.request as Request & { cf?: { cacheTtl?: number } }).cf?.cacheTtl,
    ).toBe(60);

    await send(h, new Request("https://public.example/", init));
    const counter = latest.find((metric) => metric.name === "cf_plugin_requests_total");
    expect(counter?.value).toBe(2n);
  });
});
