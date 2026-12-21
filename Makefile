# proxy-wasm-cf-shim developer entry points.
SDK      := third_party/proxy-wasm-rust-sdk
EXAMPLES := hello_world http_headers http_config http_body http_auth_random
TARGET   := wasm32-wasip1
CARGO_TARGET_DIR ?= build/cargo-target
WASM_OUT := build/wasm

.PHONY: all deps wasm sdk-examples cf-plugin fixtures template-plugin build test lint fmt fmt-check typecheck dev check clean

all: wasm fixtures build test

deps:
	npm ci

## Build every plugin used by the tests and the template.
wasm: sdk-examples cf-plugin

sdk-examples:
	@mkdir -p $(WASM_OUT)
	@for e in $(EXAMPLES); do \
	  echo "building $$e"; \
	  cargo build -q --release --target $(TARGET) \
	    --manifest-path $(SDK)/examples/$$e/Cargo.toml --target-dir $(CARGO_TARGET_DIR) || exit 1; \
	  cp $(CARGO_TARGET_DIR)/$(TARGET)/release/proxy_wasm_example_$${e}.wasm $(WASM_OUT)/$$e.wasm; \
	done

cf-plugin:
	@mkdir -p $(WASM_OUT)
	cargo build -q --release --target $(TARGET) \
	  --manifest-path examples/cf-plugin/Cargo.toml --target-dir $(CARGO_TARGET_DIR)
	cp $(CARGO_TARGET_DIR)/$(TARGET)/release/cf_plugin.wasm $(WASM_OUT)/cf_plugin.wasm

## Copy built plugins where the vitest suite imports them from.
fixtures: wasm
	@mkdir -p packages/host/test/fixtures
	cp $(WASM_OUT)/*.wasm packages/host/test/fixtures/

## Give the template Worker a plugin to run (http_headers by default).
TEMPLATE_PLUGIN ?= http_headers
template-plugin: wasm
	cp $(WASM_OUT)/$(TEMPLATE_PLUGIN).wasm packages/template/plugin.wasm

build:
	npm run build

test: fixtures
	npm test

typecheck:
	npm run typecheck

lint:
	npm run lint

fmt:
	npm run fmt
	cargo fmt --manifest-path examples/cf-plugin/Cargo.toml

fmt-check:
	npm run fmt:check
	cargo fmt --manifest-path examples/cf-plugin/Cargo.toml -- --check

## Run the template Worker locally with the http_headers example plugin.
dev: build template-plugin
	npm run dev -w proxy-wasm-cf-shim-template

## Bundle the template without deploying.
check: build template-plugin
	npm run check -w proxy-wasm-cf-shim-template

clean:
	rm -rf build packages/*/dist packages/*/.wrangler packages/host/test/fixtures packages/template/plugin.wasm
