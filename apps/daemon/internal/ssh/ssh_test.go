package ssh

import (
	"bufio"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/store"
	gossh "golang.org/x/crypto/ssh"
)

const (
	fakeProverdEnv     = "PROVER_SSH_TEST_FAKE_PROVERD"
	fakeProverdVersion = "9.9.9-test"
)

// TestMain lets the test binary double as a fake remote `proverd` once Auto-Bootstrap has
// uploaded it over SSH (the in-process SSH server exports fakeProverdEnv to remote commands).
func TestMain(m *testing.M) {
	if os.Getenv(fakeProverdEnv) == "1" {
		os.Exit(fakeProverdMain(os.Args[1:]))
	}
	os.Exit(m.Run())
}

func fakeProverdMain(args []string) int {
	var configDir, dataDir, listen string
	for i := 0; i < len(args); i++ {
		next := func() string {
			if i+1 < len(args) {
				i++
				return args[i]
			}
			return ""
		}
		switch args[i] {
		case "--version":
			fmt.Printf("proverd %s (commit test, protocol %s, %s, %s/%s)\n", fakeProverdVersion, protocol.ProtocolVersion, runtime.Version(), runtime.GOOS, runtime.GOARCH)
			return 0
		case "--config-dir":
			configDir = next()
		case "--data-dir":
			dataDir = next()
		case "--listen":
			listen = next()
		}
	}
	cfg, err := config.Load(configDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "fake proverd: load config: %v\n", err)
		return 1
	}
	if listen == "" {
		listen = cfg.ListenAddr
	}
	authorized := func(r *http.Request) bool {
		return r.Header.Get("Authorization") == "Bearer "+cfg.AuthToken
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/healthz", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "node": map[string]any{"version": fakeProverdVersion, "id": cfg.NodeID}})
	})
	mux.HandleFunc("/api/info", func(w http.ResponseWriter, r *http.Request) {
		if !authorized(r) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"proxied": true, "nodeId": cfg.NodeID, "dataDir": dataDir, "query": r.URL.RawQuery})
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		if !authorized(r) {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		c, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
		if err != nil {
			return
		}
		defer c.CloseNow()
		for {
			typ, data, err := c.Read(r.Context())
			if err != nil {
				return
			}
			if err := c.Write(r.Context(), typ, append([]byte("echo:"), data...)); err != nil {
				return
			}
		}
	})
	fmt.Fprintf(os.Stderr, "fake proverd listening on %s\n", listen)
	if err := http.ListenAndServe(listen, mux); err != nil {
		fmt.Fprintf(os.Stderr, "fake proverd: %v\n", err)
		return 1
	}
	return 0
}

// ============================================================================
// In-process pure-Go SSH server
// ============================================================================

type testSSHServer struct {
	t          *testing.T
	ln         net.Listener
	port       int
	hostSigner gossh.Signer
	home       string
	env        []string

	mu            sync.Mutex
	authorized    map[string]bool
	conns         []net.Conn
	handshakes    int
	directTCPIP   []string
	windowChanges []string
	execs         []string
	wg            sync.WaitGroup
}

func newTestSSHServer(t *testing.T, authorized ...gossh.PublicKey) *testSSHServer {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := gossh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	s := &testSSHServer{
		t:          t,
		ln:         ln,
		port:       ln.Addr().(*net.TCPAddr).Port,
		hostSigner: signer,
		home:       home,
		authorized: map[string]bool{},
		env: []string{
			"HOME=" + home,
			"PATH=" + os.Getenv("PATH"),
			"LANG=C",
			fakeProverdEnv + "=1",
		},
	}
	for _, k := range authorized {
		s.authorized[string(k.Marshal())] = true
	}
	s.wg.Add(1)
	go s.serve()
	t.Cleanup(s.Close)
	return s
}

func (s *testSSHServer) config() *gossh.ServerConfig {
	cfg := &gossh.ServerConfig{
		PublicKeyCallback: func(_ gossh.ConnMetadata, key gossh.PublicKey) (*gossh.Permissions, error) {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.authorized[string(key.Marshal())] {
				return &gossh.Permissions{}, nil
			}
			return nil, errors.New("unauthorized key")
		},
	}
	cfg.AddHostKey(s.hostSigner)
	return cfg
}

func (s *testSSHServer) serve() {
	defer s.wg.Done()
	for {
		nc, err := s.ln.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		s.conns = append(s.conns, nc)
		s.mu.Unlock()
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			s.handleConn(nc)
		}()
	}
}

