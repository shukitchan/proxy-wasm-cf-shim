//! Example plugin for proxy-wasm-cf-shim.
//!
//! Plugin configuration is a comma separated list of ISO country codes to block. Requests from
//! those countries get a 403. Everything else is forwarded with an `x-cf-country` request header,
//! and the response carries `x-cf-shim: <colo>`. The `cf.*` properties are a shim extension that
//! exposes the Worker's `request.cf` object.

use log::info;
use proxy_wasm::hostcalls;
use proxy_wasm::traits::*;
use proxy_wasm::types::*;

proxy_wasm::main! {{
    proxy_wasm::set_log_level(LogLevel::Info);
    proxy_wasm::set_root_context(|_| -> Box<dyn RootContext> {
        Box::new(Root { blocked: Vec::new(), requests: None })
    });
}}

struct Root {
    blocked: Vec<String>,
    requests: Option<u32>,
}

impl Context for Root {}

impl RootContext for Root {
    fn on_configure(&mut self, _: usize) -> bool {
        if let Some(config) = self.get_plugin_configuration() {
            let text = String::from_utf8_lossy(&config);
            self.blocked = text
                .split(',')
                .map(|code| code.trim().to_ascii_uppercase())
                .filter(|code| !code.is_empty())
                .collect();
        }
        self.requests =
            hostcalls::define_metric(MetricType::Counter, "cf_plugin_requests_total").ok();
        info!("cf-plugin configured, blocking {:?}", self.blocked);
        true
    }

    fn create_http_context(&self, _: u32) -> Option<Box<dyn HttpContext>> {
        Some(Box::new(Filter {
            blocked: self.blocked.clone(),
            requests: self.requests,
        }))
    }

    fn get_type(&self) -> Option<ContextType> {
        Some(ContextType::HttpContext)
    }
}

struct Filter {
    blocked: Vec<String>,
    requests: Option<u32>,
}

impl Filter {
    fn property_string(&self, path: Vec<&str>) -> Option<String> {
        self.get_property(path)
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
    }
}

impl Context for Filter {}

impl HttpContext for Filter {
    fn on_http_request_headers(&mut self, _: usize, _: bool) -> Action {
        if let Some(id) = self.requests {
            let _ = hostcalls::increment_metric(id, 1);
        }
        let country = self
            .property_string(vec!["cf", "country"])
            .unwrap_or_default();
        if self.blocked.iter().any(|code| *code == country) {
            info!("blocking request from {}", country);
            self.send_http_response(
                403,
                vec![("content-type", "text/plain")],
                Some(b"blocked by country\n"),
            );
            return Action::Pause;
        }
        if !country.is_empty() {
            self.add_http_request_header("x-cf-country", &country);
        }
        // Ask the shim to cache the upstream response for a minute.
        let _ = self.set_property(vec!["cf", "fetch", "cache_ttl"], Some(b"60"));
        Action::Continue
    }

    fn on_http_response_headers(&mut self, _: usize, _: bool) -> Action {
        let colo = self
            .property_string(vec!["cf", "colo"])
            .unwrap_or_else(|| "unknown".into());
        self.add_http_response_header("x-cf-shim", &colo);
        if let Some(source) = self.property_string(vec!["source", "address"]) {
            self.add_http_response_header("x-cf-shim-source", &source);
        }
        Action::Continue
    }
}
