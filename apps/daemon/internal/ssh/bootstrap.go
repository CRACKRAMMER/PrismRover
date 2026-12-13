package ssh

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	gossh "golang.org/x/crypto/ssh"
)

// remoteProverDir is the remote state directory used by Auto-Bootstrap (POSIX sh syntax).
const remoteProverDir = `"$HOME/.prover"`

// remoteStatusInfo is the parsed outcome of the remote status probe.
type remoteStatusInfo struct {
	Version string
	Running bool
	PID     string
	Port    int
	Token   string
}

// parseUname maps `uname -sm` output to Go GOOS/GOARCH names.
func parseUname(out string) (goos, goarch string, err error) {
	fields := strings.Fields(strings.TrimSpace(out))
	if len(fields) < 2 {
		return "", "", fmt.Errorf("unexpected uname output %q", strings.TrimSpace(out))
	}
	kernel := strings.ToLower(fields[0])
	machine := strings.ToLower(fields[len(fields)-1])
	switch {
	case kernel == "linux":
		goos = "linux"
	case kernel == "darwin":
		goos = "darwin"
	case kernel == "freebsd":
		goos = "freebsd"
	case kernel == "openbsd":
		goos = "openbsd"
	case kernel == "netbsd":
		goos = "netbsd"
	case strings.HasPrefix(kernel, "mingw"), strings.HasPrefix(kernel, "msys"), strings.HasPrefix(kernel, "cygwin"):
		goos = "windows"
	default:
		return "", "", fmt.Errorf("unsupported remote OS %q", fields[0])
	}
	switch machine {
	case "x86_64", "amd64":
		goarch = "amd64"
	case "aarch64", "arm64", "armv8l", "armv8":
		goarch = "arm64"
	case "armv7l", "armv7", "armv6l", "arm":
		goarch = "arm"
	case "i386", "i486", "i586", "i686", "x86":
		goarch = "386"
	case "riscv64":
		goarch = "riscv64"
	case "ppc64le":
		goarch = "ppc64le"
	case "s390x":
		goarch = "s390x"
	default:
		return "", "", fmt.Errorf("unsupported remote architecture %q", fields[len(fields)-1])
	}
	return goos, goarch, nil
}

// parseVersionOutput extracts the version from `proverd --version`
// ("proverd 0.1.0 (commit ..., protocol ..., go..., linux/amd64)").
func parseVersionOutput(out string) string {
	line := strings.TrimSpace(out)
	if i := strings.IndexByte(line, '\n'); i >= 0 {
		line = strings.TrimSpace(line[:i])
	}
	fields := strings.Fields(line)
	switch {
	case len(fields) >= 2 && strings.EqualFold(fields[0], "proverd"):
		return fields[1]
	case len(fields) >= 3 && strings.EqualFold(fields[1], "version"):
		return fields[2]
	case len(fields) == 1:
		return fields[0]
	}
	return ""
}

func parseKV(out string) map[string]string {
	kv := map[string]string{}
	sc := bufio.NewScanner(strings.NewReader(out))
	for sc.Scan() {
		k, v, ok := strings.Cut(strings.TrimSpace(sc.Text()), "=")
		if ok {
			kv[k] = strings.TrimSpace(v)
		}
	}
	return kv
}

const aliveHelper = `is_alive() {
  [ -n "$1" ] && kill -0 "$1" 2>/dev/null || return 1
  if [ -r "/proc/$1/stat" ]; then
    case "$(cat "/proc/$1/stat" 2>/dev/null)" in *") Z "*) return 1 ;; esac
  fi
  return 0
}
`

func statusScript(binSh string) string {
	return fmt.Sprintf(`%sD=%s; B=%s
if [ -x "$B" ]; then echo "version=$("$B" --version 2>/dev/null | head -n 1)"; else echo "version="; fi
if [ -f "$D/proverd.pid" ] && is_alive "$(cat "$D/proverd.pid")"; then echo "running=1"; echo "pid=$(cat "$D/proverd.pid")"; else echo "running=0"; fi
echo "port=$(cat "$D/port" 2>/dev/null)"
echo "token=$(cat "$D/token" 2>/dev/null)"
`, aliveHelper, remoteProverDir, binSh)
}