func (s *testSSHServer) handleConn(nc net.Conn) {
	defer nc.Close()
	sc, chans, reqs, err := gossh.NewServerConn(nc, s.config())
	if err != nil {
		return
	}
	defer sc.Close()
	s.mu.Lock()
	s.handshakes++
	s.mu.Unlock()
	go func() {
		for req := range reqs {
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}()
	for newCh := range chans {
		switch newCh.ChannelType() {
		case "session":
			s.wg.Add(1)
			go func(nc gossh.NewChannel) {
				defer s.wg.Done()
				s.handleSession(nc)
			}(newCh)
		case "direct-tcpip":
			s.wg.Add(1)
			go func(nc gossh.NewChannel) {
				defer s.wg.Done()
				s.handleDirectTCPIP(nc)
			}(newCh)
		default:
			_ = newCh.Reject(gossh.UnknownChannelType, "unsupported")
		}
	}
}

func (s *testSSHServer) handleDirectTCPIP(newCh gossh.NewChannel) {
	var payload struct {
		Host     string
		Port     uint32
		OrigHost string
		OrigPort uint32
	}
	if err := gossh.Unmarshal(newCh.ExtraData(), &payload); err != nil {
		_ = newCh.Reject(gossh.ConnectionFailed, "bad payload")
		return
	}
	addr := net.JoinHostPort(payload.Host, strconv.Itoa(int(payload.Port)))
	s.mu.Lock()
	s.directTCPIP = append(s.directTCPIP, addr)
	s.mu.Unlock()
	upstream, err := net.DialTimeout("tcp", addr, 5*time.Second)
	if err != nil {
		_ = newCh.Reject(gossh.ConnectionFailed, err.Error())
		return
	}
	ch, reqs, err := newCh.Accept()
	if err != nil {
		_ = upstream.Close()
		return
	}
	go gossh.DiscardRequests(reqs)
	done := make(chan struct{}, 2)
	go func() {
		_, _ = io.Copy(ch, upstream)
		_ = ch.CloseWrite()
		done <- struct{}{}
	}()
	go func() {
		_, _ = io.Copy(upstream, ch)
		if tc, ok := upstream.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
		done <- struct{}{}
	}()
	<-done
	<-done
	_ = ch.Close()
	_ = upstream.Close()
}

func (s *testSSHServer) handleSession(newCh gossh.NewChannel) {
	ch, reqs, err := newCh.Accept()
	if err != nil {
		return
	}
	defer ch.Close()
	started := false
	run := func(command string) {
		var cmd *exec.Cmd
		if command == "" {
			cmd = exec.Command("/bin/sh")
		} else {
			cmd = exec.Command("/bin/sh", "-c", command)
		}
		cmd.Env = s.env
		cmd.Dir = s.home
		stdinPipe, err := cmd.StdinPipe()
		if err != nil {
			_ = ch.Close()
			return
		}
		cmd.Stdout = ch
		cmd.Stderr = ch.Stderr()
		cmd.WaitDelay = 3 * time.Second
		if err := cmd.Start(); err != nil {
			_ = stdinPipe.Close()
			_, _ = ch.SendRequest("exit-status", false, gossh.Marshal(struct{ Status uint32 }{127}))
			_ = ch.Close()
			return
		}
		go func() {
			_, _ = io.Copy(stdinPipe, ch)
			_ = stdinPipe.Close()
		}()
		code := 0
		if err := cmd.Wait(); err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				code = exitErr.ExitCode()
			} else {
				code = 127
			}
		}
		_, _ = ch.SendRequest("exit-status", false, gossh.Marshal(struct{ Status uint32 }{uint32(code)}))
		_ = ch.Close()
	}
	for req := range reqs {
		switch req.Type {
		case "pty-req", "env":
			_ = req.Reply(true, nil)
		case "window-change":
			var wc struct{ Cols, Rows, W, H uint32 }
			if gossh.Unmarshal(req.Payload, &wc) == nil {
				s.mu.Lock()
				s.windowChanges = append(s.windowChanges, fmt.Sprintf("%dx%d", wc.Cols, wc.Rows))
				s.mu.Unlock()
			}
			if req.WantReply {
				_ = req.Reply(true, nil)
			}
		case "exec", "shell":
			if started {
				_ = req.Reply(false, nil)
				continue
			}
			started = true
			command := ""
			if req.Type == "exec" {
				var ex struct{ Command string }
				_ = gossh.Unmarshal(req.Payload, &ex)
				command = ex.Command
				s.mu.Lock()
				s.execs = append(s.execs, command)
				s.mu.Unlock()
			}
			_ = req.Reply(true, nil)
			go run(command)
		default:
			if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}
}

// KillConnections abruptly drops every live client connection (simulates network loss).
func (s *testSSHServer) KillConnections() {
	s.mu.Lock()
	conns := s.conns
	s.conns = nil
	s.mu.Unlock()
	for _, c := range conns {
		_ = c.Close()
	}
}

func (s *testSSHServer) Close() {
	_ = s.ln.Close()
	s.KillConnections()
	done := make(chan struct{})
	go func() {
		s.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		s.t.Log("test ssh server: timed out waiting for handlers")
	}
}

func (s *testSSHServer) Handshakes() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.handshakes
}

func (s *testSSHServer) DirectTCPIP() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.directTCPIP...)
}

func (s *testSSHServer) WindowChanges() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.windowChanges...)
}

// killRemoteProverd terminates a bootstrapped fake proverd left running in the server's HOME.
func (s *testSSHServer) killRemoteProverd() {
	raw, err := os.ReadFile(filepath.Join(s.home, ".prover", "proverd.pid"))
	if err != nil {
		return
	}
	if pid, err := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil && pid > 0 {
		if p, err := os.FindProcess(pid); err == nil {
			_ = p.Kill()
		}
	}
}

// ============================================================================
// Helpers
// ============================================================================

func writeClientKey(t *testing.T, dir, name, passphrase string) (string, gossh.PublicKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	var block *pem.Block
	if passphrase == "" {
		block, err = gossh.MarshalPrivateKey(priv, "prover-test")
	} else {
		block, err = gossh.MarshalPrivateKeyWithPassphrase(priv, "prover-test", []byte(passphrase))
	}
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, name)
	if err := os.WriteFile(path, pem.EncodeToMemory(block), 0o600); err != nil {
		t.Fatal(err)
	}
	sshPub, err := gossh.NewPublicKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	return path, sshPub
}

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

