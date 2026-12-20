.PHONY: help test test-race build build-daemon build-web build-all clean run-up

BIN_DIR := bin
DAEMON_DIR := apps/daemon
WEB_DIR := apps/web
VERSION ?= 0.2.0
COMMIT := $(shell git rev-parse --short HEAD 2>/dev/null || echo "dev")
LDFLAGS := -s -w -X github.com/prism-rover/prover/apps/daemon/internal/daemon.Version=$(VERSION) -X github.com/prism-rover/prover/apps/daemon/internal/daemon.Commit=$(COMMIT)

help:
	@echo "PrismRover (prover) Build Targets:"
	@echo "  make test         - Run Go unit & integration tests (CGO_ENABLED=0)"
	@echo "  make test-race    - Run Go tests with race detector"
	@echo "  make build        - Build prover and proverd for current OS/arch (CGO_ENABLED=0)"
	@echo "  make build-web    - Build React/Vite UI bundle for Tauri v2"
	@echo "  make build-all    - Cross-compile prover & proverd for linux/darwin/windows"
	@echo "  make run-up       - Run prover up locally on 127.0.0.1:7420"
	@echo "  make clean        - Remove compiled binaries"

test:
	cd $(DAEMON_DIR) && CGO_ENABLED=0 go test -v ./...

test-race:
	cd $(DAEMON_DIR) && go test -race ./...

build: build-daemon

build-web:
	cd $(WEB_DIR) && npm run build

build-daemon:
	@mkdir -p $(BIN_DIR)
	cd $(DAEMON_DIR) && CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o ../../$(BIN_DIR)/prover ./cmd/prover
	cd $(DAEMON_DIR) && CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o ../../$(BIN_DIR)/proverd ./cmd/proverd
	cd $(DAEMON_DIR) && CGO_ENABLED=0 go build -ldflags "$(LDFLAGS)" -o ../../$(BIN_DIR)/prover-coord ./cmd/prover-coord

build-all:
	@VERSION="$(VERSION)" DIST_DIR="$(abspath $(BIN_DIR))/dist" bash scripts/build-all.sh --skip-web

run-up:
	cd $(DAEMON_DIR) && CGO_ENABLED=0 go run ./cmd/prover up

clean:
	rm -rf $(BIN_DIR)
