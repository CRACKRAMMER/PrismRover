package agent

import "slices"

// Only built-in launchers have a known flag contract. A missing setting
// deliberately leaves the user's own CLI configuration untouched.
func providerEfforts(cfg ProviderConfig) []string {
	switch cfg.Name {
	case "codex":
		if cfg.Protocol == ProtocolCLI && cfg.Command == "codex" {
			return []string{"low", "medium", "high", "xhigh"}
		}
	case "claude_code":
		if cfg.Protocol == ProtocolCLI && cfg.Command == "claude" {
			return []string{"low", "medium", "high", "xhigh", "max"}
		}
	case "pi":
		if cfg.Protocol == ProtocolPi && cfg.Command == "pi" {
			return []string{"off", "minimal", "low", "medium", "high", "xhigh", "max"}
		}
	}
	return nil
}

func apiEfforts(protocol string) []string {
	if protocol == APIProtocolOpenAICompat {
		return []string{"low", "medium", "high"}
	}
	return nil
}

func (m *Manager) validateEffort(cfg ProviderConfig, model, profile, effort string) error {
	if effort == "" {
		return nil
	}
	levels := providerEfforts(cfg)
	if cfg.Name == "codex" && levels != nil && model != "" {
		_, byModel := codexModels()
		if custom, ok := byModel[model]; ok {
			levels = custom
		}
	}
	if cfg.Protocol == ProtocolAPI && profile != "" {
		if p, ok := m.profiles.getRaw(profile); ok {
			levels = apiEfforts(p.Protocol)
		}
	}
	if !slices.Contains(levels, effort) {
		return invalidf("unsupported reasoning effort %q for %s/%s", effort, cfg.Name, model)
	}
	return nil
}

func effortArgs(provider, effort string) []string {
	if effort == "" {
		return nil
	}
	switch provider {
	case "codex":
		return []string{"-c", `model_reasoning_effort="` + effort + `"`}
	case "claude_code":
		return []string{"--effort", effort}
	case "pi":
		return []string{"--thinking", effort}
	}
	return nil
}