func newTestStore(t *testing.T) *store.Store {
	t.Helper()
	st, err := store.Open(":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func addManualTarget(t *testing.T, st *store.Store, id string, srv *testSSHServer, keyPath string, controlMaster bool) {
	t.Helper()
	err := st.UpsertSSHTarget(context.Background(), protocol.SSHTargetConfig{
		ID:            id,
		Name:          id,
		Host:          id,
		Hostname:      "127.0.0.1",
		User:          "rover",
		Port:          srv.port,
		IdentityFile:  keyPath,
		ControlMaster: controlMaster,
		AutoBootstrap: true,
		Source:        "manual",
	})
	if err != nil {
		t.Fatal(err)
	}
}

func baseOptions(t *testing.T, dir string) Options {
	return Options{
		SSHConfigPath:  filepath.Join(dir, "ssh_config"),
		KnownHostsPath: filepath.Join(dir, "known_hosts"),
		HostKeyMode:    HostKeyTOFU,
		DisableAgent:   true,
		DataDir:        filepath.Join(dir, "data"),
		DialTimeout:    10 * time.Second,
		Logf:           t.Logf,
	}
}

func waitFor(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
}

// ============================================================================
// ~/.ssh/config parsing
// ============================================================================

func TestSSHConfigParsing(t *testing.T) {
	dir := t.TempDir()
	home, _ := os.UserHomeDir()
	if err := os.MkdirAll(filepath.Join(dir, "conf.d"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "conf.d", "work.conf"), []byte(`
Host buildbox
    HostName 10.0.0.42
    User builder
    Port 2202
    IdentityFile ~/.ssh/id_build
`), 0o600); err != nil {
		t.Fatal(err)
	}
	cfgPath := filepath.Join(dir, "config")
	if err := os.WriteFile(cfgPath, []byte(`
# Global defaults
ServerAliveInterval 30

Include conf.d/*.conf

Host bastion
    HostName bastion.example.com
    User jump
    Port=2222
    IdentityFile "~/.ssh/id_bastion"

Host gpu-box gpu-alias
    HostName 192.168.1.50
    User ml
    ProxyJump bastion
    IdentityFile %d/.ssh/id_%h
    ControlMaster auto
    ControlPath ~/.ssh/cm-%r@%h:%p

Host *.internal !secret.internal
    User internal-user
    ProxyJump bastion

Match all
    StrictHostKeyChecking accept-new

Host *
    User default-user
    Port 22
    IdentityFile ~/.ssh/id_ed25519
`), 0o600); err != nil {
		t.Fatal(err)
	}

	cfg, err := ParseSSHConfigFile(cfgPath)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}

	gpu := cfg.Resolve("gpu-box")
	if gpu.HostName != "192.168.1.50" || gpu.User != "ml" || gpu.Port != 22 || gpu.ProxyJump != "bastion" {
		t.Fatalf("gpu-box resolved incorrectly: %+v", gpu)
	}
	if !gpu.ControlMasterEnabled() || gpu.ServerAliveInterval != 30 || gpu.StrictHostKeyChecking != "accept-new" {
		t.Fatalf("gpu-box options incorrect: %+v", gpu)
	}
	wantID := filepath.Join(home, ".ssh", "id_192.168.1.50")
	if len(gpu.IdentityFiles) != 2 || gpu.IdentityFiles[0] != wantID || gpu.IdentityFiles[1] != filepath.Join(home, ".ssh", "id_ed25519") {
		t.Fatalf("gpu-box identity files = %v (want %s first)", gpu.IdentityFiles, wantID)
	}
	if gpu.ControlPath != filepath.Join(home, ".ssh", "cm-ml@192.168.1.50:22") {
		t.Fatalf("control path = %q", gpu.ControlPath)
	}

	bastion := cfg.Resolve("bastion")
	if bastion.Port != 2222 || bastion.User != "jump" || bastion.IdentityFiles[0] != filepath.Join(home, ".ssh", "id_bastion") {
		t.Fatalf("bastion resolved incorrectly: %+v", bastion)
	}

	inc := cfg.Resolve("buildbox")
	if inc.HostName != "10.0.0.42" || inc.Port != 2202 || inc.User != "builder" || inc.IdentityFiles[0] != filepath.Join(home, ".ssh", "id_build") {
		t.Fatalf("Include'd host resolved incorrectly: %+v", inc)
	}

	db := cfg.Resolve("db.internal")
	if db.User != "internal-user" || db.ProxyJump != "bastion" || db.HostName != "" {
		t.Fatalf("wildcard host resolved incorrectly: %+v", db)
	}
	secret := cfg.Resolve("secret.internal")
	if secret.User != "default-user" || secret.ProxyJump != "" {
		t.Fatalf("negated pattern should not match: %+v", secret)
	}

	hosts := cfg.Hosts()
	want := []string{"buildbox", "bastion", "gpu-box", "gpu-alias"}
	if strings.Join(hosts, ",") != strings.Join(want, ",") {
		t.Fatalf("Hosts() = %v, want %v (wildcards filtered)", hosts, want)
	}

	targets := cfg.Targets()
	var gpuTarget protocol.SSHTargetConfig
	for _, tg := range targets {
		if tg.Host == "gpu-box" {
			gpuTarget = tg
		}
	}
	if gpuTarget.ID != "sshcfg_gpu-box" || gpuTarget.Source != "ssh_config" || gpuTarget.ProxyJump != "bastion" ||
		gpuTarget.Port != 22 || gpuTarget.Hostname != "192.168.1.50" || !gpuTarget.ControlMaster || gpuTarget.IdentityFile != wantID {
		t.Fatalf("gpu target = %+v", gpuTarget)
	}

	stored := []protocol.SSHTargetConfig{{ID: "ssh_manual1", Name: "Manual GPU", Host: "gpu-box", Source: "manual"}}
	merged := MergeTargets(stored, targets)
	if len(merged) != len(targets) {
		t.Fatalf("merged len = %d, want %d (manual overrides gpu-box)", len(merged), len(targets))
	}
	if merged[0].ID != "ssh_manual1" {
		t.Fatalf("manual targets should sort first: %+v", merged[0])
	}
	for _, m := range merged {
		if m.ID == "sshcfg_gpu-box" {
			t.Fatalf("config target should be shadowed by manual target with same alias")
		}
	}
}

func TestConfigHelpers(t *testing.T) {
	cases := []struct {
		pat, s string
		want   bool
	}{
		{"*", "anything", true}, {"*.example.com", "a.example.com", true}, {"*.example.com", "example.com", false},
		{"gpu-?", "gpu-1", true}, {"gpu-?", "gpu-12", false}, {"a*b*c", "aXXbYYc", true}, {"a*b*c", "aXXbYY", false},
	}
	for _, c := range cases {
		if got := wildcardMatch(c.pat, c.s); got != c.want {
			t.Errorf("wildcardMatch(%q,%q)=%v want %v", c.pat, c.s, got, c.want)
		}
	}
	u, h, p := parseJumpSpec("alice@jump.example.com:2200")
	if u != "alice" || h != "jump.example.com" || p != 2200 {
		t.Fatalf("parseJumpSpec = %q %q %d", u, h, p)
	}
	u, h, p = parseJumpSpec("[::1]:2022")
	if u != "" || h != "::1" || p != 2022 {
		t.Fatalf("parseJumpSpec ipv6 = %q %q %d", u, h, p)
	}
	key, args, err := tokenizeConfigLine(`IdentityFile="/path with space/key" # comment`)
	if err != nil || key != "identityfile" || len(args) != 1 || args[0] != "/path with space/key" {
		t.Fatalf("tokenize = %q %v %v", key, args, err)
	}
	if g, a, err := parseUname("Linux x86_64\n"); err != nil || g != "linux" || a != "amd64" {
		t.Fatalf("parseUname linux = %s %s %v", g, a, err)
	}
	if g, a, err := parseUname("Darwin arm64"); err != nil || g != "darwin" || a != "arm64" {
		t.Fatalf("parseUname darwin = %s %s %v", g, a, err)
	}
	if _, _, err := parseUname("Plan9 mips"); err == nil {
		t.Fatal("expected unsupported OS error")
	}
	if v := parseVersionOutput("proverd 1.2.3 (commit abc, protocol 1.0.0)\n"); v != "1.2.3" {
		t.Fatalf("parseVersionOutput = %q", v)
	}
	if ip := decodeProcIP("0100007F"); ip.String() != "127.0.0.1" {
		t.Fatalf("decodeProcIP = %v", ip)
	}
	if ip := decodeProcIP("00000000000000000000000001000000"); ip.String() != "::1" {
		t.Fatalf("decodeProcIP v6 = %v", ip)
	}
	if got := remoteShellPath("~/.prover/bin/proverd"); got != `"$HOME"/'.prover/bin/proverd'` {
		t.Fatalf("remoteShellPath = %s", got)
	}
}

