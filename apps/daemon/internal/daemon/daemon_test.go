package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/config"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"github.com/prism-rover/prover/apps/daemon/internal/transport"
)

func TestDaemonLifecycleAndLiveWS(t *testing.T) {
	cfgDir := t.TempDir()
	dataDir := t.TempDir()

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	app, err := Start(ctx, Options{
		ConfigDir:  cfgDir,
		DataDir:    dataDir,
		ListenAddr: "127.0.0.1:0",
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutCancel()
		_ = app.Shutdown(shutCtx)
	}()

	info := app.Info()
	if info.NodeID == "" || info.NodeName == "" {
		t.Fatalf("expected populated NodeID and NodeName, got %+v", info)
	}
	if info.PID != os.Getpid() {
		t.Fatalf("expected PID=%d, got %d", os.Getpid(), info.PID)
	}
	if strings.HasSuffix(info.ListenAddr, ":0") || info.ListenAddr == "" {
		t.Fatalf("expected real bound port in ListenAddr, got %q", info.ListenAddr)
	}
	if !strings.HasPrefix(info.LocalHTTPURL, "http://127.0.0.1:") {
		t.Fatalf("unexpected LocalHTTPURL: %q", info.LocalHTTPURL)
	}
	if !strings.HasPrefix(info.LocalWSURL, "ws://127.0.0.1:") || !strings.HasSuffix(info.LocalWSURL, "/ws") {
		t.Fatalf("unexpected LocalWSURL: %q", info.LocalWSURL)
	}
	if info.AuthToken == "" || info.AuthDisabled {
		t.Fatalf("expected auth enabled with non-empty token, got %+v", info)
	}
	if info.StartedAt == "" {
		t.Fatalf("expected StartedAt timestamp")
	}

	// Verify daemon.json file permissions and ReadRuntimeInfo round-trip.
	runtimePath := filepath.Join(dataDir, config.RuntimeInfoFile)
	stat, err := os.Stat(runtimePath)
	if err != nil {
		t.Fatalf("stat daemon.json: %v", err)
	}
	if runtime.GOOS != "windows" && stat.Mode().Perm() != 0o600 {
		t.Fatalf("expected daemon.json mode 0600, got %o", stat.Mode().Perm())
	}

	diskInfo, err := ReadRuntimeInfo(dataDir)
	if err != nil {
		t.Fatalf("ReadRuntimeInfo failed: %v", err)
	}
	if !reflect.DeepEqual(*diskInfo, info) {
		t.Fatalf("ReadRuntimeInfo mismatch:\ngot:  %+v\nwant: %+v", *diskInfo, info)
	}

	// Verify PairingURL points to local URL with ?token=...
	pairURL := app.PairingURL()
	parsedPair, err := url.Parse(pairURL)
	if err != nil {
		t.Fatalf("parse PairingURL %q: %v", pairURL, err)
	}
	if parsedPair.Scheme+"://"+parsedPair.Host != info.LocalHTTPURL {
		t.Fatalf("unexpected PairingURL base %q, want %q", pairURL, info.LocalHTTPURL)
	}
	if got := parsedPair.Query().Get("token"); got != info.AuthToken {
		t.Fatalf("PairingURL token=%q, want %q", got, info.AuthToken)
	}

	// Verify /healthz responds 200 OK.
	healthResp, err := http.Get(info.LocalHTTPURL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	_ = healthResp.Body.Close()
	if healthResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 from /healthz, got %d", healthResp.StatusCode)
	}

	// Verify unauthorized WS dial is rejected.
	if _, err := transport.Dial(ctx, info.LocalWSURL, transport.DialOptions{Token: "invalid"}); err == nil {
		t.Fatalf("expected unauthorized WS dial to fail")
	}

	// Verify authorized WS dial and live node.info RPC.
	cli, err := transport.Dial(ctx, info.LocalWSURL, transport.DialOptions{Token: info.AuthToken})
	if err != nil {
		t.Fatalf("authorized WS dial failed: %v", err)
	}

	var nodeInfo protocol.NodeInfo
	if err := cli.Call(ctx, protocol.MethodNodeInfo, nil, &nodeInfo); err != nil {
		t.Fatalf("node.info RPC failed: %v", err)
	}
	if nodeInfo.ID != info.NodeID || nodeInfo.ListenAddr != info.ListenAddr {
		t.Fatalf("unexpected node.info result: %+v (runtime=%+v)", nodeInfo, info)
	}

	// Exercise PTY lifecycle through daemon callbacks (SQLite persistence + pty.exit durable event).
	shell := "/bin/sh"
	if runtime.GOOS == "windows" {
		shell = "cmd.exe"
	}
	var created protocol.PTYCreateResult
	if err := cli.Call(ctx, protocol.MethodPTYCreate, protocol.PTYCreateParams{
		Title: "daemon-smoke",
		Shell: shell,
		Cols:  80,
		Rows:  24,
	}, &created); err != nil {
		t.Fatalf("pty.create RPC failed: %v", err)
	}
	if err := cli.Call(ctx, protocol.MethodPTYKill, protocol.PTYKillParams{
		SessionID: created.Session.ID,
		Signal:    "SIGKILL",
	}, nil); err != nil {
		t.Fatalf("pty.kill RPC failed: %v", err)
	}

	exitDeadline := time.After(5 * time.Second)
	gotExit := false
	for !gotExit {
		select {
		case notif, ok := <-cli.Notifications():
			if !ok {
				t.Fatalf("notifications channel closed before pty.exit")
			}
			if notif.Method == protocol.EventPTYExit {
				raw, _ := notif.Params.(json.RawMessage)
				var ev protocol.PTYExitNotification
				if json.Unmarshal(raw, &ev) == nil && ev.SessionID == created.Session.ID {
					if notif.EventID <= 0 {
						t.Fatalf("expected durable pty.exit eventId > 0, got %d", notif.EventID)
					}
					gotExit = true
				}
			}
		case <-exitDeadline:
			t.Fatalf("timed out waiting for durable pty.exit notification")
		}
	}

	_ = cli.Close()

	// Clean Shutdown must remove daemon.json and unblock Wait with nil.
	shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer shutCancel()
	if err := app.Shutdown(shutCtx); err != nil {
		t.Fatalf("Shutdown failed: %v", err)
	}
	if err := app.Wait(); err != nil {
		t.Fatalf("Wait returned unexpected error: %v", err)
	}
	if _, err := ReadRuntimeInfo(dataDir); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected daemon.json to be removed on shutdown, got err=%v", err)
	}

	// Repeated Shutdown must be idempotent.
	if err := app.Shutdown(shutCtx); err != nil {
		t.Fatalf("second Shutdown failed: %v", err)
	}
}

