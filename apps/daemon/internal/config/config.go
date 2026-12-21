package config

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/prism-rover/prover/apps/daemon/internal/platform"
	"os"
	"path/filepath"
	"strings"

	"github.com/prism-rover/prover/apps/daemon/internal/agy"
	"github.com/prism-rover/prover/apps/daemon/internal/protocol"
	"gopkg.in/yaml.v3"
)

var DefaultAppDirName = platform.Current.ProductID
var envPrefix = strings.ToUpper(strings.ReplaceAll(DefaultAppDirName, "-", "_"))

const (
	GlobalConfigFile    = "config.yaml"
	ProjectConfigFile   = "prover.yaml"
	RuntimeInfoFile     = "daemon.json"
	DefaultDBFileName   = "proverd.db"
	DefaultListenHost   = "127.0.0.1"
	DefaultListenPort   = protocol.DefaultDaemonPort
	DefaultTsnetDirName = "tsnet"
)

// TailscaleConfig holds Tailscale tsnet configuration for zero-config HTTPS/WSS.
type TailscaleConfig struct {
	Enabled   bool   `yaml:"enabled" json:"enabled"`
	Hostname  string `yaml:"hostname" json:"hostname"`
	StateDir  string `yaml:"stateDir,omitempty" json:"stateDir,omitempty"`
	AuthKey   string `yaml:"authKey,omitempty" json:"-"`
	Ephemeral bool   `yaml:"ephemeral,omitempty" json:"ephemeral,omitempty"`
}

// CoordConfig holds optional prover-coord and multi-network bind settings.
type CoordConfig struct {
	URL        string `yaml:"url,omitempty" json:"url,omitempty"`
	DirectOnly bool   `yaml:"directOnly,omitempty" json:"directOnly,omitempty"`
	BindMode   string `yaml:"bindMode,omitempty" json:"bindMode,omitempty"` // local | auto | lan | tailscale | zerotier
	EnableTLS  bool   `yaml:"enableTls,omitempty" json:"enableTls,omitempty"`
}

// Config is the global PrismRover configuration persisted at ~/.config/prism-rover/config.yaml.
type Config struct {
	Agy            agy.Config      `yaml:"agy"`
	NodeID         string          `yaml:"nodeId"`
	NodeName       string          `yaml:"nodeName"`
	ListenAddr     string          `yaml:"listenAddr"`
	DataDir        string          `yaml:"dataDir"`
	AuthToken      string          `yaml:"authToken"`
	AuthDisabled   bool            `yaml:"authDisabled,omitempty"`
	DefaultShell   string          `yaml:"defaultShell,omitempty"`
	PTYBufferBytes int             `yaml:"ptyBufferBytes"`
	AllowedOrigins []string        `yaml:"allowedOrigins,omitempty"`
	Tailscale      TailscaleConfig `yaml:"tailscale"`
	Coord          CoordConfig     `yaml:"coord,omitempty"`
}

// ConfigDir returns the directory for global configuration (~/.config/prism-rover).
func ConfigDir() (string, error) {
	if override := os.Getenv(envPrefix + "_CONFIG_DIR"); override != "" {
		return override, nil
	}
	if xdg := os.Getenv("XDG_CONFIG_HOME"); xdg != "" {
		return filepath.Join(xdg, DefaultAppDirName), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", err)
	}
	return filepath.Join(home, ".config", DefaultAppDirName), nil
}

// DefaultDataDir returns the directory for persistent runtime state (~/.local/share/prism-rover).
func DefaultDataDir() (string, error) {
	if override := os.Getenv(envPrefix + "_DATA_DIR"); override != "" {
		return override, nil
	}
	if xdg := os.Getenv("XDG_DATA_HOME"); xdg != "" {
		return filepath.Join(xdg, DefaultAppDirName), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home directory: %w", err)
	}
	return filepath.Join(home, ".local", "share", DefaultAppDirName), nil
}