// ============================================================================
// known_hosts verification
// ============================================================================

func TestKnownHostsVerification(t *testing.T) {
	dir := t.TempDir()
	khPath := filepath.Join(dir, "known_hosts")
	_, privA, _ := ed25519.GenerateKey(rand.Reader)
	_, privB, _ := ed25519.GenerateKey(rand.Reader)
	signerA, _ := gossh.NewSignerFromKey(privA)
	signerB, _ := gossh.NewSignerFromKey(privB)
	keyA, keyB := signerA.PublicKey(), signerB.PublicKey()
	remote := &net.TCPAddr{IP: net.ParseIP("10.1.2.3"), Port: 2222}

	fp := Fingerprint(keyA)
	if !strings.HasPrefix(fp, "SHA256:") || len(fp) < 40 {
		t.Fatalf("fingerprint = %q", fp)
	}

	strict := NewKnownHosts(HostKeyStrict, khPath)
	if err := strict.Verify("gpu.example.com:2222", remote, keyA); !errors.Is(err, ErrHostKeyUnknown) {
		t.Fatalf("strict unknown host: err = %v", err)
	}

	var learned string
	tofu := NewKnownHosts(HostKeyTOFU, khPath)
	tofu.OnLearn = func(host, f string) { learned = host + " " + f }
	if err := tofu.Verify("gpu.example.com:2222", remote, keyA); err != nil {
		t.Fatalf("tofu first use: %v", err)
	}
	if !strings.Contains(learned, fp) {
		t.Fatalf("OnLearn not invoked with fingerprint: %q", learned)
	}
	raw, _ := os.ReadFile(khPath)
	if !strings.Contains(string(raw), "[gpu.example.com]:2222 ssh-ed25519 ") {
		t.Fatalf("known_hosts not appended correctly:\n%s", raw)
	}
	// Known now: strict accepts, TOFU accepts without re-append.
	if err := strict.Verify("gpu.example.com:2222", remote, keyA); err != nil {
		t.Fatalf("strict known host: %v", err)
	}
	if err := tofu.Verify("gpu.example.com:2222", remote, keyA); err != nil {
		t.Fatalf("tofu known host: %v", err)
	}
	raw2, _ := os.ReadFile(khPath)
	if strings.Count(string(raw2), "\n") != 1 {
		t.Fatalf("known_hosts should contain exactly one line:\n%s", raw2)
	}
	// Changed key: rejected in both modes.
	for _, kh := range []*KnownHosts{strict, tofu} {
		err := kh.Verify("gpu.example.com:2222", remote, keyB)
		var hkErr *HostKeyError
		if !errors.Is(err, ErrHostKeyMismatch) || !errors.As(err, &hkErr) || len(hkErr.Known) != 1 || !strings.Contains(hkErr.Known[0], fp) {
			t.Fatalf("mismatch (%s): err = %v", kh.Mode(), err)
		}
	}
	// Explicit Add of a second host works and is idempotent.
	if err := strict.Add("other:22", keyB); err != nil {
		t.Fatal(err)
	}
	if err := strict.Add("other:22", keyB); err != nil {
		t.Fatal(err)
	}
	if err := strict.Verify("other:22", remote, keyB); err != nil {
		t.Fatalf("strict after Add: %v", err)
	}
	raw3, _ := os.ReadFile(khPath)
	if strings.Count(string(raw3), "\n") != 2 {
		t.Fatalf("expected 2 known_hosts lines:\n%s", raw3)
	}
}

// ============================================================================
// SSH connect + exec + Auto-Bootstrap + Hub Tunnel proxy + RemoteAction
// ============================================================================

