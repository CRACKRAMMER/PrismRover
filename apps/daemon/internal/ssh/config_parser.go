// Package ssh implements PrismRover's pure-Go (CGO-free) SSH subsystem:
// ~/.ssh/config parsing, known_hosts verification, a pooled SSH client manager
// with ProxyJump / agent / key auth, remote proverd Auto-Bootstrap, the Hub
// Tunnel reverse proxy, and local + SSH-tunneled port forwarding previews.
package ssh

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
)

// ConfigTargetIDPrefix prefixes synthetic target IDs derived from ~/.ssh/config Host aliases.
const ConfigTargetIDPrefix = "sshcfg_"

const maxIncludeDepth = 16

// HostConfig is the fully resolved OpenSSH client configuration for one Host alias.
type HostConfig struct {
	Alias                 string
	HostName              string
	User                  string
	Port                  int
	IdentityFiles         []string
	ProxyJump             string
	ControlMaster         string
	ControlPath           string
	ControlPersist        string
	ServerAliveInterval   int
	StrictHostKeyChecking string
	UserKnownHostsFiles   []string
	// Explicit reports whether the alias was declared by a non-wildcard Host line.
	Explicit bool
}

// ControlMasterEnabled reports whether ControlMaster is set to a connection-sharing mode.
func (h HostConfig) ControlMasterEnabled() bool {
	switch strings.ToLower(h.ControlMaster) {
	case "yes", "auto", "autoask", "ask":
		return true
	}
	return false
}

// Address returns the host:port network address to dial.
func (h HostConfig) Address() string {
	host := h.HostName
	if host == "" {
		host = h.Alias
	}
	port := h.Port
	if port <= 0 {
		port = 22
	}
	return joinHostPort(host, port)
}

type configEntry struct {
	key   string // lower-cased keyword
	value string
	args  []string
}

type hostBlock struct {
	patterns []string
	isMatch  bool // a Match block we can evaluate only for "all"
	matchAll bool
	entries  []configEntry
}

func (b *hostBlock) matches(alias string) bool {
	if b.isMatch {
		return b.matchAll
	}
	return matchHostPatterns(b.patterns, alias)
}

// SSHConfig is a parsed OpenSSH client configuration (including Include'd files).
type SSHConfig struct {
	blocks  []*hostBlock
	homeDir string
	sshDir  string
}

// DefaultSSHConfigPath returns ~/.ssh/config.
func DefaultSSHConfigPath() string {
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".ssh", "config")
}

// ParseSSHConfigFile parses an OpenSSH client config file. A missing file yields an empty config.
func ParseSSHConfigFile(path string) (*SSHConfig, error) {
	home, _ := os.UserHomeDir()
	cfg := &SSHConfig{homeDir: home, sshDir: filepath.Join(home, ".ssh")}
	if path == "" {
		return cfg, nil
	}
	path = expandTilde(path, home)
	if abs, err := filepath.Abs(path); err == nil {
		path = abs
	}
	cfg.sshDir = filepath.Dir(path)
	global := &hostBlock{patterns: []string{"*"}}
	cfg.blocks = append(cfg.blocks, global)
	f, err := os.Open(path)
	if err != nil {
		if os.IsNotExist(err) {
			return cfg, nil
		}
		return nil, fmt.Errorf("open ssh config %s: %w", path, err)
	}
	defer f.Close()
	if _, err := cfg.parse(f, path, global, 0); err != nil {
		return nil, err
	}
	return cfg, nil
}

// ParseSSHConfig parses config text from r. Relative Include paths resolve against sshDir.
func ParseSSHConfig(r io.Reader, sshDir string) (*SSHConfig, error) {
	home, _ := os.UserHomeDir()
	if sshDir == "" {
		sshDir = filepath.Join(home, ".ssh")
	}
	cfg := &SSHConfig{homeDir: home, sshDir: sshDir}
	global := &hostBlock{patterns: []string{"*"}}
	cfg.blocks = append(cfg.blocks, global)
	if _, err := cfg.parse(r, "<config>", global, 0); err != nil {
		return nil, err
	}
	return cfg, nil
}

