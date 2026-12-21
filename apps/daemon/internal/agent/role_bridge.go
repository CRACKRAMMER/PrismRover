package agent

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// The private listener belongs to a single runtime, never the public daemon.
// Only the child stdio adapter (or the Pi extension) needs its capability.
type roleBridge struct {
	server *http.Server
	stop   context.CancelFunc
}

func (b *roleBridge) close() {
	if b != nil {
		b.stop()
		_ = b.server.Close()
	}
}

const bridgeURL = "PRISM_ROLE_ENDPOINT"
const bridgeKey = "PRISM_ROLE_CAPABILITY"

func attachRoleBridge(host *threadHost, s *runtimeSpec, p *ProviderConfig) error {
	exe, err := os.Executable()
	if err != nil {
		return err
	}
	st, err := newSandboxTools(s.Cwd, host)
	if err != nil {
		return err
	}
	defs := roleDefinitions(st)
	if len(defs) == 0 {
		return errors.New("no business tools available")
	}
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return err
	}
	key := hex.EncodeToString(secret)
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return err
	}
	ctx, stop := context.WithCancel(context.Background())
	b := &roleBridge{server: &http.Server{ReadTimeout: 10 * time.Second, IdleTimeout: 15 * time.Second, MaxHeaderBytes: 8192}, stop: stop}
	s.bridge = b
	role, provider, root := s.RoleID, p.Name, s.Cwd
	b.server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/" || r.Header.Get("Origin") != "" || subtle.ConstantTimeCompare([]byte("Bearer "+key), []byte(r.Header.Get("Authorization"))) != 1 {
			http.NotFound(w, r)
			return
		}
		var req struct {
			Name      string
			Arguments json.RawMessage
		}
		if json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&req) != nil {
			http.Error(w, "invalid request", 400)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if req.Name == "" {
			_ = json.NewEncoder(w).Encode(defs)
			return
		}
		ts := host.ts
		ts.mu.Lock()
		turn := ts.turnCtx
		current, ok := ts.runtime.(interface{ roleChannel() *roleBridge })
		valid := ts.turnActive && ok && current.roleChannel() == b && ts.thread.RoleID == role && ts.thread.Provider == provider
		ts.mu.Unlock()
		if !valid || turn == nil || turn.Err() != nil || ctx.Err() != nil {
			http.Error(w, "turn inactive", 403)
			return
		}
		call, cancel := context.WithCancel(turn)
		defer cancel()
		defer context.AfterFunc(ctx, cancel)()
		defer context.AfterFunc(r.Context(), cancel)()
		out := runRoleTool(call, host, root, req.Name, req.Arguments)
		_ = json.NewEncoder(w).Encode(map[string]any{"isError": !out.OK, "content": []map[string]string{{"type": "text", "text": out.Output}}})
	})
	go func() { _ = b.server.Serve(listener) }()
	env := map[string]string{bridgeKey: key, bridgeURL: "http://" + listener.Addr().String() + "/"}
	s.MCPServers = map[string]protocol.MCPServerConfig{"workbench": {Command: exe, Args: []string{"role-mcp"}, Env: env}}
	s.HookURL, s.HookToken = "", ""
	switch p.Protocol {
	case ProtocolPi:
		file := filepath.Join(s.RuntimeDir, "role-tools.mjs")
		data, err := json.Marshal(defs)
		if err == nil {
			err = os.WriteFile(file, append(append([]byte("const tools = "), data...), []byte(piTools)...), 0600)
		}
		if err != nil {
			b.close()
			return err
		}
		s.ExtraEnv = env
		p.Args = append(append([]string{}, p.Args...), "--no-builtin-tools", "--no-extensions", "--no-mcp", "--no-skills", "--no-context-files", "-e", file)
	}
	return nil
}

const piTools = `;
export default function(pi) {
 const url=process.env.PRISM_ROLE_ENDPOINT, key=process.env.PRISM_ROLE_CAPABILITY;
 delete process.env.PRISM_ROLE_ENDPOINT;
 delete process.env.PRISM_ROLE_CAPABILITY;
 for(const {name,description,inputSchema} of tools) {
  pi.registerTool({name,label:name,description,parameters:inputSchema,
   async execute(id,args,signal){
    const r=await fetch(url,{method:"POST",redirect:"error",signal,headers:{"Authorization":"Bearer "+key,"Content-Type":"application/json"},body:JSON.stringify({name,arguments:args})});
    if(!r.ok)throw new Error("Workbench unavailable");
    const result=await r.json();
    if(result.isError)throw new Error(result.content[0].text);
    return {...result,details:{}};
   }});
 }
}
`

// ServeRoleMCP serves only the tools capability on stdio. No environment,
// command line or project config is returned to the client.
func ServeRoleMCP(in io.Reader, out io.Writer) error {
	endpoint, key := os.Getenv(bridgeURL), os.Getenv(bridgeKey)
	if !strings.HasPrefix(endpoint, "http://127.0.0.1:") || len(key) != 64 {
		return errors.New("missing local runtime")
	}
	client := http.Client{Transport: &http.Transport{}, Timeout: 10 * time.Minute, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()
	scanner := bufio.NewScanner(in)
	scanner.Buffer(nil, 1<<20)
	enc := json.NewEncoder(out)
	for scanner.Scan() {
		var req struct {
			ID     json.RawMessage
			Method string
			Params json.RawMessage
		}
		if json.Unmarshal(scanner.Bytes(), &req) != nil || len(req.ID) == 0 {
			continue
		}
		reply := map[string]any{"jsonrpc": "2.0", "id": req.ID}
		switch req.Method {
		case "initialize":
			var init struct{ ProtocolVersion string }
			_ = json.Unmarshal(req.Params, &init)
			version := "2025-06-18"
			switch init.ProtocolVersion {
			case "2024-11-05", "2025-03-26", "2025-11-25":
				version = init.ProtocolVersion
			}
			reply["result"] = map[string]any{"protocolVersion": version, "capabilities": map[string]any{"tools": map[string]bool{"listChanged": false}}, "serverInfo": map[string]string{"name": "workbench", "version": "1.4.0"}}
		case "ping":
			reply["result"] = struct{}{}
		case "tools/list", "tools/call":
			data := req.Params
			if req.Method == "tools/list" {
				data = json.RawMessage("{}")
			}
			post, err := http.NewRequest("POST", endpoint, bytes.NewReader(data))
			if err != nil {
				return err
			}
			post.Header.Set("Authorization", "Bearer "+key)
			resp, err := client.Do(post)
			if err != nil {
				return errors.New("workbench disconnected")
			}
			var result json.RawMessage
			err = json.NewDecoder(io.LimitReader(resp.Body, 2<<20)).Decode(&result)
			resp.Body.Close()
			if err != nil || resp.StatusCode != 200 {
				reply["error"] = map[string]any{"code": -32000, "message": "workbench tool unavailable"}
			} else if req.Method == "tools/list" {
				reply["result"] = map[string]any{"tools": result}
			} else {
				reply["result"] = result
			}
		default:
			reply["error"] = map[string]any{"code": -32601, "message": fmt.Sprintf("unknown method %q", req.Method)}
		}
		if err := enc.Encode(reply); err != nil {
			return err
		}
	}
	return scanner.Err()
}