func TestConnectBootstrapProxyAndRemoteActions(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("remote side requires POSIX sh")
	}
	dir := t.TempDir()
	keyPath, pub := writeClientKey(t, dir, "id_test", "")
	srv := newTestSSHServer(t, pub)
	t.Cleanup(srv.killRemoteProverd)
	st := newTestStore(t)
	addManualTarget(t, st, "ssh_box", srv, keyPath, true)

	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	opts := baseOptions(t, dir)
	opts.Store = st
	opts.LocalBinaryPath = exe
	opts.LocalVersion = fakeProverdVersion
	opts.RemotePort = freePort(t)
	opts.HealthTimeout = 30 * time.Second
	var updatesMu sync.Mutex
	var updates []string
	opts.OnTargetUpdate = func(tg protocol.SSHTargetConfig) {
		updatesMu.Lock()
		updates = append(updates, tg.Status)
		updatesMu.Unlock()
	}
	m := NewManager(opts)
	t.Cleanup(func() { _ = m.Close() })

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()

	auto := true
	res, err := m.Connect(ctx, protocol.SSHConnectParams{TargetID: "ssh_box", AutoBootstrap: &auto})
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	if !res.Connected || res.RemoteURL != "/proxy/ssh/ssh_box/ws" {
		t.Fatalf("connect result = %+v", res)
	}
	if res.Target.Status != "online" || res.Target.RemoteVersion != fakeProverdVersion || res.Target.RemoteOS != runtime.GOOS || res.Target.RemoteArch != runtime.GOARCH {
		t.Fatalf("connect target overlay = %+v", res.Target)
	}
	if res.Target.LastError != "" {
		t.Fatalf("unexpected lastError: %s", res.Target.LastError)
	}
	updatesMu.Lock()
	if len(updates) == 0 || updates[0] != "connecting" {
		t.Fatalf("expected connecting->online status updates, got %v", updates)
	}
	updatesMu.Unlock()

	// TOFU recorded the server host key.
	kh, _ := os.ReadFile(opts.KnownHostsPath)
	if !strings.Contains(string(kh), fmt.Sprintf("[127.0.0.1]:%d", srv.port)) {
		t.Fatalf("known_hosts missing server entry:\n%s", kh)
	}

	// Binary uploaded via stdin and installed atomically.
	remoteBin := filepath.Join(srv.home, ".prover", "bin", "proverd")
	localInfo, _ := os.Stat(exe)
	remoteInfo, err := os.Stat(remoteBin)
	if err != nil || remoteInfo.Size() != localInfo.Size() || remoteInfo.Mode()&0o111 == 0 {
		t.Fatalf("remote binary not installed correctly: %v %+v", err, remoteInfo)
	}
	if _, err := os.Stat(remoteBin + ".tmp"); !os.IsNotExist(err) {
		t.Fatalf("temporary upload file left behind: %v", err)
	}

	// Plain exec.
	out, err := m.Exec(ctx, "ssh_box", "echo hello-$((6*7)) && echo err >&2 && exit 3", nil)
	if err != nil || strings.TrimSpace(out.Stdout) != "hello-42" || strings.TrimSpace(out.Stderr) != "err" || out.ExitCode != 3 {
		t.Fatalf("exec = %+v err=%v", out, err)
	}

	// ListTargets overlays live state.
	targets, err := m.ListTargets(ctx, true)
	if err != nil || len(targets) != 1 || targets[0].Status != "online" || targets[0].RTTMs <= 0 || targets[0].RemoteVersion != fakeProverdVersion {
		t.Fatalf("ListTargets = %+v err=%v", targets, err)
	}

	// Hub Tunnel HTTP proxy injects the remote token and strips the hub token.
	hub := httptest.NewServer(m.ProxyHandler())
	defer hub.Close()
	resp, err := http.Get(hub.URL + "/proxy/ssh/ssh_box/api/info?token=hub-secret&x=1")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != 200 || !strings.Contains(string(body), `"proxied":true`) || strings.Contains(string(body), "hub-secret") || !strings.Contains(string(body), `"query":"x=1"`) {
		t.Fatalf("proxy /api/info = %d %s", resp.StatusCode, body)
	}
	resp, err = http.Get(hub.URL + "/proxy/ssh/unknown_target/healthz")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown target proxy status = %d", resp.StatusCode)
	}

	// Hub Tunnel WebSocket proxy.
	wsURL := "ws" + strings.TrimPrefix(hub.URL, "http") + res.RemoteURL
	wsc, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("ws dial via proxy: %v", err)
	}
	if err := wsc.Write(ctx, websocket.MessageText, []byte("ping")); err != nil {
		t.Fatal(err)
	}
	_, msg, err := wsc.Read(ctx)
	if err != nil || string(msg) != "echo:ping" {
		t.Fatalf("ws echo = %q err=%v", msg, err)
	}
	_ = wsc.Close(websocket.StatusNormalClosure, "")

	// Second bootstrap reuses the healthy daemon without re-uploading.
	br, err := m.Bootstrap(ctx, protocol.SSHBootstrapParams{TargetID: "ssh_box"})
	if err != nil || !br.Started || br.Version != fakeProverdVersion || !strings.Contains(strings.Join(br.Logs, "\n"), "already running") {
		t.Fatalf("re-bootstrap = %+v err=%v", br, err)
	}
	if strings.Contains(strings.Join(br.Logs, "\n"), "uploaded") {
		t.Fatalf("re-bootstrap should not upload: %v", br.Logs)
	}

	// RemoteAction status.
	ra, err := m.RemoteAction(ctx, protocol.SSHRemoteActionParams{TargetID: "ssh_box", Action: "status"})
	if err != nil || !ra.OK || ra.Running == nil || !*ra.Running || ra.Version != fakeProverdVersion || !strings.Contains(ra.Output, "health: ok") {
		t.Fatalf("status = %+v err=%v", ra, err)
	}
	if strings.Contains(ra.Output, "token") {
		t.Fatalf("status output must not leak the token: %s", ra.Output)
	}

	// RemoteAction upgrade (forced re-upload + restart).
	ra, err = m.RemoteAction(ctx, protocol.SSHRemoteActionParams{TargetID: "ssh_box", Action: "upgrade"})
	if err != nil || !ra.OK || ra.Running == nil || !*ra.Running || !strings.Contains(ra.Output, "uploaded") {
		t.Fatalf("upgrade = %+v err=%v", ra, err)
	}

	// RemoteAction stop.
	ra, err = m.RemoteAction(ctx, protocol.SSHRemoteActionParams{TargetID: "ssh_box", Action: "stop"})
	if err != nil || !ra.OK || ra.Running == nil || *ra.Running || !strings.Contains(ra.Output, "proverd pid") {
		t.Fatalf("stop = %+v err=%v", ra, err)
	}
	ra, err = m.RemoteAction(ctx, protocol.SSHRemoteActionParams{TargetID: "ssh_box", Action: "status"})
	if err != nil || ra.Running == nil || *ra.Running {
		t.Fatalf("status after stop = %+v err=%v", ra, err)
	}
	resp, err = http.Get(hub.URL + "/proxy/ssh/ssh_box/healthz")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadGateway {
		t.Fatalf("proxy after stop should be 502, got %d", resp.StatusCode)
	}

	// RemoteAction clean.
	ra, err = m.RemoteAction(ctx, protocol.SSHRemoteActionParams{TargetID: "ssh_box", Action: "clean"})
	if err != nil || !ra.OK {
		t.Fatalf("clean = %+v err=%v", ra, err)
	}
	if _, err := os.Stat(filepath.Join(srv.home, ".prover")); !os.IsNotExist(err) {
		t.Fatalf("~/.prover should be removed: %v", err)
	}
	if _, err := m.RemoteAction(ctx, protocol.SSHRemoteActionParams{TargetID: "ssh_box", Action: "explode"}); err == nil {
		t.Fatal("expected invalid action error")
	}

	// Disconnect.
	if !m.Disconnect("ssh_box") || m.IsConnected("ssh_box") {
		t.Fatal("disconnect failed")
	}
	tg, _ := m.Target(ctx, "ssh_box")
	if tg.Status != "offline" {
		t.Fatalf("status after disconnect = %s", tg.Status)
	}
}

// ============================================================================
// ProxyJump chaining + ControlMaster connection reuse (via ~/.ssh/config)
// ============================================================================

