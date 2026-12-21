import { Action } from "./constants.js";
import type { BodyMode } from "./options.js";
import type { Direction, StreamContext } from "./context.js";
import type { ProxyWasmVm } from "./vm.js";
import { concatBytes } from "./codec.js";
import { ProxyWasmError } from "./errors.js";

export class BodyTooLargeError extends ProxyWasmError {
  override name = "BodyTooLargeError";
}

/** proxy_set_buffer_bytes semantics: replace `size` bytes at `start` with `data`. */
export function replaceRange(
  buffer: Uint8Array,
  start: number,
  size: number,
  data: Uint8Array,
): Uint8Array {
  const begin = Math.min(start, buffer.length);
  const end = Math.min(buffer.length, begin + size);
  return concatBytes([buffer.subarray(0, begin), data, buffer.subarray(end)]);
}

/** Read a whole stream, rejecting with BodyTooLargeError past `limit` bytes. */
export async function readAll(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.length;
      if (total > limit) {
        throw new BodyTooLargeError(`body exceeds ${limit} bytes`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return concatBytes(chunks);
}

export interface BodyFilterParams {
  vm: ProxyWasmVm;
  ctx: StreamContext;
  direction: Direction;
  mode: BodyMode;
  maxBuffered: number;
  pauseTimeoutMs: number;
  failOpen: boolean;
}

export interface FilteredBody {
  readable: ReadableStream<Uint8Array>;
  /** Settles when the output stream has been fully produced, errored or cancelled. */
  done: Promise<void>;
}

/**
 * Pipe a body through the plugin's proxy_on_{request,response}_body callback.
 *
 * Streaming mode calls the plugin once per chunk. Returning Pause buffers chunks until a later
 * call returns Continue (Envoy's StopIterationAndBuffer). Buffered mode collects the whole body
 * and calls the plugin once with end_of_stream set. Either way the plugin sees the accumulated
 * bytes through proxy_get_buffer_bytes and may rewrite them with proxy_set_buffer_bytes.
 */
export function filterBody(
  params: BodyFilterParams,
  source: ReadableStream<Uint8Array>,
): FilteredBody {
  const { vm, ctx, direction } = params;
  const callback = direction === "request" ? "proxy_on_request_body" : "proxy_on_response_body";
  let pending: Uint8Array[] = [];
  let pendingLength = 0;
  let bypass = false;

  const emit = (controller: TransformStreamDefaultController<Uint8Array>, data: Uint8Array) => {
    if (data.length > 0) {
      controller.enqueue(data);
    }
  };

  const flushPending = (controller: TransformStreamDefaultController<Uint8Array>) => {
    emit(controller, concatBytes(pending));
    pending = [];
    pendingLength = 0;
  };

  const failOrBypass = (
    controller: TransformStreamDefaultController<Uint8Array>,
    error: unknown,
  ) => {
    if (!params.failOpen) {
      throw error;
    }
    vm.log(3, `${callback} failed, passing body through unfiltered: ${String(error)}`);
    bypass = true;
    flushPending(controller);
  };

  const deliver = async (
    controller: TransformStreamDefaultController<Uint8Array>,
    endOfStream: boolean,
  ): Promise<void> => {
    const data = concatBytes(pending);
    ctx.setBody(direction, data);
    let action: number;
    try {
      action = vm.call<number>(callback, ctx.id, ctx.id, data.length, endOfStream);
    } catch (error) {
      ctx.setBody(direction, null);
      failOrBypass(controller, error);
      return;
    }
    const output = ctx.body(direction) ?? data;
    ctx.setBody(direction, null);
    if (action === Action.Pause && !endOfStream) {
      pending = [output];
      pendingLength = output.length;
      return;
    }
    if (action === Action.Pause) {
      const outcome = await ctx.waitForResume(direction, params.pauseTimeoutMs);
      if (outcome === "timeout" && !params.failOpen) {
        throw new ProxyWasmError(`${callback} paused and never resumed`);
      }
    }
    if (ctx.failure && !params.failOpen) {
      throw ctx.failure;
    }
    pending = [];
    pendingLength = 0;
    emit(controller, output);
  };

  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });

  // Errors are reported with controller.error() rather than thrown: workerd turns an exception
  // escaping transform() into an unhandled rejection even when the reader observes the failure.
  const transform = new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      if (bypass) {
        controller.enqueue(chunk);
        return;
      }
      try {
        pending.push(chunk);
        pendingLength += chunk.length;
        // The limit guards what the shim accumulates: whole bodies in buffered mode, and chunks
        // held back after the plugin returned Pause. A single pass-through chunk is never refused.
        const accumulating = params.mode === "buffered" || pending.length > 1;
        if (accumulating && pendingLength > params.maxBuffered) {
          failOrBypass(controller, new BodyTooLargeError(`${direction} body exceeds buffer limit`));
          return;
        }
        if (params.mode === "streaming") {
          await deliver(controller, false);
        }
      } catch (error) {
        controller.error(error);
      }
    },
    async flush(controller) {
      if (bypass) {
        return;
      }
      try {
        await deliver(controller, true);
      } catch (error) {
        controller.error(error);
      }
    },
  });

  const piping = source.pipeTo(transform.writable).catch((error: unknown) => {
    vm.log(1, `${direction} body pipe ended: ${String(error)}`);
  });
  void piping.finally(finish);
  vm.track(piping);
  return { readable: transform.readable, done };
}
