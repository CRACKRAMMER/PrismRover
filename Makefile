.PHONY: help test lint build build-daemon build-web build-all clean run-up

BIN_DIR := bin
WEB_DIR := apps/web
VERSION ?= 0.2.0
COMMIT := $(shell git rev-parse --short HEAD 2>/dev/null || echo "dev")

help:
	@echo "PrismRover (prover) Rust v2 Build Targets:"
	@echo "  make test         - Run Rust workspace unit & integration tests"
	@echo "  make lint         - Run cargo clippy --workspace --all-targets -D warnings"
	@echo "  make build        - Build prover, proverd, prover-coord, and rover-engine (release)"
	@echo "  make build-web    - Build React/Vite UI bundle for Tauri v2"
	@echo "  make build-all    - Build UI + Rust release binaries into bin/dist"
	@echo "  make run-up       - Run prover up locally on 127.0.0.1:7420"
	@echo "  make clean        - Remove compiled binaries"

test:
	cargo test --workspace --locked

lint:
	cargo clippy --workspace --all-targets --locked -- -D warnings

build: build-daemon

build-web:
	cd $(WEB_DIR) && npm run build

build-daemon:
	@mkdir -p $(BIN_DIR)
	PROVER_COMMIT="$(COMMIT)" cargo build --release --locked --workspace --bins
	cp target/release/prover $(BIN_DIR)/prover
	cp target/release/proverd $(BIN_DIR)/proverd
	cp target/release/prover-coord $(BIN_DIR)/prover-coord
	cp target/release/rover-engine $(BIN_DIR)/rover-engine

build-all:
	@VERSION="$(VERSION)" DIST_DIR="$(abspath $(BIN_DIR))/dist" bash scripts/build-all.sh --skip-web

run-up:
	cargo run --locked -p prover -- up

clean:
	rm -rf $(BIN_DIR)
