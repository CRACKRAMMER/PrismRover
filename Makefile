.PHONY: help test test-race build build-daemon build-web build-all clean run-up

BIN_DIR := bin
DAEMON_DIR := apps/daemon
WEB_DIR := apps/web
VERSION ?= 0.1.0-dev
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
	@mkdir -p $(BIN_DIR)/dist
	@for pair in "linux amd64" "linux arm64" "darwin amd64" "darwin arm64" "windows amd64"; do \
		set -- $$pair; \
		os=$$1; arch=$$2; ext=""; \
		if [ "$$os" = "windows" ]; then ext=".exe"; fi; \
		echo "Building $$os/$$arch..."; \
		(cd $(DAEMON_DIR) && CGO_ENABLED=0 GOOS=$$os GOARCH=$$arch go build -ldflags "$(LDFLAGS)" -o ../../$(BIN_DIR)/dist/prover-$$os-$$arch$$ext ./cmd/prover); \
		(cd $(DAEMON_DIR) && CGO_ENABLED=0 GOOS=$$os GOARCH=$$arch go build -ldflags "$(LDFLAGS)" -o ../../$(BIN_DIR)/dist/proverd-$$os-$$arch$$ext ./cmd/proverd); \
		(cd $(DAEMON_DIR) && CGO_ENABLED=0 GOOS=$$os GOARCH=$$arch go build -ldflags "$(LDFLAGS)" -o ../../$(BIN_DIR)/dist/prover-coord-$$os-$$arch$$ext ./cmd/prover-coord); \
	done

run-up:
	cd $(DAEMON_DIR) && CGO_ENABLED=0 go run ./cmd/prover up

clean:
	rm -rf $(BIN_DIR)