func (c *SSHConfig) parse(r io.Reader, name string, current *hostBlock, depth int) (*hostBlock, error) {
	if depth > maxIncludeDepth {
		return current, fmt.Errorf("ssh config %s: Include nested too deeply", name)
	}
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	lineNo := 0
	for sc.Scan() {
		lineNo++
		key, args, err := tokenizeConfigLine(sc.Text())
		if err != nil {
			return current, fmt.Errorf("ssh config %s:%d: %w", name, lineNo, err)
		}
		if key == "" {
			continue
		}
		switch key {
		case "host":
			if len(args) == 0 {
				return current, fmt.Errorf("ssh config %s:%d: Host requires at least one pattern", name, lineNo)
			}
			current = &hostBlock{patterns: args}
			c.blocks = append(c.blocks, current)
		case "match":
			blk := &hostBlock{isMatch: true}
			if len(args) == 1 && strings.EqualFold(args[0], "all") {
				blk.matchAll = true
			}
			current = blk
			c.blocks = append(c.blocks, current)
		case "include":
			for _, pattern := range args {
				if err := c.include(pattern, current, depth); err != nil {
					return current, fmt.Errorf("ssh config %s:%d: %w", name, lineNo, err)
				}
			}
		default:
			current.entries = append(current.entries, configEntry{key: key, value: strings.Join(args, " "), args: args})
		}
	}
	if err := sc.Err(); err != nil {
		return current, fmt.Errorf("read ssh config %s: %w", name, err)
	}
	return current, nil
}

func (c *SSHConfig) include(pattern string, current *hostBlock, depth int) error {
	p := expandTilde(pattern, c.homeDir)
	if !filepath.IsAbs(p) {
		p = filepath.Join(c.sshDir, p)
	}
	matches, err := filepath.Glob(p)
	if err != nil {
		return fmt.Errorf("Include %q: %w", pattern, err)
	}
	sort.Strings(matches)
	for _, m := range matches {
		info, err := os.Stat(m)
		if err != nil || info.IsDir() {
			continue
		}
		f, err := os.Open(m)
		if err != nil {
			return fmt.Errorf("Include %s: %w", m, err)
		}
		// Directives in the included file before any Host line apply to the including block.
		// Host/Match lines inside the included file do not leak back into the parent context.
		_, perr := c.parse(f, m, current, depth+1)
		_ = f.Close()
		if perr != nil {
			return perr
		}
	}
	return nil
}

// tokenizeConfigLine splits "Keyword value", "Keyword=value", and quoted arguments.
func tokenizeConfigLine(line string) (string, []string, error) {
	line = strings.TrimSpace(line)
	if line == "" || strings.HasPrefix(line, "#") {
		return "", nil, nil
	}
	// Keyword is terminated by whitespace or '='.
	idx := strings.IndexAny(line, " \t=")
	if idx < 0 {
		return strings.ToLower(line), nil, nil
	}
	key := strings.ToLower(line[:idx])
	rest := strings.TrimLeft(line[idx:], " \t")
	if strings.HasPrefix(rest, "=") {
		rest = strings.TrimLeft(rest[1:], " \t")
	}
	var args []string
	var cur strings.Builder
	inQuote := false
	hasToken := false
	for i := 0; i < len(rest); i++ {
		ch := rest[i]
		switch {
		case ch == '"':
			inQuote = !inQuote
			hasToken = true
		case !inQuote && (ch == ' ' || ch == '\t'):
			if hasToken {
				args = append(args, cur.String())
				cur.Reset()
				hasToken = false
			}
		case !inQuote && ch == '#':
			// Trailing comment.
			i = len(rest)
		default:
			cur.WriteByte(ch)
			hasToken = true
		}
	}
	if inQuote {
		return "", nil, fmt.Errorf("unterminated quote")
	}
	if hasToken {
		args = append(args, cur.String())
	}
	return key, args, nil
}

