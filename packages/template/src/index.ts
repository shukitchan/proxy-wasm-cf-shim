import { createProxyWasmHandler } from "proxy-wasm-cf-shim";
import plugin from "../plugin.wasm";

interface Env {
  PLUGIN_CONFIG: string;
  ORIGIN: string;
  CLUSTERS: string;
  FAIL_OPEN: string;
}

export default createProxyWasmHandler<Env>({
  module: plugin,
  pluginConfig: (env) => env.PLUGIN_CONFIG,
  upstream: (_request, env) => (env.ORIGIN ? env.ORIGIN : undefined),
  clusters: (env) => (env.CLUSTERS ? (JSON.parse(env.CLUSTERS) as Record<string, string>) : {}),
  failOpen: (env) => env.FAIL_OPEN === "true",
});
