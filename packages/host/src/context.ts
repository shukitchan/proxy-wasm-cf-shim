import type { HeaderPair } from "./codec.js";
import { HeaderMap } from "./headers.js";
import { replaceRange } from "./body.js";

export type Direction = "request" | "response";

export interface LocalResponse {
  status: number;
  details: string;
  body: Uint8Array;
  headers: HeaderPair[];
  grpcStatus: number;
}

export interface HttpCallResult {
  headers: HeaderMap;
  body: Uint8Array;
  trailers: HeaderMap;
}

export interface FetchHints {
  cacheTtl?: number;
  cacheEverything?: boolean;
  resolveOverride?: string;
}

export type WaitOutcome = "resumed" | "timeout";

class Deferred {
  readonly promise: Promise<void>;
  resolve!: () => void;
  constructor() {
    this.promise = new Promise<void>((resolve) => {
      this.resolve = resolve;
    });
  }
}

async function waitWithTimeout(deferred: Deferred, timeoutMs: number): Promise<WaitOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<WaitOutcome>((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    return await Promise.race([deferred.promise.then(() => "resumed" as const), timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Host-side state for one proxy-wasm stream context, i.e. one HTTP request through the Worker. */
export class StreamContext {
  readonly requestHeaders: HeaderMap;
  responseHeaders = new HeaderMap();
  response: Response | null = null;
  phase: Direction = "request";
  localResponse: LocalResponse | null = null;
  readonly closed = { request: false, response: false };
  readonly properties = new Map<string, Uint8Array>();
  readonly fetchHints: FetchHints = {};
  readonly headersMutated = { request: false, response: false };
  readonly bodyMutated = { request: false, response: false };
  readonly bodyBytes = { request: 0, response: 0 };
  failure: unknown = null;
  private readonly bodies: { request: Uint8Array | null; response: Uint8Array | null } = {
    request: null,
    response: null,
  };
  private readonly waiters: { request: Deferred | null; response: Deferred | null } = {
    request: null,
    response: null,
  };
  private doneWaiter: Deferred | null = null;
  private extraProperties: Record<string, string | Uint8Array> | null = null;

  constructor(
    readonly id: number,
    readonly request: Request,
    readonly cf: Record<string, unknown>,
    readonly startedAt: number,
    private readonly extraPropertiesFactory?: () => Record<string, string | Uint8Array>,
  ) {
    const url = new URL(request.url);
    this.requestHeaders = HeaderMap.fromHeaders(request.headers, [
      [":method", request.method],
      [":path", url.pathname + url.search],
      [":authority", url.host],
      [":scheme", url.protocol.replace(/:$/, "")],
    ]);
  }

  beginResponse(response: Response): void {
    this.response = response;
    this.phase = "response";
    this.responseHeaders = HeaderMap.fromHeaders(response.headers, [
      [":status", String(response.status)],
    ]);
  }

  headers(direction: Direction): HeaderMap {
    return direction === "request" ? this.requestHeaders : this.responseHeaders;
  }

  body(direction: Direction): Uint8Array | null {
    return this.bodies[direction];
  }

  setBody(direction: Direction, data: Uint8Array | null): void {
    this.bodies[direction] = data;
  }

  replaceBody(direction: Direction, start: number, size: number, data: Uint8Array): boolean {
    const current = this.bodies[direction];
    if (current === null) {
      return false;
    }
    this.bodies[direction] = replaceRange(current, start, size, data);
    this.bodyMutated[direction] = true;
    return true;
  }

  extraProperty(key: string): string | Uint8Array | undefined {
    if (this.extraProperties === null) {
      this.extraProperties = this.extraPropertiesFactory?.() ?? {};
    }
    return this.extraProperties[key];
  }

  /** Park the stream until the plugin resumes it, sends a local response, closes it or fails. */
  waitForResume(direction: Direction, timeoutMs: number): Promise<WaitOutcome> {
    if (this.localResponse || this.closed[direction] || this.failure) {
      return Promise.resolve("resumed");
    }
    const deferred = new Deferred();
    this.waiters[direction] = deferred;
    return waitWithTimeout(deferred, timeoutMs);
  }

  resume(direction: Direction): void {
    const waiter = this.waiters[direction];
    this.waiters[direction] = null;
    waiter?.resolve();
  }

  close(direction: Direction): void {
    this.closed[direction] = true;
    this.resume(direction);
  }

  setLocalResponse(response: LocalResponse): void {
    this.localResponse = response;
    this.resume("request");
    this.resume("response");
  }

  takeLocalResponse(): LocalResponse | null {
    const response = this.localResponse;
    this.localResponse = null;
    return response;
  }

  fail(error: unknown): void {
    this.failure = error;
    this.resume("request");
    this.resume("response");
    this.doneWaiter?.resolve();
  }

  waitForDone(timeoutMs: number): Promise<WaitOutcome> {
    this.doneWaiter = new Deferred();
    return waitWithTimeout(this.doneWaiter, timeoutMs);
  }

  signalDone(): void {
    this.doneWaiter?.resolve();
    this.doneWaiter = null;
  }
}