func TestPairingURLPreferenceAndAuthDisabled(t *testing.T) {
	a := &App{
		info: RuntimeInfo{
			LocalHTTPURL: "http://127.0.0.1:7420",
			TsnetURL:     "https://workstation.tail123.ts.net",
			AuthToken:    "tok123",
		},
	}
	if got := a.PairingURL(); got != "https://workstation.tail123.ts.net?token=tok123" {
		t.Fatalf("expected tsnet pairing URL, got %q", got)
	}

	a.info.AuthDisabled = true
	if got := a.PairingURL(); got != "https://workstation.tail123.ts.net" {
		t.Fatalf("expected tokenless pairing URL when AuthDisabled, got %q", got)
	}

	a.info.TsnetURL = ""
	a.info.AuthDisabled = false
	if got := a.PairingURL(); got != "http://127.0.0.1:7420?token=tok123" {
		t.Fatalf("expected local pairing URL fallback, got %q", got)
	}
}

func TestDaemonAuthDisabledMode(t *testing.T) {
	cfgDir := t.TempDir()
	dataDir := t.TempDir()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	app, err := Start(ctx, Options{
		ConfigDir:    cfgDir,
		DataDir:      dataDir,
		ListenAddr:   "127.0.0.1:0",
		AuthDisabled: true,
	})
	if err != nil {
		t.Fatalf("Start with AuthDisabled failed: %v", err)
	}
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutCancel()
		_ = app.Shutdown(shutCtx)
	}()

	info := app.Info()
	if !info.AuthDisabled || info.AuthToken != "" {
		t.Fatalf("expected AuthDisabled=true and empty AuthToken, got %+v", info)
	}
	if strings.Contains(app.PairingURL(), "token=") {
		t.Fatalf("expected PairingURL without token when AuthDisabled, got %q", app.PairingURL())
	}

	cli, err := transport.Dial(ctx, info.LocalWSURL, transport.DialOptions{})
	if err != nil {
		t.Fatalf("expected tokenless WS dial to succeed when AuthDisabled: %v", err)
	}
	defer cli.Close()

	var nodeInfo protocol.NodeInfo
	if err := cli.Call(ctx, protocol.MethodNodeInfo, nil, &nodeInfo); err != nil {
		t.Fatalf("node.info failed: %v", err)
	}
	if nodeInfo.ID != info.NodeID {
		t.Fatalf("unexpected NodeInfo ID %q, want %q", nodeInfo.ID, info.NodeID)
	}
}