func TestProxyJumpAndControlMasterReuse(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("remote side requires POSIX sh")
	}
	dir := t.TempDir()
	keyPath, pub := writeClientKey(t, dir, "id_jump", "")
	jump := newTestSSHServer(t, pub)
	target := newTestSSHServer(t, pub)

	opts := baseOptions(t, dir)
	if err := os.WriteFile(opts.SSHConfigPath, []byte(fmt.Sprintf(`
Host jumphost
    HostName 127.0.0.1
    Port %d
    User hopper
    IdentityFile %s

Host inner inner-alias
    HostName 127.0.0.1
    Port %d
    User rover
    ProxyJump jumphost
    IdentityFile %s
    ControlMaster auto
`, jump.port, keyPath, target.port, keyPath)), 0o600); err != nil {
		t.Fatal(err)
	}
	m := NewManager(opts)
	t.Cleanup(func() { _ = m.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()

	targets, err := m.ListTargets(ctx, true)
	if err != nil || len(targets) != 3 {
		t.Fatalf("ListTargets(includeConfig) = %+v err=%v", targets, err)
	}
	noBootstrap := false
	res, err := m.Connect(ctx, protocol.SSHConnectParams{TargetID: "sshcfg_inner", AutoBootstrap: &noBootstrap})
	if err != nil || !res.Connected || res.Target.ProxyJump != "jumphost" || res.Target.Source != "ssh_config" {
		t.Fatalf("connect via ProxyJump = %+v err=%v", res, err)
	}
	if res.RemoteURL != "" {
		t.Fatalf("no remote proverd should be reported: %q", res.RemoteURL)
	}
	hops := jump.DirectTCPIP()
	wantHop := fmt.Sprintf("127.0.0.1:%d", target.port)
	if len(hops) != 1 || hops[0] != wantHop {
		t.Fatalf("jump host forwarded %v, want [%s]", hops, wantHop)
	}
	out, err := m.Exec(ctx, "sshcfg_inner", "echo via-jump", nil)
	if err != nil || strings.TrimSpace(out.Stdout) != "via-jump" {
		t.Fatalf("exec via jump = %+v err=%v", out, err)
	}

	// Second alias with identical user@host:port|ProxyJump shares the ControlMaster connection.
	if _, err := m.Connect(ctx, protocol.SSHConnectParams{TargetID: "inner-alias", AutoBootstrap: &noBootstrap}); err != nil {
		t.Fatalf("connect alias: %v", err)
	}
	if target.Handshakes() != 1 || jump.Handshakes() != 1 {
		t.Fatalf("ControlMaster should reuse one connection: target=%d jump=%d handshakes", target.Handshakes(), jump.Handshakes())
	}
	shares := m.ControlMasterShares()
	if len(shares) != 1 {
		t.Fatalf("expected one pooled connection, got %v", shares)
	}
	for _, n := range shares {
		if n != 2 {
			t.Fatalf("expected 2 sharers, got %v", shares)
		}
	}
	// Releasing one sharer keeps the connection for the other.
	m.Disconnect("sshcfg_inner")
	if !m.IsConnected("sshcfg_inner-alias") {
		t.Fatal("remaining sharer lost its connection")
	}
	out, err = m.Exec(ctx, "sshcfg_inner-alias", "echo still-shared", nil)
	if err != nil || strings.TrimSpace(out.Stdout) != "still-shared" {
		t.Fatalf("exec after partial release = %+v err=%v", out, err)
	}
}

// ============================================================================
// Passphrase-protected keys & strict host keys over a real handshake
// ============================================================================

func TestPassphraseKeyAndStrictHostKey(t *testing.T) {
	dir := t.TempDir()
	keyPath, pub := writeClientKey(t, dir, "id_locked", "s3cret-pass")
	srv := newTestSSHServer(t, pub)
	st := newTestStore(t)
	addManualTarget(t, st, "ssh_locked", srv, keyPath, false)

	opts := baseOptions(t, dir)
	opts.Store = st
	m := NewManager(opts)
	t.Cleanup(func() { _ = m.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	no := false

	_, err := m.Connect(ctx, protocol.SSHConnectParams{TargetID: "ssh_locked", AutoBootstrap: &no})
	if err == nil || !strings.Contains(err.Error(), "passphrase") {
		t.Fatalf("expected passphrase-required error, got %v", err)
	}
	tg, _ := m.Target(ctx, "ssh_locked")
	if tg.Status != "error" || tg.LastError == "" {
		t.Fatalf("status after failure = %+v", tg)
	}
	res, err := m.Connect(ctx, protocol.SSHConnectParams{TargetID: "ssh_locked", Passphrase: "s3cret-pass", AutoBootstrap: &no})
	if err != nil || !res.Connected || res.RTTMs <= 0 {
		t.Fatalf("connect with passphrase = %+v err=%v", res, err)
	}

	// Strict mode against a host whose recorded key differs must fail.
	_, otherPriv, _ := ed25519.GenerateKey(rand.Reader)
	otherSigner, _ := gossh.NewSignerFromKey(otherPriv)
	strictDir := t.TempDir()
	khPath := filepath.Join(strictDir, "known_hosts")
	if err := NewKnownHosts(HostKeyStrict, khPath).Add(fmt.Sprintf("127.0.0.1:%d", srv.port), otherSigner.PublicKey()); err != nil {
		t.Fatal(err)
	}
	opts2 := baseOptions(t, strictDir)
	opts2.Store = st
	opts2.HostKeyMode = HostKeyStrict
	opts2.KnownHostsPath = khPath
	m2 := NewManager(opts2)
	t.Cleanup(func() { _ = m2.Close() })
	_, err = m2.Connect(ctx, protocol.SSHConnectParams{TargetID: "ssh_locked", Passphrase: "s3cret-pass", AutoBootstrap: &no})
	if err == nil || !strings.Contains(err.Error(), "HOST IDENTIFICATION HAS CHANGED") {
		t.Fatalf("expected host key mismatch, got %v", err)
	}
}

// ============================================================================
// Remote PTY
// ============================================================================

func TestOpenSSHPTY(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("remote side requires POSIX sh")
	}
	dir := t.TempDir()
	keyPath, pub := writeClientKey(t, dir, "id_pty", "")
	srv := newTestSSHServer(t, pub)
	st := newTestStore(t)
	addManualTarget(t, st, "ssh_pty", srv, keyPath, false)
	opts := baseOptions(t, dir)
	opts.Store = st
	m := NewManager(opts)
	t.Cleanup(func() { _ = m.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	p, err := m.OpenSSHPTY(ctx, "ssh_pty", 80, 24, "")
	if err != nil {
		t.Fatalf("OpenSSHPTY: %v", err)
	}
	if _, err := p.Write([]byte("echo pty-$((40+2))\n")); err != nil {
		t.Fatal(err)
	}
	found := make(chan bool, 1)
	go func() {
		r := bufio.NewReader(p)
		signaled := false
		for {
			line, err := r.ReadString('\n')
			if !signaled && strings.Contains(line, "pty-42") {
				signaled = true
				found <- true
			}
			if err != nil {
				if !signaled {
					found <- false
				}
				return
			}
		}
	}()
	select {
	case ok := <-found:
		if !ok {
			t.Fatal("pty output ended without expected line")
		}
	case <-time.After(15 * time.Second):
		t.Fatal("timed out waiting for pty output")
	}
	if err := p.Resize(132, 43); err != nil {
		t.Fatalf("resize: %v", err)
	}
	waitFor(t, 5*time.Second, "window-change", func() bool {
		wc := srv.WindowChanges()
		return len(wc) > 0 && wc[len(wc)-1] == "132x43"
	})
	if _, err := p.Write([]byte("exit 7\n")); err != nil {
		t.Fatal(err)
	}
	code, _ := p.Wait()
	if code != 7 {
		t.Fatalf("exit code = %d, want 7", code)
	}
	_ = p.Close()
}

// ============================================================================
// Port forwarding + /preview/ reverse proxy
// ============================================================================

func TestPortForwardAndPreview(t *testing.T) {
	dir := t.TempDir()
	keyPath, pub := writeClientKey(t, dir, "id_pf", "")
	srv := newTestSSHServer(t, pub)
	st := newTestStore(t)
	addManualTarget(t, st, "ssh_pf", srv, keyPath, false)

	dev := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/old" {
			http.Redirect(w, r, "/new", http.StatusFound)
			return
		}
		w.Header().Set("X-Frame-Options", "DENY")
		fmt.Fprintf(w, "path=%s query=%s host=%s auth=%q", r.URL.Path, r.URL.RawQuery, r.Host, r.Header.Get("Authorization"))
	}))
	defer dev.Close()
	devPort := dev.Listener.Addr().(*net.TCPAddr).Port

	const hubToken = "hub-token-123"
	opts := baseOptions(t, dir)
	opts.Store = st
	opts.Authorize = func(r *http.Request) bool { return r.URL.Query().Get("token") == hubToken }
	m := NewManager(opts)
	t.Cleanup(func() { _ = m.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// SSH-tunneled forward.
	sshFwd, err := m.ForwardPort(ctx, protocol.PortForwardParams{TargetID: "ssh_pf", WorktreeID: "wt_1", RemotePort: devPort, Label: "vite"})
	if err != nil {
		t.Fatalf("ssh forward: %v", err)
	}
	f := sshFwd.Forward
	if f.LocalPort == 0 || f.LocalPort == devPort || f.ProxyURL != "/preview/"+f.ID+"/" || f.Status != "active" || f.TargetID != "ssh_pf" {
		t.Fatalf("ssh forward = %+v", f)
	}
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/direct?a=b", f.LocalPort))
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if !strings.Contains(string(body), "path=/direct query=a=b") {
		t.Fatalf("tcp forward body = %s", body)
	}
	if hops := srv.DirectTCPIP(); len(hops) == 0 || hops[len(hops)-1] != fmt.Sprintf("127.0.0.1:%d", devPort) {
		t.Fatalf("expected SSH direct-tcpip to dev server, got %v", hops)
	}

	// Local forward (hub-host worktree dev server).
	localFwd, err := m.ForwardPort(ctx, protocol.PortForwardParams{WorktreeID: "wt_2", RemotePort: devPort})
	if err != nil {
		t.Fatalf("local forward: %v", err)
	}
	if localFwd.Forward.TargetID != LocalTargetID || localFwd.Forward.LocalPort != devPort {
		t.Fatalf("local forward = %+v", localFwd.Forward)
	}

	// Preview reverse proxy with token → cookie auth.
	hub := httptest.NewServer(m.PreviewHandler())
	defer hub.Close()
	jar, _ := cookiejar.New(nil)
	client := &http.Client{Jar: jar, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

	for _, fw := range []protocol.PortForward{f, localFwd.Forward} {
		resp, err = client.Get(hub.URL + fw.ProxyURL + "page")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("preview without auth = %d", resp.StatusCode)
		}
		resp, err = client.Get(hub.URL + fw.ProxyURL + "page?token=" + hubToken + "&v=1")
		if err != nil {
			t.Fatal(err)
		}
		body, _ = io.ReadAll(resp.Body)
		resp.Body.Close()
		wantHost := fmt.Sprintf("host=localhost:%d", devPort)
		if resp.StatusCode != 200 || !strings.Contains(string(body), "path=/page query=v=1") || !strings.Contains(string(body), wantHost) ||
			strings.Contains(string(body), hubToken) || resp.Header.Get("X-Frame-Options") != "" {
			t.Fatalf("preview = %d %s headers=%v", resp.StatusCode, body, resp.Header)
		}
		// Cookie now authorizes sub-resource requests without the token.
		resp, err = client.Get(hub.URL + fw.ProxyURL + "assets/app.js")
		if err != nil {
			t.Fatal(err)
		}
		body, _ = io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 || !strings.Contains(string(body), "path=/assets/app.js") || strings.Contains(string(body), previewCookiePrefix) {
			t.Fatalf("preview via cookie = %d %s", resp.StatusCode, body)
		}
		// Redirect Location rewritten under the preview prefix.
		resp, err = client.Get(hub.URL + fw.ProxyURL + "old")
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusFound || resp.Header.Get("Location") != "/preview/"+fw.ID+"/new" {
			t.Fatalf("redirect = %d %q", resp.StatusCode, resp.Header.Get("Location"))
		}
	}
	// Bare /preview/<id> redirects to the trailing-slash URL.
	resp, err = client.Get(hub.URL + "/preview/" + f.ID)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusTemporaryRedirect || resp.Header.Get("Location") != "/preview/"+f.ID+"/" {
		t.Fatalf("bare preview redirect = %d %q", resp.StatusCode, resp.Header.Get("Location"))
	}

	// List filters.
	if got := m.ListForwards("", ""); len(got) != 2 {
		t.Fatalf("ListForwards all = %d", len(got))
	}
	if got := m.ListForwards("wt_1", ""); len(got) != 1 || got[0].ID != f.ID {
		t.Fatalf("ListForwards wt_1 = %+v", got)
	}
	if got := m.ListForwards("", LocalTargetID); len(got) != 1 || got[0].ID != localFwd.Forward.ID {
		t.Fatalf("ListForwards local = %+v", got)
	}

	// Port discovery sees the dev server (Linux /proc or well-known probe fallback).
	if _, err := os.Stat("/proc/net/tcp"); err == nil {
		ports, err := m.DiscoverLocalPorts(ctx)
		if err != nil {
			t.Fatal(err)
		}
		seenDev, seenForward := false, false
		for _, p := range ports {
			seenDev = seenDev || p.Port == devPort
			seenForward = seenForward || p.Port == f.LocalPort
		}
		if !seenDev || seenForward {
			t.Fatalf("DiscoverLocalPorts = %+v (dev %d should be present, forward listener %d excluded)", ports, devPort, f.LocalPort)
		}
	}

	// Close.
	if !m.CloseForward(f.ID) || m.CloseForward(f.ID) {
		t.Fatal("CloseForward semantics")
	}
	if c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", f.LocalPort), time.Second); err == nil {
		_ = c.Close()
		t.Fatal("closed forward still accepting connections")
	}
	resp, err = client.Get(hub.URL + f.ProxyURL + "page?token=" + hubToken)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("preview after close = %d", resp.StatusCode)
	}
	if _, err := m.ForwardPort(ctx, protocol.PortForwardParams{RemotePort: 0}); err == nil {
		t.Fatal("expected invalid remotePort error")
	}
}