// Resolve returns the effective configuration for alias using OpenSSH "first obtained value wins".
func (c *SSHConfig) Resolve(alias string) HostConfig {
	hc := HostConfig{Alias: alias}
	seen := map[string]bool{}
	for _, b := range c.blocks {
		if !b.matches(alias) {
			continue
		}
		if !b.isMatch && blockExplicitlyNames(b, alias) {
			hc.Explicit = true
		}
		for _, e := range b.entries {
			switch e.key {
			case "identityfile":
				// IdentityFile accumulates across matching blocks.
				for _, a := range e.args {
					hc.IdentityFiles = appendUnique(hc.IdentityFiles, a)
				}
				continue
			case "userknownhostsfile":
				if !seen[e.key] {
					hc.UserKnownHostsFiles = append(hc.UserKnownHostsFiles, e.args...)
				}
			}
			if seen[e.key] {
				continue
			}
			seen[e.key] = true
			switch e.key {
			case "hostname":
				hc.HostName = e.value
			case "user":
				hc.User = e.value
			case "port":
				if p, err := strconv.Atoi(e.value); err == nil && p > 0 && p < 65536 {
					hc.Port = p
				}
			case "proxyjump":
				hc.ProxyJump = e.value
			case "controlmaster":
				hc.ControlMaster = e.value
			case "controlpath":
				hc.ControlPath = e.value
			case "controlpersist":
				hc.ControlPersist = e.value
			case "serveraliveinterval":
				if v, err := strconv.Atoi(e.value); err == nil && v >= 0 {
					hc.ServerAliveInterval = v
				}
			case "stricthostkeychecking":
				hc.StrictHostKeyChecking = strings.ToLower(e.value)
			}
		}
	}
	if hc.HostName != "" {
		hc.HostName = expandTokens(hc.HostName, hc, c.homeDir)
	}
	if hc.Port <= 0 {
		hc.Port = 22
	}
	for i, f := range hc.IdentityFiles {
		hc.IdentityFiles[i] = expandTilde(expandTokens(f, hc, c.homeDir), c.homeDir)
	}
	for i, f := range hc.UserKnownHostsFiles {
		hc.UserKnownHostsFiles[i] = expandTilde(expandTokens(f, hc, c.homeDir), c.homeDir)
	}
	if hc.ControlPath != "" {
		hc.ControlPath = expandTilde(expandTokens(hc.ControlPath, hc, c.homeDir), c.homeDir)
	}
	return hc
}

// Hosts returns concrete (non-wildcard, non-negated) Host aliases in declaration order.
func (c *SSHConfig) Hosts() []string {
	var out []string
	seen := map[string]bool{}
	for _, b := range c.blocks {
		if b.isMatch {
			continue
		}
		for _, p := range b.patterns {
			if strings.ContainsAny(p, "*?!") || seen[p] {
				continue
			}
			seen[p] = true
			out = append(out, p)
		}
	}
	return out
}

// Targets converts concrete Host aliases into SSHTargetConfig entries (source "ssh_config").
func (c *SSHConfig) Targets() []protocol.SSHTargetConfig {
	hosts := c.Hosts()
	out := make([]protocol.SSHTargetConfig, 0, len(hosts))
	for _, alias := range hosts {
		hc := c.Resolve(alias)
		out = append(out, hostConfigToTarget(hc))
	}
	return out
}

func hostConfigToTarget(hc HostConfig) protocol.SSHTargetConfig {
	hostname := hc.HostName
	if hostname == "" {
		hostname = hc.Alias
	}
	identity := ""
	if len(hc.IdentityFiles) > 0 {
		identity = hc.IdentityFiles[0]
	}
	proxyJump := hc.ProxyJump
	if strings.EqualFold(proxyJump, "none") {
		proxyJump = ""
	}
	return protocol.SSHTargetConfig{
		ID:            ConfigTargetID(hc.Alias),
		Name:          hc.Alias,
		Host:          hc.Alias,
		Hostname:      hostname,
		User:          hc.User,
		Port:          hc.Port,
		IdentityFile:  identity,
		ProxyJump:     proxyJump,
		ControlMaster: hc.ControlMasterEnabled(),
		AutoBootstrap: true,
		RemoteBinPath: DefaultRemoteBinPath,
		Source:        "ssh_config",
		Status:        "offline",
	}
}

// ConfigTargetID returns the stable synthetic target ID for an ssh_config Host alias.
func ConfigTargetID(alias string) string {
	var b strings.Builder
	for _, r := range alias {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '-', r == '_', r == '.':
			b.WriteRune(r)
		default:
			b.WriteByte('_')
		}
	}
	return ConfigTargetIDPrefix + b.String()
}

// MergeTargets merges SQLite manual targets with ~/.ssh/config targets. Stored targets win on
// ID or Host-alias collision, so users can override config-derived defaults (e.g. autoBootstrap).
func MergeTargets(stored, fromConfig []protocol.SSHTargetConfig) []protocol.SSHTargetConfig {
	out := make([]protocol.SSHTargetConfig, 0, len(stored)+len(fromConfig))
	ids := map[string]bool{}
	aliases := map[string]bool{}
	for _, t := range stored {
		ids[t.ID] = true
		aliases[strings.ToLower(t.Host)] = true
		out = append(out, t)
	}
	for _, t := range fromConfig {
		if ids[t.ID] || aliases[strings.ToLower(t.Host)] {
			continue
		}
		out = append(out, t)
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Source != out[j].Source {
			return out[i].Source == "manual"
		}
		return strings.ToLower(out[i].Name) < strings.ToLower(out[j].Name)
	})
	return out
}

