import { BufferType, LogLevel, MapType, StreamType, WasmResult } from "./constants.js";
import type { MetricType } from "./constants.js";
import { decodeHeaderMap, decodePropertyPath, encodeHeaderMap } from "./codec.js";
import { CodecError, VmStartError } from "./errors.js";
import { HeaderMap } from "./headers.js";
import type { Direction } from "./context.js";
import { getProperty, setProperty } from "./properties.js";
import type { ProxyWasmVm } from "./vm.js";
import { wasiImports } from "./wasi.js";

type HostFn = (...args: never[]) => number;

/**
 * Assemble the import object for a module. Every import the module declares gets either a real
 * implementation or a stub, so instantiation never fails on an unknown `proxy_*` name; the stub
 * logs once and returns Unimplemented.
 */
export function buildImports(vm: ProxyWasmVm, module: WebAssembly.Module): WebAssembly.Imports {
  const env = envImports(vm);
  const wasi = wasiImports(vm);
  const imports: Record<string, Record<string, HostFn>> = {};
  for (const entry of WebAssembly.Module.imports(module)) {
    if (entry.kind !== "function") {
      throw new VmStartError(`unsupported ${entry.kind} import ${entry.module}.${entry.name}`);
    }
    const table =
      entry.module === "env" ? env : entry.module === "wasi_snapshot_preview1" ? wasi : {};
    const fallback = entry.module === "env" ? WasmResult.Unimplemented : 52;
    imports[entry.module] ??= {};
    imports[entry.module]![entry.name] =
      table[entry.name] ?? stub(vm, `${entry.module}.${entry.name}`, fallback);
  }
  return imports as WebAssembly.Imports;
}

function stub(vm: ProxyWasmVm, name: string, result: number): HostFn {
  return () => {
    vm.warnOnce(name, `hostcall ${name} is not implemented by proxy-wasm-cf-shim`);
    return result;
  };
}