func runGitTestCmd(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(),
		"GIT_AUTHOR_NAME=PrismRover Test",
		"GIT_AUTHOR_EMAIL=test@prismrover.dev",
		"GIT_COMMITTER_NAME=PrismRover Test",
		"GIT_COMMITTER_EMAIL=test@prismrover.dev",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v in %s failed: %v\n%s", args, dir, err, string(out))
	}
}

func TestDaemonMilestone2WiredRPCsAndRoutes(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}

	cfgDir := t.TempDir()
	dataDir := t.TempDir()
	repoDir := t.TempDir()

	// Initialize a real git repository with an initial commit and prover.yaml.
	runGitTestCmd(t, repoDir, "init", "-b", "main")
	runGitTestCmd(t, repoDir, "config", "user.name", "PrismRover Test")
	runGitTestCmd(t, repoDir, "config", "user.email", "test@prismrover.dev")
	if err := os.WriteFile(filepath.Join(repoDir, "README.md"), []byte("# Demo Repo\n"), 0o644); err != nil {
		t.Fatalf("write README: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repoDir, "prover.yaml"), []byte("agent:\n  defaultProvider: claude\n  defaultPolicy: supervised\n"), 0o644); err != nil {
		t.Fatalf("write prover.yaml: %v", err)
	}
	runGitTestCmd(t, repoDir, "add", ".")
	runGitTestCmd(t, repoDir, "commit", "-m", "chore: initial commit")

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	app, err := Start(ctx, Options{
		ConfigDir:  cfgDir,
		DataDir:    dataDir,
		ListenAddr: "127.0.0.1:0",
	})
	if err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	defer func() {
		shutCtx, shutCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer shutCancel()
		_ = app.Shutdown(shutCtx)
	}()

	info := app.Info()
	cli, err := transport.Dial(ctx, info.LocalWSURL, transport.DialOptions{Token: info.AuthToken})
	if err != nil {
		t.Fatalf("Dial failed: %v", err)
	}
	defer cli.Close()

	// 1. Repository & Worktree RPCs
	var repoAdded protocol.RepoAddResult
	if err := cli.Call(ctx, protocol.MethodRepoAdd, protocol.RepoAddParams{
		Path: repoDir,
		Name: "demo-repo",
	}, &repoAdded); err != nil {
		t.Fatalf("repo.add: %v", err)
	}
	if repoAdded.Repository.ID == "" || repoAdded.Repository.Config == nil {
		t.Fatalf("expected repo ID and loaded prover.yaml config, got %+v", repoAdded.Repository)
	}

	var wtCreated protocol.WorktreeCreateResult
	if err := cli.Call(ctx, protocol.MethodWorktreeCreate, protocol.WorktreeCreateParams{
		RepoID:     repoAdded.Repository.ID,
		Branch:     "feat/m2-wiring",
		BaseBranch: "main",
	}, &wtCreated); err != nil {
		t.Fatalf("worktree.create: %v", err)
	}
	wtID := wtCreated.Worktree.ID

	var wtList protocol.WorktreeListResult
	if err := cli.Call(ctx, protocol.MethodWorktreeList, protocol.WorktreeListParams{
		RepoID: repoAdded.Repository.ID,
	}, &wtList); err != nil {
		t.Fatalf("worktree.list: %v", err)
	}
	if len(wtList.Worktrees) < 2 {
		t.Fatalf("expected main + feature worktrees, got %d", len(wtList.Worktrees))
	}

	// 2. Filesystem & Git Review Loop RPCs
	var writeRes protocol.FSWriteFileResult
	if err := cli.Call(ctx, protocol.MethodFSWriteFile, protocol.FSWriteFileParams{
		WorktreeID: wtID,
		Path:       "hello.go",
		Content:    "package demo\n\nfunc Hello() string { return \"prism\" }\n",
	}, &writeRes); err != nil {
		t.Fatalf("fs.writeFile: %v", err)
	}
	var readRes protocol.FSReadFileResult
	if err := cli.Call(ctx, protocol.MethodFSReadFile, protocol.FSReadFileParams{
		WorktreeID: wtID,
		Path:       "hello.go",
	}, &readRes); err != nil {
		t.Fatalf("fs.readFile: %v", err)
	}
	if !strings.Contains(readRes.Content, "prism") {
		t.Fatalf("unexpected fs.readFile content: %q", readRes.Content)
	}
	// Path traversal must be rejected.
	if err := cli.Call(ctx, protocol.MethodFSReadFile, protocol.FSReadFileParams{
		WorktreeID: wtID,
		Path:       "../escape.txt",
	}, nil); err == nil {
		t.Fatalf("expected path traversal rejection on fs.readFile")
	}

	var dirList protocol.FSListTreeResult
	if err := cli.Call(ctx, protocol.MethodFSListTree, protocol.FSListTreeParams{
		WorktreeID: wtID,
	}, &dirList); err != nil {
		t.Fatalf("fs.listTree: %v", err)
	}
	if len(dirList.Entries) == 0 {
		t.Fatalf("expected non-empty fs.listTree entries")
	}

	var gitSt protocol.GitStatusResult
	if err := cli.Call(ctx, protocol.MethodGitStatus, protocol.GitStatusParams{
		WorktreeID: wtID,
	}, &gitSt); err != nil {
		t.Fatalf("git.status: %v", err)
	}
	if gitSt.Clean {
		t.Fatalf("expected dirty status after fs.writeFile")
	}

	if err := cli.Call(ctx, protocol.MethodGitStage, protocol.GitStageParams{
		WorktreeID: wtID,
		Paths:      []string{"hello.go"},
	}, &gitSt); err != nil {
		t.Fatalf("git.stage: %v", err)
	}
	if err := cli.Call(ctx, protocol.MethodGitUnstage, protocol.GitUnstageParams{
		WorktreeID: wtID,
		Paths:      []string{"hello.go"},
	}, &gitSt); err != nil {
		t.Fatalf("git.unstage: %v", err)
	}
	if err := cli.Call(ctx, protocol.MethodGitStage, protocol.GitStageParams{
		WorktreeID: wtID,
		Paths:      []string{"hello.go"},
	}, &gitSt); err != nil {
		t.Fatalf("git.stage re-stage: %v", err)
	}

	var diffRes protocol.GitDiffResult
	if err := cli.Call(ctx, protocol.MethodGitDiff, protocol.GitDiffParams{
		WorktreeID: wtID,
		Staged:     true,
	}, &diffRes); err != nil {
		t.Fatalf("git.diff: %v", err)
	}
	if len(diffRes.Files) != 1 || diffRes.Files[0].Path != "hello.go" {
		t.Fatalf("unexpected staged diff: %+v", diffRes)
	}

	var draft protocol.GitDraftCommitResult
	if err := cli.Call(ctx, protocol.MethodGitDraftCommit, protocol.GitDraftCommitParams{
		WorktreeID: wtID,
	}, &draft); err != nil {
		t.Fatalf("git.draftCommit: %v", err)
	}
	if draft.Subject == "" {
		t.Fatalf("expected non-empty draft commit subject")
	}

	var committed protocol.GitCommitResult
	if err := cli.Call(ctx, protocol.MethodGitCommit, protocol.GitCommitParams{
		WorktreeID: wtID,
		Message:    draft.Subject,
	}, &committed); err != nil {
		t.Fatalf("git.commit: %v", err)
	}
	if committed.CommitSHA == "" {
		t.Fatalf("expected non-empty commitSha")
	}

	// 3. SSH Targets, Port Forward & HTTP /preview/ + /proxy/ssh/ Routes
	var sshList protocol.SSHListTargetsResult
	if err := cli.Call(ctx, protocol.MethodSSHListTargets, protocol.SSHListTargetsParams{
		IncludeConfig: false,
	}, &sshList); err != nil {
		t.Fatalf("ssh.listTargets: %v", err)
	}

	_, portStr, err := net.SplitHostPort(info.ListenAddr)
	if err != nil {
		t.Fatalf("split listen addr %q: %v", info.ListenAddr, err)
	}
	daemonPort, _ := strconv.Atoi(portStr)

	var fwdRes protocol.PortForwardResult
	if err := cli.Call(ctx, protocol.MethodPortForward, protocol.PortForwardParams{
		TargetID:   "local",
		WorktreeID: wtID,
		RemotePort: daemonPort,
		Label:      "daemon-health-preview",
	}, &fwdRes); err != nil {
		t.Fatalf("port.forward: %v", err)
	}
	if fwdRes.Forward.ID == "" || !strings.HasPrefix(fwdRes.Forward.ProxyURL, "/preview/") {
		t.Fatalf("unexpected forward result: %+v", fwdRes.Forward)
	}

	var fwdList protocol.PortListResult
	if err := cli.Call(ctx, protocol.MethodPortList, protocol.PortListParams{
		WorktreeID: wtID,
	}, &fwdList); err != nil {
		t.Fatalf("port.list: %v", err)
	}
	if len(fwdList.Forwards) != 1 {
		t.Fatalf("expected 1 forward, got %d", len(fwdList.Forwards))
	}

	// Verify /preview/<id>/healthz proxies through with token auth and rejects unauthenticated requests.
	unauthPrev, err := http.Get(info.LocalHTTPURL + fwdRes.Forward.ProxyURL + "healthz")
	if err != nil {
		t.Fatalf("unauth GET preview: %v", err)
	}
	_ = unauthPrev.Body.Close()
	if unauthPrev.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated preview request, got %d", unauthPrev.StatusCode)
	}

	prevReq, _ := http.NewRequest(http.MethodGet, info.LocalHTTPURL+fwdRes.Forward.ProxyURL+"healthz", nil)
	prevReq.Header.Set("Authorization", "Bearer "+info.AuthToken)
	prevResp, err := http.DefaultClient.Do(prevReq)
	if err != nil {
		t.Fatalf("auth GET preview: %v", err)
	}
	prevBody, _ := io.ReadAll(prevResp.Body)
	_ = prevResp.Body.Close()
	if prevResp.StatusCode != http.StatusOK || !strings.Contains(string(prevBody), info.NodeID) {
		t.Fatalf("unexpected preview response status=%d body=%q", prevResp.StatusCode, string(prevBody))
	}

	var closedRes protocol.PortUnforwardResult
	if err := cli.Call(ctx, protocol.MethodPortUnforward, protocol.PortUnforwardParams{
		ID: fwdRes.Forward.ID,
	}, &closedRes); err != nil || !closedRes.Closed {
		t.Fatalf("port.unforward failed: closed=%v err=%v", closedRes.Closed, err)
	}

	// Verify /proxy/ssh/ enforces token auth.
	unauthProxy, err := http.Get(info.LocalHTTPURL + "/proxy/ssh/nonexistent/ws")
	if err != nil {
		t.Fatalf("GET /proxy/ssh/: %v", err)
	}
	_ = unauthProxy.Body.Close()
	if unauthProxy.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated /proxy/ssh/ request, got %d", unauthProxy.StatusCode)
	}

	// 4. Named API Profiles (masked over RPC, host-local 0600)
	passthrough := true
	var profUpserted protocol.ProviderUpsertProfileResult
	if err := cli.Call(ctx, protocol.MethodProviderUpsertProfile, protocol.ProviderUpsertProfileParams{
		Name:           "DeepSeek Coder",
		Protocol:       "openai_compat",
		BaseURL:        "https://api.deepseek.com",
		APIKey:         "sk-super-secret-key-9876",
		Model:          "deepseek-reasoner",
		CLIPassthrough: &passthrough,
	}, &profUpserted); err != nil {
		t.Fatalf("provider.upsertProfile: %v", err)
	}
	if profUpserted.Profile.ID == "" || strings.Contains(profUpserted.Profile.APIKeyMasked, "super-secret") || !profUpserted.Profile.HasAPIKey {
		t.Fatalf("expected masked api profile, got %+v", profUpserted.Profile)
	}
	var profListed protocol.ProviderListProfilesResult
	if err := cli.Call(ctx, protocol.MethodProviderListProfiles, nil, &profListed); err != nil || len(profListed.Profiles) != 1 {
		t.Fatalf("provider.listProfiles: %+v err=%v", profListed, err)
	}
	var profDeleted protocol.ProviderDeleteProfileResult
	if err := cli.Call(ctx, protocol.MethodProviderDeleteProfile, protocol.ProviderDeleteProfileParams{ID: profUpserted.Profile.ID}, &profDeleted); err != nil || !profDeleted.Deleted {
		t.Fatalf("provider.deleteProfile: %+v err=%v", profDeleted, err)
	}

	// 5. Agent Threads, Permissions, Checkpoints & /internal/agent/hook Route
	var thCreated protocol.ThreadCreateResult
	if err := cli.Call(ctx, protocol.MethodThreadCreate, protocol.ThreadCreateParams{
		WorktreeID: wtID,
		Title:      "M2 Integration Thread",
		Provider:   "claude_code",
		Policy:     "supervised",
	}, &thCreated); err != nil {
		t.Fatalf("thread.create: %v", err)
	}
	thID := thCreated.Thread.ID

	var thGot protocol.ThreadGetResult
	if err := cli.Call(ctx, protocol.MethodThreadGet, protocol.ThreadGetParams{
		ThreadID: thID,
	}, &thGot); err != nil {
		t.Fatalf("thread.get: %v", err)
	}
	if thGot.Thread.ID != thID {
		t.Fatalf("unexpected thread.get result: %+v", thGot.Thread)
	}

	var polRes protocol.ThreadSetPolicyResult
	if err := cli.Call(ctx, protocol.MethodThreadSetPolicy, protocol.ThreadSetPolicyParams{
		ThreadID: thID,
		Policy:   "auto_edit",
	}, &polRes); err != nil || polRes.Thread.Policy != "auto_edit" {
		t.Fatalf("thread.setPolicy failed: %+v err=%v", polRes, err)
	}

	var handoffRes protocol.ThreadHandoffResult
	if err := cli.Call(ctx, protocol.MethodThreadHandoff, protocol.ThreadHandoffParams{
		ThreadID:     thID,
		ToProvider:   "codex",
		ToModel:      "gpt-5-codex",
		Instructions: "Continue review",
	}, &handoffRes); err != nil || handoffRes.Thread.Provider != "codex" {
		t.Fatalf("thread.handoff failed: %+v err=%v", handoffRes, err)
	}

	var perms protocol.PermissionListResult
	if err := cli.Call(ctx, protocol.MethodPermissionList, protocol.PermissionListParams{
		ThreadID: thID,
	}, &perms); err != nil {
		t.Fatalf("permission.list: %v", err)
	}

	var cps protocol.CheckpointListResult
	if err := cli.Call(ctx, protocol.MethodCheckpointList, protocol.CheckpointListParams{
		ThreadID: thID,
	}, &cps); err != nil {
		t.Fatalf("checkpoint.list: %v", err)
	}

	// Verify /internal/agent/hook is mounted and enforces per-thread hook token.
	hookResp, err := http.Post(info.LocalHTTPURL+"/internal/agent/hook?threadId="+thID+"&token=wrong", "application/json", strings.NewReader(`{}`))
	if err != nil {
		t.Fatalf("POST /internal/agent/hook: %v", err)
	}
	_ = hookResp.Body.Close()
	if hookResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad agent hook token, got %d", hookResp.StatusCode)
	}

	// Clean up feature worktree via RPC before shutdown.
	var wtRemoved protocol.WorktreeRemoveResult
	if err := cli.Call(ctx, protocol.MethodWorktreeRemove, protocol.WorktreeRemoveParams{
		WorktreeID:   wtID,
		Force:        true,
		DeleteBranch: true,
	}, &wtRemoved); err != nil || !wtRemoved.Removed {
		t.Fatalf("worktree.remove failed: %+v err=%v", wtRemoved, err)
	}
}