func blockExplicitlyNames(b *hostBlock, alias string) bool {
	for _, p := range b.patterns {
		if p == alias {
			return true
		}
	}
	return false
}

// matchHostPatterns implements OpenSSH Host pattern-list semantics: any negated match rejects,
// otherwise at least one positive pattern must match.
func matchHostPatterns(patterns []string, host string) bool {
	matched := false
	for _, p := range patterns {
		neg := strings.HasPrefix(p, "!")
		if neg {
			p = p[1:]
		}
		if wildcardMatch(strings.ToLower(p), strings.ToLower(host)) {
			if neg {
				return false
			}
			matched = true
		}
	}
	return matched
}

// wildcardMatch matches OpenSSH-style patterns supporting '*' and '?'.
func wildcardMatch(pattern, s string) bool {
	px, sx := 0, 0
	nextPx, nextSx := -1, -1
	for px < len(pattern) || sx < len(s) {
		if px < len(pattern) {
			switch pattern[px] {
			case '*':
				nextPx = px
				nextSx = sx + 1
				px++
				continue
			case '?':
				if sx < len(s) {
					px++
					sx++
					continue
				}
			default:
				if sx < len(s) && pattern[px] == s[sx] {
					px++
					sx++
					continue
				}
			}
		}
		if nextPx >= 0 && nextSx <= len(s) {
			px = nextPx
			sx = nextSx
			continue
		}
		return false
	}
	return true
}

// expandTokens expands the common OpenSSH percent tokens (%h %p %r %u %n %d %%).
func expandTokens(s string, hc HostConfig, home string) string {
	if !strings.Contains(s, "%") {
		return s
	}
	host := hc.HostName
	if host == "" {
		host = hc.Alias
	}
	port := hc.Port
	if port <= 0 {
		port = 22
	}
	localUser := os.Getenv("USER")
	if localUser == "" {
		localUser = os.Getenv("USERNAME")
	}
	remoteUser := hc.User
	if remoteUser == "" {
		remoteUser = localUser
	}
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] != '%' || i+1 >= len(s) {
			b.WriteByte(s[i])
			continue
		}
		i++
		switch s[i] {
		case 'h':
			b.WriteString(host)
		case 'p':
			b.WriteString(strconv.Itoa(port))
		case 'r':
			b.WriteString(remoteUser)
		case 'u':
			b.WriteString(localUser)
		case 'n':
			b.WriteString(hc.Alias)
		case 'd':
			b.WriteString(home)
		case '%':
			b.WriteByte('%')
		default:
			b.WriteByte('%')
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

// expandTilde expands a leading "~" or "~/" to the home directory.
func expandTilde(p, home string) string {
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	if p == "~" {
		return home
	}
	if strings.HasPrefix(p, "~/") || strings.HasPrefix(p, `~\`) {
		return filepath.Join(home, p[2:])
	}
	return p
}

// ExpandPath expands ~ in local filesystem paths.
func ExpandPath(p string) string {
	return expandTilde(p, "")
}

func appendUnique(list []string, v string) []string {
	for _, existing := range list {
		if existing == v {
			return list
		}
	}
	return append(list, v)
}

func joinHostPort(host string, port int) string {
	if strings.Contains(host, ":") && !strings.HasPrefix(host, "[") {
		return "[" + host + "]:" + strconv.Itoa(port)
	}
	return host + ":" + strconv.Itoa(port)
}

// parseJumpSpec parses one ProxyJump hop: [user@]host[:port] or ssh://[user@]host[:port].
func parseJumpSpec(spec string) (user, host string, port int) {
	spec = strings.TrimSpace(spec)
	spec = strings.TrimPrefix(spec, "ssh://")
	if at := strings.LastIndex(spec, "@"); at >= 0 {
		user = spec[:at]
		spec = spec[at+1:]
	}
	host = spec
	if strings.HasPrefix(spec, "[") {
		if end := strings.Index(spec, "]"); end > 0 {
			host = spec[1:end]
			if rest := spec[end+1:]; strings.HasPrefix(rest, ":") {
				port, _ = strconv.Atoi(rest[1:])
			}
		}
		return user, host, port
	}
	if strings.Count(spec, ":") == 1 {
		idx := strings.LastIndex(spec, ":")
		if p, err := strconv.Atoi(spec[idx+1:]); err == nil {
			host = spec[:idx]
			port = p
		}
	}
	return user, host, port
}
