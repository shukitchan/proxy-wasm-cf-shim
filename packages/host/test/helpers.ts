import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { createProxyWasmHandler } from "../src/index.js";
import type { ProxyWasmHandler, ProxyWasmHandlerOptions } from "../src/index.js";

export interface Harness {
  handler: ProxyWasmHandler<Record<string, never>>;
  logs: string[];
  clock: { now: number };
}

/** Build a handler whose logs and clock the test controls. */
export function harness(options: Omit<ProxyWasmHandlerOptions, "logger" | "clock">): Harness {
  const logs: string[] = [];
  const clock = { now: 1_700_000_000_000 };
  const handler = createProxyWasmHandler<Record<string, never>>({
    ...options,
    logger: (level, message) => {
      logs.push(`${level}:${message}`);
    },
    clock: () => clock.now,
  });
  return { handler, logs, clock };
}

export interface Exchange {
  response: Response;
  body: string;
}

/** Run one request through the handler, drain its body and wait for background work. */
export async function send(harnessInstance: Harness, request: Request): Promise<Exchange> {
  const ctx = createExecutionContext();
  const response = await harnessInstance.handler.fetch(request, {}, ctx);
  const body = await response.text();
  await waitOnExecutionContext(ctx);
  return { response, body };
}

export function hasLog(logs: string[], needle: string): boolean {
  return logs.some((line) => line.includes(needle));
}

export const ORIGIN = "https://origin.example";

export type Responder = (request: Request, body: string) => Response | Promise<Response>;

export interface MockService {
  fetch(request: Request): Promise<Response>;
  /** Every request the service received, with its body already read. */
  calls: { request: Request; body: string }[];
}

/**
 * A Service Binding stand-in. The handler decides the response; every call is recorded so tests
 * can assert on what the shim forwarded.
 */
export function mockService(responder: Responder): MockService {
  const calls: MockService["calls"] = [];
  return {
    calls,
    async fetch(request) {
      const body = request.body ? await request.text() : "";
      calls.push({ request, body });
      return responder(request, body);
    },
  };
}

export function textResponse(text: string, init: ResponseInit = {}): Response {
  return new Response(text, init);
}
