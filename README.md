# proxy-wasm-cf-shim

Run [proxy-wasm](https://github.com/proxy-wasm/spec) HTTP filter plugins inside a
[Cloudflare Worker](https://developers.cloudflare.com/workers/).

The shim is a TypeScript implementation of the proxy-wasm **host** ABI. It instantiates an
unmodified plugin module (built with the Rust or C++ SDK for `wasm32-wasip1`), feeds it the
`proxy_*` hostcalls and a minimal WASI layer, and drives the HTTP lifecycle around `fetch()`:

```
client ──► Worker ─┬─► proxy_on_request_headers / _body ──► upstream fetch()
                   └─◄ proxy_on_response_headers / _body ◄── origin or Service Binding
```

The Worker is the proxy, the plugin is the filter, and the origin (or a Service Binding) is the
upstream cluster. Plugins written for Envoy run as-is as long as they stay inside the supported
hostcall set listed below.

## Why a JavaScript host

Workers cannot nest a Wasm runtime inside Wasm, so neither proxy-wasm-cpp-host nor a Rust host
compiled to Wasm can be used. The only way to run a guest module is V8's `WebAssembly` API from
JavaScript. The host surface is bounded: about 45 `env.proxy_*` imports, a handful of
`wasi_snapshot_preview1` functions, and a fixed lifecycle, so it is reimplemented here directly
against the [ABI v0.2.1 specification](https://github.com/proxy-wasm/spec/tree/main/abi-versions/v0.2.1).

## Repository layout

| Path                              | Contents                                                                    |
| --------------------------------- | --------------------------------------------------------------------------- |
| `packages/host`                   | The `proxy-wasm-cf-shim` library (TypeScript, no runtime dependencies)      |
| `packages/template`               | A wrangler project showing how to deploy a plugin with the shim             |
| `examples/cf-plugin`              | A Rust plugin that reads Cloudflare request properties (`cf.*`)             |
| `third_party/proxy-wasm-rust-sdk` | Pinned upstream SDK; its examples are the conformance test corpus           |
| `packages/host/test`              | vitest suite running inside `workerd` via `@cloudflare/vitest-pool-workers` |

## Quick start

Prerequisites: Node 20+ and rustup. `rust-toolchain.toml` pins Rust 1.99 with the
`wasm32-wasip1` target, because the vendored SDK v0.2.5 exports `_initialize` itself and Rust
1.100+ links a second one into wasip1 cdylibs (fixed on the SDK's unreleased main branch).

```sh
git clone --recurse-submodules <this repo>
npm ci                # also approves the esbuild and workerd install scripts
make wasm             # build the SDK example plugins and examples/cf-plugin
make build            # compile the library to packages/host/dist
make test             # run the suite inside workerd
make dev              # wrangler dev with the template and the http_headers example plugin
```

With `make dev` running, `curl -i localhost:8787/hello` answers from the plugin and any other path
is forwarded to the configured origin.

## Using the library

```ts
import { createProxyWasmHandler } from "proxy-wasm-cf-shim";
import plugin from "./plugin.wasm"; // wrangler rule: type = "CompiledWasm"

interface Env {
  PLUGIN_CONFIG: string;
  AUTH: Fetcher; // a Service Binding
}

export default createProxyWasmHandler<Env>({
  module: plugin,
  pluginConfig: (env) => env.PLUGIN_CONFIG,
  upstream: "https://origin.example.com", // omit to forward to the incoming URL
  clusters: (env) => ({ auth: env.AUTH, httpbin: "https://httpbin.org" }),
  bodyMode: { request: "buffered", response: "streaming" },
  failOpen: false,
});
```

The handler object has `fetch` and `scheduled` entry points plus `init(env)` and `tick(env)` helpers.
The VM is instantiated lazily on the first request and reused for the life of the isolate.

### Options

| Option                         | Default                              | Meaning                                                                                    |
| ------------------------------ | ------------------------------------ | ------------------------------------------------------------------------------------------ |
| `module`                       | required                             | The plugin as a `WebAssembly.Module`                                                       |
| `pluginConfig`                 | empty                                | Bytes for `proxy_on_configure`; a string, `Uint8Array` or `(env) => ...`                   |
| `vmConfig`                     | empty                                | Bytes for `proxy_on_vm_start`                                                              |
| `rootId`, `pluginName`, `vmId` | `""`, `proxy-wasm-cf-shim`, `""`     | Exposed through the `plugin_*` properties                                                  |
| `upstream`                     | incoming URL                         | URL string (replaces scheme and host), Service Binding, or `(request, env) => ...`         |
| `clusters`                     | `{}`                                 | Names the plugin may pass to `proxy_http_call`, mapped to a URL or Service Binding         |
| `allowUrlClusters`             | `false`                              | Also accept raw `http(s)://` URLs as cluster names                                         |
| `bodyMode`                     | request buffered, response streaming | How bodies reach `proxy_on_*_body`                                                         |
| `maxBufferedBody`              | 1 MiB                                | Largest body the shim will accumulate for the plugin (413 for requests)                    |
| `maxHttpCallBody`              | 4 MiB                                | Largest callout response body kept for the plugin                                          |
| `pauseTimeoutMs`               | 10 000                               | Longest wait for `proxy_continue_stream` after `Pause` (then 504, or pass-through)         |
| `doneTimeoutMs`                | 5 000                                | Longest wait for `proxy_done` after `proxy_on_done` returned false                         |
| `failOpen`                     | `false`                              | Forward unfiltered on plugin failure instead of answering 500                              |
| `recreateDelayMs`              | 1 000                                | Back-off before a failed VM is replaced                                                    |
| `logLevel`                     | Info                                 | Reported by `proxy_get_log_level`; quieter `proxy_log` lines are dropped                   |
| `logger`                       | console                              | `(level, message) => void`                                                                 |
| `clock`                        | `Date.now`                           | Time source                                                                                |
| `properties`                   | none                                 | `(request, env) => Record<string, string \| Uint8Array>` of extra readable properties      |
| `metricsSink`                  | none                                 | Receives a snapshot of all metrics after each request                                      |
| `sharedDataStore`              | none                                 | `{ load(), save(entries) }` to persist shared data across isolates (eventually consistent) |

## Request flow

1. Lazy VM start: instantiate, run `_initialize`/`_start`, `proxy_on_context_create(1, 0)`,
   `proxy_on_vm_start`, `proxy_on_configure`. A false return or a trap marks the VM failed.
2. `proxy_on_tick` fires lazily at the start of a request when the period set by
   `proxy_set_tick_period_milliseconds` has elapsed. Wire `scheduled` to a Cron Trigger for ticks
   between requests.
3. A stream context is created per request. `proxy_on_request_headers` sees the Fetch headers plus
   synthesized `:method`, `:path`, `:authority` and `:scheme`. `Pause` parks the request until
   `proxy_continue_stream`, a local response, `proxy_close_stream` or the pause timeout.
4. The request body is buffered (default) or streamed through `proxy_on_request_body`.
5. Header and pseudo-header mutations are applied to a new `Request` which is sent to the upstream.
   Hop-by-hop headers, `host` and `content-length` are never forwarded; `:path` mutations may not
   change the origin.
6. `proxy_on_response_headers`, then the body streams through `proxy_on_response_body`. Returning
   `Pause` buffers chunks until a later `Continue` (Envoy's `StopIterationAndBuffer`).
7. After the body has been sent: `proxy_on_done` (waiting for `proxy_done` if it returns false),
   `proxy_on_log`, `proxy_on_delete`.

`proxy_send_local_response` short-circuits the upstream fetch. As in Envoy, the local response
still passes through the plugin's response callbacks.

`proxy_http_call` resolves the cluster name against `clusters`, performs the fetch with the given
timeout, and delivers `proxy_on_http_call_response` to the root context; the SDK then switches to
the calling stream with `proxy_set_effective_context`. A failed or timed-out callout is delivered
with zero headers and an empty body, as Envoy does.

## Hostcall coverage

| Hostcalls                                                                                                             | Status                                                                      |
| --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `proxy_log`, `proxy_get_log_level`, `proxy_get_current_time_nanoseconds`                                              | full                                                                        |
| `proxy_get_buffer_bytes`, `proxy_set_buffer_bytes` (request/response body, callout body, VM and plugin configuration) | full                                                                        |
| `proxy_{get,set}_header_map_pairs`, `proxy_{get,add,replace,remove}_header_map_value`                                 | full for request, response and callout response headers; trailers are empty |
| `proxy_continue_stream`, `proxy_continue_request/response`, `proxy_close_stream`, `proxy_send_local_response`         | full                                                                        |
| `proxy_set_tick_period_milliseconds`                                                                                  | lazy tick per request, optional Cron Trigger                                |
| `proxy_http_call`                                                                                                     | full, cluster allow-list                                                    |
| `proxy_get_property`                                                                                                  | see below                                                                   |
| `proxy_set_property`                                                                                                  | per-stream store; `cf.fetch.*` keys steer the upstream fetch                |
| `proxy_define_metric`, `proxy_increment_metric`, `proxy_record_metric`, `proxy_get_metric`                            | isolate-local, exported through `metricsSink`                               |
| `proxy_{get,set}_shared_data` (with CAS), `proxy_*_shared_queue`                                                      | isolate-local, optional `sharedDataStore` snapshot                          |
| `proxy_set_effective_context`, `proxy_done`                                                                           | full                                                                        |
| `proxy_clear_route_cache`                                                                                             | no-op returning Ok                                                          |
| `proxy_grpc_*`, `proxy_call_foreign_function`, `proxy_get_status`, network filter buffers                             | return `Unimplemented`, warned once                                         |

ABI versions 0.2.0 and 0.2.1 are supported fully; 0.1.0 modules load on a best-effort basis.
Any `env.*` import the shim does not know is stubbed with `Unimplemented` so instantiation never
fails on a name.

### Properties

`proxy_get_property` resolves the common Envoy attributes plus a Cloudflare extension:

- `plugin_root_id`, `plugin_name`, `plugin_vm_id`, `listener_direction`, `cluster_name`,
  `node.id`, `node.cluster`
- `request.path`, `request.url_path`, `request.host`, `request.scheme`, `request.method`,
  `request.query`, `request.headers.<name>`, `request.referer`, `request.useragent`, `request.id`,
  `request.protocol`, `request.time`, `request.duration`, `request.size`, `request.total_size`
- `response.code`, `response.code_details`, `response.flags`, `response.headers.<name>`,
  `response.size`, `response.total_size`
- `source.address` (`cf-connecting-ip` with port 0), `source.port`, `destination.address`,
  `destination.port`
- `connection.tls_version`, `connection.requested_server_name`, `connection.mtls`,
  `connection.subject_peer_certificate`
- `cf.<path>`: any field of the Worker's `request.cf` object, for example `cf.country`, `cf.colo`,
  `cf.asn`, `cf.botManagement.score`. Strings are UTF-8, integers little-endian int64, floats
  float64, booleans one byte, objects JSON.

Integer and timestamp attributes use Envoy's encoding (little-endian 64-bit, nanoseconds).

`proxy_set_property` stores values per stream so they read back, with three special keys:
`cf.fetch.cache_ttl`, `cf.fetch.cache_everything` and `cf.fetch.resolve_override` set the matching
`cf` options on the upstream `fetch`.

## Platform constraints

| Workers fact                                      | Consequence                                                                                                                   |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Hostcalls are synchronous; an import cannot await | Shared data, queues and metrics live in isolate memory. Persistence is load at start, flush after the request.                |
| One isolate, one thread, many concurrent requests | One VM per isolate, one stream context per request                                                                            |
| Wasm is compiled at deploy time                   | `new WebAssembly.Instance` is synchronous; the VM is created lazily on the first request                                      |
| No WASI runtime                                   | The shim provides `fd_write` (to the logger), `clock_time_get`, `random_get`, empty environ/args; other calls report `ENOSYS` |
| Timers only run during a request                  | Ticks are lazy; use a Cron Trigger for real periodicity                                                                       |
| Per-request CPU limit                             | Plugin CPU counts against it; no watchdog is needed                                                                           |
| Fetch `Headers`, no pseudo headers                | Pseudo headers are synthesized and mapped back on mutation                                                                    |
| 128 MB of memory per isolate                      | Bodies are streamed by default; buffering is capped                                                                           |

A plugin that removes or changes a response body must also drop `content-length` in
`proxy_on_response_headers`, exactly as it must under Envoy.

## Security notes

- Every pointer and length from the module is bounds-checked against its linear memory. A
  violation fails the VM instead of throwing into the fetch handler.
- Header names and values written by the plugin are validated before they reach `Headers`.
  Hop-by-hop headers, `host` and `content-length` are never forwarded.
- `proxy_http_call` can only reach clusters named in the configuration unless
  `allowUrlClusters` is set, and a callout path may not change the cluster's origin.
- Plugin configuration should come from `vars` or secrets, never be baked into the module.
- Every pause and callout is time-bounded.

## Example plugins

`make wasm` builds five upstream Rust SDK examples (`hello_world`, `http_headers`,
`http_config`, `http_body`, `http_auth_random`) and `examples/cf-plugin`, which blocks requests by
`cf.country`, stamps `x-cf-country` on the upstream request, `x-cf-shim: <colo>` on the response,
counts requests in a metric and asks for a 60 s cache TTL. The test suite in `packages/host/test`
exercises each of them inside workerd.

## Deploying the template

```sh
make wasm build
cp build/wasm/http_headers.wasm packages/template/plugin.wasm
cd packages/template
npx wrangler deploy --dry-run --outdir=dist   # bundle check
npx wrangler deploy
```

Edit `wrangler.toml` to set `ORIGIN`, `PLUGIN_CONFIG` and `CLUSTERS`.

## License

MIT. The vendored proxy-wasm Rust SDK is Apache-2.0.