const stopScript = aliveHelper + `D="$HOME/.prover"
if [ -f "$D/proverd.pid" ]; then
  P=$(cat "$D/proverd.pid")
  if is_alive "$P"; then
    kill "$P" 2>/dev/null || true
    i=0
    while is_alive "$P" && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done
    if is_alive "$P"; then kill -9 "$P" 2>/dev/null || true; echo "force-killed proverd pid $P"; else echo "stopped proverd pid $P"; fi
  else
    echo "proverd not running (stale pid $P)"
  fi
  rm -f "$D/proverd.pid"
else
  echo "proverd not running"
fi
`

func (m *Manager) remoteStatus(ctx context.Context, client *gossh.Client, binPath string) (remoteStatusInfo, error) {
	r, err := runRemote(ctx, client, statusScript(remoteShellPath(binPath)), nil)
	if err != nil {
		return remoteStatusInfo{}, err
	}
	kv := parseKV(r.Stdout)
	info := remoteStatusInfo{
		Version: parseVersionOutput(kv["version"]),
		Running: kv["running"] == "1",
		PID:     kv["pid"],
		Token:   kv["token"],
	}
	info.Port, _ = strconv.Atoi(kv["port"])
	return info, nil
}

// healthCheck GETs /healthz on the remote proverd through the SSH tunnel and returns its version.
func (m *Manager) healthCheck(ctx context.Context, targetID string, port int, token string) (string, error) {
	reqCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, "http://"+tunnelHost(targetID, port)+"/healthz", nil)
	if err != nil {
		return "", err
	}
	req.Host = fmt.Sprintf("127.0.0.1:%d", port)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := (&http.Client{Transport: m.tunnelTransport}).Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("remote /healthz returned HTTP %d", resp.StatusCode)
	}
	var body struct {
		OK   bool `json:"ok"`
		Node struct {
			Version string `json:"version"`
		} `json:"node"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&body); err != nil {
		return "", fmt.Errorf("decode remote /healthz: %w", err)
	}
	if !body.OK {
		return "", errors.New("remote /healthz reported not ok")
	}
	return body.Node.Version, nil
}

// probeRemoteDaemon discovers an already-running remote proverd (port/token files) and verifies health.
func (m *Manager) probeRemoteDaemon(ctx context.Context, targetID string) error {
	target, _, err := m.resolveTarget(ctx, targetID)
	if err != nil {
		return err
	}
	client, err := m.clientFor(ctx, target.ID)
	if err != nil {
		return err
	}
	info, err := m.remoteStatus(ctx, client, target.RemoteBinPath)
	if err != nil {
		return err
	}
	if !info.Running || info.Port <= 0 {
		return errors.New("remote proverd is not running (run ssh.bootstrap)")
	}
	version, err := m.healthCheck(ctx, target.ID, info.Port, info.Token)
	if err != nil {
		return fmt.Errorf("remote proverd health check: %w", err)
	}
	if version == "" {
		version = info.Version
	}
	m.updateState(target.ID, func(st *targetState) {
		st.remotePort = info.Port
		st.remoteToken = info.Token
		st.remoteVersion = version
	})
	return nil
}

// Bootstrap installs (if needed) and launches proverd on the remote host:
// probe `uname -sm` → check `<bin> --version` → 3-tier binary resolution → stdin upload →
// nohup launch on 127.0.0.1:<port> with a dedicated token → /healthz wait through the tunnel.
func (m *Manager) Bootstrap(ctx context.Context, p protocol.SSHBootstrapParams) (protocol.SSHBootstrapResult, error) {
	target, _, err := m.resolveTarget(ctx, p.TargetID)
	if err != nil {
		return protocol.SSHBootstrapResult{}, err
	}
	targetID := target.ID
	binPath := target.RemoteBinPath
	binSh := remoteShellPath(binPath)
	res := protocol.SSHBootstrapResult{TargetID: targetID, RemoteBinPath: binPath, Logs: []string{}}
	logf := func(format string, args ...any) {
		line := fmt.Sprintf(format, args...)
		res.Logs = append(res.Logs, line)
		m.logf("ssh bootstrap %s: %s", targetID, line)
	}
	fail := func(err error) (protocol.SSHBootstrapResult, error) {
		logf("FAILED: %v", err)
		m.updateState(targetID, func(st *targetState) { st.lastErr = "bootstrap: " + err.Error() })
		return res, protocol.NewRPCError(protocol.ErrCodeBootstrapFailed, err.Error(), map[string]any{"logs": res.Logs})
	}

	client, err := m.clientFor(ctx, targetID)
	if err != nil {
		return res, protocol.NewRPCError(protocol.ErrCodeSSHError, err.Error())
	}

	// 1. Probe remote platform.
	r, err := runRemote(ctx, client, "uname -sm", nil)
	if err != nil {
		return fail(fmt.Errorf("probe remote platform: %w", err))
	}
	if r.ExitCode != 0 {
		return fail(fmt.Errorf("uname -sm exited %d: %s", r.ExitCode, strings.TrimSpace(r.Stderr)))
	}
	goos, goarch, err := parseUname(r.Stdout)
	if err != nil {
		return fail(err)
	}
	res.RemoteOS, res.RemoteArch = goos, goarch
	logf("remote platform %s/%s (uname: %s)", goos, goarch, strings.TrimSpace(r.Stdout))
	m.updateState(targetID, func(st *targetState) {
		st.remoteOS = goos
		st.remoteArch = goarch
	})

	// 2. Inspect existing installation.
	status, err := m.remoteStatus(ctx, client, binPath)
	if err != nil {
		return fail(fmt.Errorf("inspect remote installation: %w", err))
	}
	if status.Version != "" {
		logf("found remote proverd %s at %s", status.Version, binPath)
	} else {
		logf("no proverd installed at %s", binPath)
	}

	needUpload := p.ForceUpgrade || status.Version == "" ||
		(m.opts.LocalVersion != "" && status.Version != m.opts.LocalVersion)
	uploaded := false
	if needUpload {
		local, err := m.resolveBinary(ctx, goos, goarch, logf)
		if err != nil {
			return fail(err)
		}
		if status.Running {
			out, _ := runRemote(ctx, client, stopScript, nil)
			logf("%s", strings.TrimSpace(out.Stdout))
			status.Running = false
		}
		if err := uploadBinary(ctx, client, local, binSh, logf); err != nil {
			return fail(err)
		}
		uploaded = true
		vr, err := runRemote(ctx, client, binSh+" --version", nil)
		if err != nil || vr.ExitCode != 0 {
			return fail(fmt.Errorf("uploaded binary failed to run --version: %v %s", err, strings.TrimSpace(vr.Stderr)))
		}
		status.Version = parseVersionOutput(vr.Stdout)
		logf("installed proverd %s", status.Version)
	} else {
		logf("remote proverd %s is up to date", status.Version)
	}
	res.Version = status.Version

	// 3. Reuse a healthy running daemon when nothing changed.
	if !uploaded && status.Running && status.Port > 0 {
		if v, err := m.healthCheck(ctx, targetID, status.Port, status.Token); err == nil {
			if v != "" {
				res.Version = v
			}
			logf("remote proverd already running (pid %s) on 127.0.0.1:%d", status.PID, status.Port)
			res.Started = true
			m.recordRemote(targetID, status.Port, status.Token, res.Version)
			return res, nil
		}
		logf("running remote proverd failed health check; restarting")
	}

	// 4. Launch on loopback with a dedicated token.
	port := m.opts.RemotePort
	launch := fmt.Sprintf(`set -e
%sD=%s
B=%s
mkdir -p "$D/data" "$D/config"
chmod 700 "$D" 2>/dev/null || true
umask 077
[ -s "$D/node_id" ] || printf 'node_ssh_%%s' %s > "$D/node_id"
[ -s "$D/token" ] || printf '%%s' %s > "$D/token"
printf '%%s' %d > "$D/port"
H=$(hostname 2>/dev/null || uname -n 2>/dev/null || echo remote)
cat > "$D/config/config.yaml" <<PROVER_EOF
nodeId: "$(cat "$D/node_id")"
nodeName: "$H"
listenAddr: "127.0.0.1:%d"
dataDir: "$D/data"
authToken: "$(cat "$D/token")"
ptyBufferBytes: 2097152
PROVER_EOF
if [ -f "$D/proverd.pid" ] && is_alive "$(cat "$D/proverd.pid")"; then kill "$(cat "$D/proverd.pid")" 2>/dev/null || true; sleep 1; fi
nohup "$B" --config-dir "$D/config" --data-dir "$D/data" --listen 127.0.0.1:%d >"$D/proverd.log" 2>&1 </dev/null &
echo $! > "$D/proverd.pid"
echo "pid=$(cat "$D/proverd.pid")"
echo "token=$(cat "$D/token")"
`, aliveHelper, remoteProverDir, binSh, shQuote(randomHex(6)), shQuote(randomHex(24)), port, port, port)
	lr, err := runRemote(ctx, client, launch, nil)
	if err != nil {
		return fail(fmt.Errorf("launch remote proverd: %w", err))
	}
	if lr.ExitCode != 0 {
		return fail(fmt.Errorf("launch remote proverd exited %d: %s", lr.ExitCode, strings.TrimSpace(lr.Stderr)))
	}
	kv := parseKV(lr.Stdout)
	token := kv["token"]
	logf("launched remote proverd pid %s on 127.0.0.1:%d", kv["pid"], port)

	// 5. Wait for health through the tunnel.
	deadline := time.Now().Add(m.opts.HealthTimeout)
	var lastErr error
	for {
		v, err := m.healthCheck(ctx, targetID, port, token)
		if err == nil {
			if v != "" {
				res.Version = v
			}
			break
		}
		lastErr = err
		if time.Now().After(deadline) {
			tail, _ := runRemote(ctx, client, `tail -n 30 "$HOME/.prover/proverd.log" 2>/dev/null`, nil)
			for _, line := range strings.Split(strings.TrimSpace(tail.Stdout), "\n") {
				if line != "" {
					logf("remote log: %s", line)
				}
			}
			return fail(fmt.Errorf("remote proverd did not become healthy within %s: %v", m.opts.HealthTimeout, lastErr))
		}
		select {
		case <-ctx.Done():
			return fail(ctx.Err())
		case <-time.After(250 * time.Millisecond):
		}
	}
	logf("remote proverd %s healthy via SSH tunnel", res.Version)
	res.Started = true
	m.recordRemote(targetID, port, token, res.Version)
	return res, nil
}

func (m *Manager) recordRemote(targetID string, port int, token, version string) {
	m.tunnelTransport.CloseIdleConnections()
	m.updateState(targetID, func(st *targetState) {
		st.remotePort = port
		st.remoteToken = token
		st.remoteVersion = version
		st.lastErr = ""
	})
}

// uploadBinary streams the local binary over SSH stdin and atomically installs it.
func uploadBinary(ctx context.Context, client *gossh.Client, localPath, binSh string, logf func(string, ...any)) error {
	f, err := os.Open(localPath)
	if err != nil {
		return fmt.Errorf("open local binary: %w", err)
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return err
	}
	start := time.Now()
	cmd := fmt.Sprintf(`set -e; B=%s; mkdir -p "$(dirname "$B")"; cat > "$B.tmp"; chmod +x "$B.tmp"; mv -f "$B.tmp" "$B"; wc -c < "$B"`, binSh)
	r, err := runRemote(ctx, client, cmd, f)
	if err != nil {
		return fmt.Errorf("upload binary: %w", err)
	}
	if r.ExitCode != 0 {
		return fmt.Errorf("upload binary exited %d: %s", r.ExitCode, strings.TrimSpace(r.Stderr))
	}
	got, _ := strconv.ParseInt(strings.TrimSpace(r.Stdout), 10, 64)
	if got != info.Size() {
		return fmt.Errorf("upload size mismatch: remote has %d bytes, local %d", got, info.Size())
	}
	logf("uploaded %s (%.1f MiB) in %s", filepath.Base(localPath), float64(info.Size())/(1<<20), time.Since(start).Round(time.Millisecond))
	return nil
}

// releaseAssetName returns the release asset file name for a platform.
func releaseAssetName(goos, goarch string) string {
	name := fmt.Sprintf("proverd-%s-%s", goos, goarch)
	if goos == "windows" {
		name += ".exe"
	}
	return name
}

// ReleaseCachePath returns the tier-2 local release cache path for a platform.
func (m *Manager) ReleaseCachePath(goos, goarch string) string {
	return filepath.Join(m.opts.DataDir, "releases", releaseAssetName(goos, goarch))
}

// resolveBinary implements 3-tier proverd binary resolution for a remote platform.
func (m *Manager) resolveBinary(ctx context.Context, goos, goarch string, logf func(string, ...any)) (string, error) {
	// Tier 1: reuse this proverd binary when the platform matches.
	if goos == runtime.GOOS && goarch == runtime.GOARCH && m.opts.LocalBinaryPath != "" {
		if st, err := os.Stat(m.opts.LocalBinaryPath); err == nil && st.Mode().IsRegular() {
			logf("binary tier 1: reusing local proverd %s (%s/%s)", m.opts.LocalBinaryPath, goos, goarch)
			return m.opts.LocalBinaryPath, nil
		}
	}
	// Tier 2: local release cache.
	cache := m.ReleaseCachePath(goos, goarch)
	if st, err := os.Stat(cache); err == nil && st.Mode().IsRegular() && st.Size() > 0 {
		logf("binary tier 2: using cached release %s", cache)
		return cache, nil
	}
	// Tier 3: download from the release base URL.
	base := strings.TrimRight(m.opts.ReleaseBaseURL, "/")
	if base == "" {
		return "", fmt.Errorf("no proverd binary for %s/%s: local is %s/%s, cache %s missing, and %s is not set",
			goos, goarch, runtime.GOOS, runtime.GOARCH, cache, ReleaseURLEnv)
	}
	url := base + "/" + releaseAssetName(goos, goarch)
	logf("binary tier 3: downloading %s", url)
	if err := m.download(ctx, url, cache); err != nil {
		return "", err
	}
	logf("cached release at %s", cache)
	return cache, nil
}

func (m *Manager) download(ctx context.Context, url, dest string) error {
	if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
		return fmt.Errorf("create release cache dir: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := m.opts.HTTPClient.Do(req)
	if err != nil {
		return fmt.Errorf("download %s: %w", url, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("download %s: HTTP %d", url, resp.StatusCode)
	}
	tmp, err := os.CreateTemp(filepath.Dir(dest), ".proverd-download-*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(tmp, h), resp.Body)
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return fmt.Errorf("download %s: %w", url, err)
	}
	if n == 0 {
		return fmt.Errorf("download %s: empty body", url)
	}
	sum := hex.EncodeToString(h.Sum(nil))
	if want, err := m.fetchChecksum(ctx, url+".sha256"); err != nil {
		return err
	} else if want != "" && !strings.EqualFold(want, sum) {
		return fmt.Errorf("download %s: sha256 mismatch (got %s, want %s)", url, sum, want)
	}
	if err := os.Chmod(tmpPath, 0o755); err != nil {
		return err
	}
	return os.Rename(tmpPath, dest)
}

// fetchChecksum returns the published sha256 (empty when no checksum asset exists).
func (m *Manager) fetchChecksum(ctx context.Context, url string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	resp, err := m.opts.HTTPClient.Do(req)
	if err != nil {
		return "", nil
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return "", nil
	}
	if resp.StatusCode != http.StatusOK {
		return "", nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return "", fmt.Errorf("read checksum %s: %w", url, err)
	}
	fields := strings.Fields(string(raw))
	if len(fields) == 0 {
		return "", nil
	}
	if len(fields[0]) != 64 {
		return "", fmt.Errorf("checksum %s: malformed sha256 %q", url, fields[0])
	}
	return fields[0], nil
}

// ManageRemote runs status | upgrade | stop | clean against the remote ~/.prover installation.
func (m *Manager) ManageRemote(ctx context.Context, p protocol.SSHManageRemoteParams) (protocol.SSHManageRemoteResult, error) {
	res := protocol.SSHManageRemoteResult{TargetID: p.TargetID, Action: p.Action}
	switch p.Action {
	case "status", "upgrade", "stop", "clean":
	default:
		return res, protocol.NewRPCError(protocol.ErrCodeInvalidParams, fmt.Sprintf("unknown action %q (want status|upgrade|stop|clean)", p.Action))
	}
	target, _, err := m.resolveTarget(ctx, p.TargetID)
	if err != nil {
		return res, err
	}
	res.TargetID = target.ID
	client, err := m.clientFor(ctx, target.ID)
	if err != nil {
		return res, protocol.NewRPCError(protocol.ErrCodeSSHError, err.Error())
	}
	running := false
	switch p.Action {
	case "status":
		info, err := m.remoteStatus(ctx, client, target.RemoteBinPath)
		if err != nil {
			return res, protocol.NewRPCError(protocol.ErrCodeSSHError, err.Error())
		}
		var lines []string
		if info.Version != "" {
			lines = append(lines, fmt.Sprintf("binary: %s (proverd %s)", target.RemoteBinPath, info.Version))
		} else {
			lines = append(lines, fmt.Sprintf("binary: %s (not installed)", target.RemoteBinPath))
		}
		if info.Running {
			lines = append(lines, fmt.Sprintf("running: yes (pid %s)", info.PID))
			if info.Port > 0 {
				lines = append(lines, fmt.Sprintf("listen: 127.0.0.1:%d", info.Port))
				if v, herr := m.healthCheck(ctx, target.ID, info.Port, info.Token); herr == nil {
					lines = append(lines, "health: ok (version "+v+")")
					m.recordRemote(target.ID, info.Port, info.Token, v)
				} else {
					lines = append(lines, "health: "+herr.Error())
				}
			}
		} else {
			lines = append(lines, "running: no")
		}
		running = info.Running
		res.Version = info.Version
		res.OK = true
		res.Output = strings.Join(lines, "\n")
	case "upgrade":
		br, err := m.Bootstrap(ctx, protocol.SSHBootstrapParams{TargetID: target.ID, ForceUpgrade: true})
		res.Output = strings.Join(br.Logs, "\n")
		if err != nil {
			res.OK = false
			return res, err
		}
		res.OK = true
		res.Version = br.Version
		running = br.Started
	case "stop":
		r, err := runRemote(ctx, client, stopScript, nil)
		if err != nil {
			return res, protocol.NewRPCError(protocol.ErrCodeSSHError, err.Error())
		}
		res.Output = strings.TrimSpace(r.Stdout + r.Stderr)
		res.OK = r.ExitCode == 0
		m.forgetRemote(target.ID, false)
	case "clean":
		r, err := runRemote(ctx, client, stopScript, nil)
		if err != nil {
			return res, protocol.NewRPCError(protocol.ErrCodeSSHError, err.Error())
		}
		out := strings.TrimSpace(r.Stdout)
		cleanCmd := `rm -rf "$HOME/.prover" && echo "removed ~/.prover"`
		if !strings.HasPrefix(target.RemoteBinPath, "~/.prover/") {
			cleanCmd = fmt.Sprintf(`rm -f %s && %s`, remoteShellPath(target.RemoteBinPath), cleanCmd)
		}
		cr, err := runRemote(ctx, client, cleanCmd, nil)
		if err != nil {
			return res, protocol.NewRPCError(protocol.ErrCodeSSHError, err.Error())
		}
		res.Output = strings.TrimSpace(out + "\n" + cr.Stdout + cr.Stderr)
		res.OK = cr.ExitCode == 0
		m.forgetRemote(target.ID, true)
	}
	res.Running = &running
	return res, nil
}

func (m *Manager) forgetRemote(targetID string, clearVersion bool) {
	m.tunnelTransport.CloseIdleConnections()
	m.updateState(targetID, func(st *targetState) {
		st.remotePort = 0
		st.remoteToken = ""
		if clearVersion {
			st.remoteVersion = ""
		}
	})
}