// ============================================================================
// Keepalive drop detection + automatic reconnect
// ============================================================================

func TestReconnectRecovery(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("remote side requires POSIX sh")
	}
	dir := t.TempDir()
	keyPath, pub := writeClientKey(t, dir, "id_rc", "")
	srv := newTestSSHServer(t, pub)
	st := newTestStore(t)
	addManualTarget(t, st, "ssh_rc", srv, keyPath, true)

	dev := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "dev-ok")
	}))
	defer dev.Close()

	opts := baseOptions(t, dir)
	opts.Store = st
	opts.KeepaliveInterval = 100 * time.Millisecond
	opts.KeepaliveTimeout = 500 * time.Millisecond
	opts.ReconnectBackoff = 50 * time.Millisecond
	m := NewManager(opts)
	t.Cleanup(func() { _ = m.Close() })
	ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
	defer cancel()
	no := false

	if _, err := m.Connect(ctx, protocol.SSHConnectParams{TargetID: "ssh_rc", AutoBootstrap: &no}); err != nil {
		t.Fatal(err)
	}
	fw, err := m.ForwardPort(ctx, protocol.PortForwardParams{TargetID: "ssh_rc", RemotePort: dev.Listener.Addr().(*net.TCPAddr).Port})
	if err != nil {
		t.Fatal(err)
	}
	if g := m.Generation("ssh_rc"); g != 1 {
		t.Fatalf("generation = %d", g)
	}
	waitFor(t, 5*time.Second, "keepalive RTT", func() bool {
		tg, _ := m.Target(ctx, "ssh_rc")
		return tg.RTTMs > 0
	})

	srv.KillConnections()

	waitFor(t, 20*time.Second, "automatic reconnect", func() bool {
		tg, _ := m.Target(ctx, "ssh_rc")
		return m.Generation("ssh_rc") >= 2 && tg.Status == "online"
	})
	if srv.Handshakes() < 2 {
		t.Fatalf("expected a fresh handshake, got %d", srv.Handshakes())
	}
	out, err := m.Exec(ctx, "ssh_rc", "echo recovered", nil)
	if err != nil || strings.TrimSpace(out.Stdout) != "recovered" {
		t.Fatalf("exec after reconnect = %+v err=%v", out, err)
	}
	// Existing forwards transparently use the new connection.
	resp, err := http.Get(fmt.Sprintf("http://127.0.0.1:%d/", fw.Forward.LocalPort))
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if string(body) != "dev-ok" {
		t.Fatalf("forward after reconnect = %q", body)
	}
	tg, _ := m.Target(ctx, "ssh_rc")
	if tg.LastError != "" {
		t.Fatalf("lastError should clear after reconnect: %q", tg.LastError)
	}
}