// Default returns a Config populated with safe defaults.
func Default() (*Config, error) {
	hostname, err := os.Hostname()
	if err != nil || hostname == "" {
		hostname = "prism-node"
	}
	dataDir, err := DefaultDataDir()
	if err != nil {
		return nil, err
	}
	nodeID, err := randomHex(8)
	if err != nil {
		return nil, err
	}
	token, err := randomHex(24)
	if err != nil {
		return nil, err
	}
	return &Config{
		Agy:            agy.Defaults(),
		NodeID:         "node_" + nodeID,
		NodeName:       hostname,
		ListenAddr:     fmt.Sprintf("%s:%d", DefaultListenHost, DefaultListenPort),
		DataDir:        dataDir,
		AuthToken:      token,
		PTYBufferBytes: protocol.DefaultPTYBufferBytes,
		Tailscale: TailscaleConfig{
			Hostname: hostname,
			StateDir: filepath.Join(dataDir, DefaultTsnetDirName),
		},
	}, nil
}

// Load reads global config from configDir/config.yaml, creating a default file if absent.
func Load(configDir string) (*Config, error) {
	if configDir == "" {
		var err error
		configDir, err = ConfigDir()
		if err != nil {
			return nil, err
		}
	}
	cfg, err := Default()
	if err != nil {
		return nil, err
	}

	path := filepath.Join(configDir, GlobalConfigFile)
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			if saveErr := Save(configDir, cfg); saveErr != nil {
				return nil, saveErr
			}
			return cfg, nil
		}
		return nil, fmt.Errorf("read config %s: %w", path, err)
	}

	if err := yaml.Unmarshal(raw, cfg); err != nil {
		return nil, fmt.Errorf("parse config %s: %w", path, err)
	}

	if cfg.NodeID == "" {
		id, err := randomHex(8)
		if err != nil {
			return nil, err
		}
		cfg.NodeID = "node_" + id
	}
	if cfg.ListenAddr == "" {
		cfg.ListenAddr = fmt.Sprintf("%s:%d", DefaultListenHost, DefaultListenPort)
	}
	if cfg.DataDir == "" {
		dataDir, err := DefaultDataDir()
		if err != nil {
			return nil, err
		}
		cfg.DataDir = dataDir
	}
	if cfg.PTYBufferBytes <= 0 {
		cfg.PTYBufferBytes = protocol.DefaultPTYBufferBytes
	}
	if cfg.Tailscale.StateDir == "" {
		cfg.Tailscale.StateDir = filepath.Join(cfg.DataDir, DefaultTsnetDirName)
	}
	if cfg.Tailscale.Hostname == "" {
		cfg.Tailscale.Hostname = cfg.NodeName
	}
	if cfg.AuthToken == "" && !cfg.AuthDisabled {
		token, err := randomHex(24)
		if err != nil {
			return nil, err
		}
		cfg.AuthToken = token
	}
	return cfg, nil
}

// Save writes global config atomically with 0600 permissions.
func Save(configDir string, cfg *Config) error {
	if configDir == "" {
		var err error
		configDir, err = ConfigDir()
		if err != nil {
			return err
		}
	}
	if err := os.MkdirAll(configDir, 0o700); err != nil {
		return fmt.Errorf("create config dir %s: %w", configDir, err)
	}
	out, err := yaml.Marshal(cfg)
	if err != nil {
		return fmt.Errorf("marshal config: %w", err)
	}
	path := filepath.Join(configDir, GlobalConfigFile)
	if err := os.WriteFile(path, out, 0o600); err != nil {
		return fmt.Errorf("write config %s: %w", path, err)
	}
	return nil
}

// DBPath returns the SQLite database file path for the daemon.
func (c *Config) DBPath() string {
	return filepath.Join(c.DataDir, DefaultDBFileName)
}

// RuntimeInfoPath returns the runtime discovery JSON file path.
func (c *Config) RuntimeInfoPath() string {
	return filepath.Join(c.DataDir, RuntimeInfoFile)
}

// LoadProjectConfig parses <repoRoot>/prover.yaml if present.
// Returns (nil, nil) if the file does not exist.
func LoadProjectConfig(repoRoot string) (*protocol.ProverProjectConfig, error) {
	path := filepath.Join(repoRoot, ProjectConfigFile)
	raw, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("read %s: %w", path, err)
	}
	var pc protocol.ProverProjectConfig
	if err := yaml.Unmarshal(raw, &pc); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	return &pc, nil
}

func randomHex(nBytes int) (string, error) {
	buf := make([]byte, nBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", fmt.Errorf("generate random bytes: %w", err)
	}
	return hex.EncodeToString(buf), nil
}