function envImports(vm: ProxyWasmVm): Record<string, HostFn> {
  const mem = () => vm.memory;
  const ctx = () => vm.activeContext;

  const mapFor = (mapType: number): { map: HeaderMap; direction?: Direction } | null => {
    const stream = ctx();
    switch (mapType) {
      case MapType.HttpRequestHeaders:
        return stream ? { map: stream.requestHeaders, direction: "request" } : null;
      case MapType.HttpResponseHeaders:
        return stream?.phase === "response"
          ? { map: stream.responseHeaders, direction: "response" }
          : null;
      case MapType.HttpRequestTrailers:
      case MapType.HttpResponseTrailers:
        return { map: new HeaderMap() };
      case MapType.HttpCallResponseHeaders:
        return vm.currentHttpCall ? { map: vm.currentHttpCall.headers } : null;
      case MapType.HttpCallResponseTrailers:
        return vm.currentHttpCall ? { map: vm.currentHttpCall.trailers } : null;
      default:
        return null;
    }
  };

  const markMutated = (target: { direction?: Direction }) => {
    const stream = ctx();
    if (stream && target.direction) {
      stream.headersMutated[target.direction] = true;
    }
  };

  const bufferFor = (bufferType: number): Uint8Array | null => {
    switch (bufferType) {
      case BufferType.HttpRequestBody:
        return ctx()?.body("request") ?? null;
      case BufferType.HttpResponseBody:
        return ctx()?.body("response") ?? null;
      case BufferType.HttpCallResponseBody:
        return vm.currentHttpCall?.body ?? null;
      case BufferType.VmConfiguration:
        return vm.options.vmConfig;
      case BufferType.PluginConfiguration:
        return vm.options.pluginConfig;
      default:
        return null;
    }
  };

  const directionFor = (streamType: number): Direction | null => {
    if (streamType === StreamType.HttpRequest) {
      return "request";
    }
    return streamType === StreamType.HttpResponse ? "response" : null;
  };

  return {
    // ---- logging and time -------------------------------------------------------------------
    proxy_log(level: number, ptr: number, len: number): number {
      if (level >= vm.options.logLevel) {
        vm.log(clampLevel(level), mem().readString(ptr, len));
      }
      return WasmResult.Ok;
    },
    proxy_get_log_level(levelPtr: number): number {
      mem().writeU32(levelPtr, vm.options.logLevel);
      return WasmResult.Ok;
    },
    proxy_get_current_time_nanoseconds(timePtr: number): number {
      mem().writeU64(timePtr, BigInt(Math.trunc(vm.options.clock())) * 1_000_000n);
      return WasmResult.Ok;
    },
    proxy_set_tick_period_milliseconds(period: number): number {
      vm.tickPeriodMs = period >>> 0;
      return WasmResult.Ok;
    },

    // ---- configuration and buffers ----------------------------------------------------------
    proxy_get_configuration(ptrPtr: number, sizePtr: number): number {
      mem().writeReturnBuffer(ptrPtr, sizePtr, vm.options.pluginConfig);
      return WasmResult.Ok;
    },
    proxy_get_buffer_bytes(
      bufferType: number,
      start: number,
      maxSize: number,
      ptrPtr: number,
      sizePtr: number,
    ): number {
      const buffer = bufferFor(bufferType);
      if (buffer === null) {
        return WasmResult.NotFound;
      }
      const begin = start >>> 0;
      if (begin > buffer.length) {
        return WasmResult.BadArgument;
      }
      const end = Math.min(buffer.length, begin + (maxSize >>> 0));
      mem().writeReturnBuffer(ptrPtr, sizePtr, buffer.subarray(begin, end));
      return WasmResult.Ok;
    },
    proxy_set_buffer_bytes(
      bufferType: number,
      start: number,
      size: number,
      dataPtr: number,
      dataLen: number,
    ): number {
      const stream = ctx();
      const direction =
        bufferType === BufferType.HttpRequestBody
          ? "request"
          : bufferType === BufferType.HttpResponseBody
            ? "response"
            : null;
      if (!stream || direction === null) {
        return WasmResult.BadArgument;
      }
      const data = mem().read(dataPtr, dataLen);
      return stream.replaceBody(direction, start >>> 0, size >>> 0, data)
        ? WasmResult.Ok
        : WasmResult.NotFound;
    },

    // ---- header maps ------------------------------------------------------------------------
    proxy_get_header_map_pairs(mapType: number, ptrPtr: number, sizePtr: number): number {
      const target = mapFor(mapType);
      if (!target) {
        return WasmResult.NotFound;
      }
      mem().writeReturnBuffer(ptrPtr, sizePtr, encodeHeaderMap(target.map.pairs()));
      return WasmResult.Ok;
    },
    proxy_set_header_map_pairs(mapType: number, dataPtr: number, dataLen: number): number {
      const target = mapFor(mapType);
      if (!target) {
        return WasmResult.NotFound;
      }
      try {
        target.map.replaceAll(decodeHeaderMap(mem().read(dataPtr, dataLen)));
      } catch (error) {
        return error instanceof CodecError
          ? WasmResult.SerializationFailure
          : WasmResult.BadArgument;
      }
      markMutated(target);
      return WasmResult.Ok;
    },
    proxy_get_header_map_value(
      mapType: number,
      keyPtr: number,
      keyLen: number,
      ptrPtr: number,
      sizePtr: number,
    ): number {
      const target = mapFor(mapType);
      if (!target) {
        return WasmResult.NotFound;
      }
      const value = target.map.get(mem().readString(keyPtr, keyLen));
      if (value === null) {
        mem().writeReturnBuffer(ptrPtr, sizePtr, null);
        return WasmResult.NotFound;
      }
      mem().writeReturnBuffer(ptrPtr, sizePtr, new TextEncoder().encode(value));
      return WasmResult.Ok;
    },
    proxy_add_header_map_value(
      mapType: number,
      keyPtr: number,
      keyLen: number,
      valuePtr: number,
      valueLen: number,
    ): number {
      const target = mapFor(mapType);
      if (!target) {
        return WasmResult.NotFound;
      }
      target.map.add(mem().readString(keyPtr, keyLen), mem().readString(valuePtr, valueLen));
      markMutated(target);
      return WasmResult.Ok;
    },
    proxy_replace_header_map_value(
      mapType: number,
      keyPtr: number,
      keyLen: number,
      valuePtr: number,
      valueLen: number,
    ): number {
      const target = mapFor(mapType);
      if (!target) {
        return WasmResult.NotFound;
      }
      target.map.replace(mem().readString(keyPtr, keyLen), mem().readString(valuePtr, valueLen));
      markMutated(target);
      return WasmResult.Ok;
    },
    proxy_remove_header_map_value(mapType: number, keyPtr: number, keyLen: number): number {
      const target = mapFor(mapType);
      if (!target) {
        return WasmResult.NotFound;
      }
      target.map.remove(mem().readString(keyPtr, keyLen));
      markMutated(target);
      return WasmResult.Ok;
    },

    // ---- properties -------------------------------------------------------------------------
    proxy_get_property(pathPtr: number, pathLen: number, ptrPtr: number, sizePtr: number): number {
      const path = decodePropertyPath(mem().read(pathPtr, pathLen));
      const value = getProperty(vm.options, ctx(), path);
      if (value === null) {
        mem().writeReturnBuffer(ptrPtr, sizePtr, null);
        return WasmResult.NotFound;
      }
      mem().writeReturnBuffer(ptrPtr, sizePtr, value);
      return WasmResult.Ok;
    },
    proxy_set_property(
      pathPtr: number,
      pathLen: number,
      valuePtr: number,
      valueLen: number,
    ): number {
      const path = decodePropertyPath(mem().read(pathPtr, pathLen));
      const value = valuePtr === 0 && valueLen === 0 ? null : mem().read(valuePtr, valueLen);
      return setProperty(ctx(), path, value);
    },

    // ---- stream control ---------------------------------------------------------------------
    proxy_continue_stream(streamType: number): number {
      const stream = ctx();
      const direction = directionFor(streamType);
      if (!stream || direction === null) {
        return WasmResult.BadArgument;
      }
      stream.resume(direction);
      return WasmResult.Ok;
    },
    proxy_continue_request(): number {
      ctx()?.resume("request");
      return WasmResult.Ok;
    },
    proxy_continue_response(): number {
      ctx()?.resume("response");
      return WasmResult.Ok;
    },
    proxy_close_stream(streamType: number): number {
      const stream = ctx();
      const direction = directionFor(streamType);
      if (!stream || direction === null) {
        return WasmResult.BadArgument;
      }
      stream.close(direction);
      return WasmResult.Ok;
    },
    proxy_clear_route_cache(): number {
      return WasmResult.Ok;
    },
    proxy_send_local_response(
      status: number,
      detailsPtr: number,
      detailsLen: number,
      bodyPtr: number,
      bodyLen: number,
      headersPtr: number,
      headersLen: number,
      grpcStatus: number,
    ): number {
      const stream = ctx();
      if (!stream) {
        return WasmResult.BadArgument;
      }
      let headers;
      try {
        headers = decodeHeaderMap(mem().read(headersPtr, headersLen));
      } catch {
        return WasmResult.SerializationFailure;
      }
      stream.setLocalResponse({
        status: status >>> 0,
        details: detailsLen > 0 ? mem().readString(detailsPtr, detailsLen) : "",
        body: mem().read(bodyPtr, bodyLen),
        headers,
        grpcStatus,
      });
      return WasmResult.Ok;
    },
    proxy_set_effective_context(contextId: number): number {
      return vm.setEffectiveContext(contextId >>> 0) ? WasmResult.Ok : WasmResult.BadArgument;
    },
    proxy_done(): number {
      ctx()?.signalDone();
      return WasmResult.Ok;
    },

    // ---- callouts ---------------------------------------------------------------------------
    proxy_http_call(
      upstreamPtr: number,
      upstreamLen: number,
      headersPtr: number,
      headersLen: number,
      bodyPtr: number,
      bodyLen: number,
      _trailersPtr: number,
      _trailersLen: number,
      timeoutMs: number,
      tokenPtr: number,
    ): number {
      let headers;
      try {
        headers = decodeHeaderMap(mem().read(headersPtr, headersLen));
      } catch {
        return WasmResult.SerializationFailure;
      }
      const body = bodyLen > 0 ? mem().read(bodyPtr, bodyLen) : null;
      const result = vm.httpCalls.dispatch(
        vm,
        ctx(),
        mem().readString(upstreamPtr, upstreamLen),
        headers,
        body,
        timeoutMs >>> 0,
      );
      if ("error" in result) {
        return result.error;
      }
      mem().writeU32(tokenPtr, result.token);
      return WasmResult.Ok;
    },

    // ---- shared data and queues -------------------------------------------------------------
    proxy_get_shared_data(
      keyPtr: number,
      keyLen: number,
      ptrPtr: number,
      sizePtr: number,
      casPtr: number,
    ): number {
      const entry = vm.sharedData.get(mem().readString(keyPtr, keyLen));
      if (!entry) {
        return WasmResult.NotFound;
      }
      mem().writeReturnBuffer(ptrPtr, sizePtr, entry.value);
      if (casPtr !== 0) {
        mem().writeU32(casPtr, entry.cas);
      }
      return WasmResult.Ok;
    },
    proxy_set_shared_data(
      keyPtr: number,
      keyLen: number,
      valuePtr: number,
      valueLen: number,
      cas: number,
    ): number {
      const value = valueLen > 0 ? mem().read(valuePtr, valueLen) : new Uint8Array(0);
      return vm.sharedData.set(mem().readString(keyPtr, keyLen), value, cas >>> 0);
    },
    proxy_register_shared_queue(namePtr: number, nameLen: number, idPtr: number): number {
      mem().writeU32(idPtr, vm.queues.register(mem().readString(namePtr, nameLen)));
      return WasmResult.Ok;
    },
    proxy_resolve_shared_queue(
      _vmIdPtr: number,
      _vmIdLen: number,
      namePtr: number,
      nameLen: number,
      idPtr: number,
    ): number {
      const id = vm.queues.resolve(mem().readString(namePtr, nameLen));
      if (id === undefined) {
        return WasmResult.NotFound;
      }
      mem().writeU32(idPtr, id);
      return WasmResult.Ok;
    },
    proxy_enqueue_shared_queue(queueId: number, valuePtr: number, valueLen: number): number {
      const value = valueLen > 0 ? mem().read(valuePtr, valueLen) : new Uint8Array(0);
      if (!vm.queues.enqueue(queueId >>> 0, value)) {
        return WasmResult.NotFound;
      }
      vm.scheduleQueueReady(queueId >>> 0);
      return WasmResult.Ok;
    },
    proxy_dequeue_shared_queue(queueId: number, ptrPtr: number, sizePtr: number): number {
      const result = vm.queues.dequeue(queueId >>> 0);
      if (result.status !== WasmResult.Ok) {
        return result.status;
      }
      mem().writeReturnBuffer(ptrPtr, sizePtr, result.value ?? null);
      return WasmResult.Ok;
    },

    // ---- metrics ----------------------------------------------------------------------------
    proxy_define_metric(
      metricType: number,
      namePtr: number,
      nameLen: number,
      idPtr: number,
    ): number {
      if (metricType > 2) {
        return WasmResult.BadArgument;
      }
      const id = vm.metrics.define(metricType as MetricType, mem().readString(namePtr, nameLen));
      mem().writeU32(idPtr, id);
      return WasmResult.Ok;
    },
    proxy_increment_metric(metricId: number, offset: bigint): number {
      return vm.metrics.increment(metricId >>> 0, BigInt(offset));
    },
    proxy_record_metric(metricId: number, value: bigint): number {
      return vm.metrics.record(metricId >>> 0, BigInt.asUintN(64, BigInt(value)));
    },
    proxy_get_metric(metricId: number, valuePtr: number): number {
      const value = vm.metrics.get(metricId >>> 0);
      if (value === undefined) {
        return WasmResult.NotFound;
      }
      mem().writeU64(valuePtr, value);
      return WasmResult.Ok;
    },
  };
}

function clampLevel(level: number): LogLevel {
  if (level <= LogLevel.Trace) {
    return LogLevel.Trace;
  }
  return level >= LogLevel.Critical ? LogLevel.Critical : (level as LogLevel);
}