// ============================================================================
// 3-tier binary resolution
// ============================================================================

func TestResolveBinaryTiers(t *testing.T) {
	dir := t.TempDir()
	local := filepath.Join(dir, "proverd-local")
	if err := os.WriteFile(local, []byte("local-binary"), 0o755); err != nil {
		t.Fatal(err)
	}
	payload := []byte("downloaded-proverd-binary")
	sum := sha256.Sum256(payload)
	var badChecksum bool
	rel := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/releases/proverd-netbsd-riscv64":
			_, _ = w.Write(payload)
		case "/releases/proverd-netbsd-riscv64.sha256":
			if badChecksum {
				fmt.Fprintf(w, "%s  proverd-netbsd-riscv64\n", strings.Repeat("0", 64))
				return
			}
			fmt.Fprintf(w, "%s  proverd-netbsd-riscv64\n", hex.EncodeToString(sum[:]))
		default:
			http.NotFound(w, r)
		}
	}))
	defer rel.Close()

	opts := baseOptions(t, dir)
	opts.LocalBinaryPath = local
	opts.ReleaseBaseURL = rel.URL + "/releases/"
	m := NewManager(opts)
	t.Cleanup(func() { _ = m.Close() })
	ctx := context.Background()
	var logs []string
	logf := func(f string, a ...any) { logs = append(logs, fmt.Sprintf(f, a...)) }

	// Tier 1.
	got, err := m.resolveBinary(ctx, runtime.GOOS, runtime.GOARCH, logf)
	if err != nil || got != local {
		t.Fatalf("tier1 = %s %v", got, err)
	}
	// Tier 2.
	cache := m.ReleaseCachePath("freebsd", "arm64")
	if err := os.MkdirAll(filepath.Dir(cache), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(cache, []byte("cached"), 0o755); err != nil {
		t.Fatal(err)
	}
	got, err = m.resolveBinary(ctx, "freebsd", "arm64", logf)
	if err != nil || got != cache {
		t.Fatalf("tier2 = %s %v", got, err)
	}
	// Tier 3 with checksum verification failure, then success.
	badChecksum = true
	if _, err := m.resolveBinary(ctx, "netbsd", "riscv64", logf); err == nil || !strings.Contains(err.Error(), "sha256 mismatch") {
		t.Fatalf("expected checksum mismatch, got %v", err)
	}
	badChecksum = false
	got, err = m.resolveBinary(ctx, "netbsd", "riscv64", logf)
	if err != nil || got != m.ReleaseCachePath("netbsd", "riscv64") {
		t.Fatalf("tier3 = %s %v", got, err)
	}
	data, _ := os.ReadFile(got)
	if string(data) != string(payload) {
		t.Fatalf("downloaded content = %q", data)
	}
	if info, _ := os.Stat(got); info.Mode()&0o111 == 0 {
		t.Fatal("downloaded binary not executable")
	}
	joined := strings.Join(logs, "\n")
	for _, want := range []string{"tier 1", "tier 2", "tier 3"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("logs missing %q:\n%s", want, joined)
		}
	}
	// No release URL and no cache → descriptive error.
	m2 := NewManager(Options{DataDir: filepath.Join(dir, "empty"), LocalBinaryPath: local, SSHConfigPath: "-"})
	t.Cleanup(func() { _ = m2.Close() })
	m2.opts.ReleaseBaseURL = ""
	if _, err := m2.resolveBinary(ctx, "openbsd", "386", logf); err == nil || !strings.Contains(err.Error(), ReleaseURLEnv) {
		t.Fatalf("expected missing-release error, got %v", err)
	}
}
