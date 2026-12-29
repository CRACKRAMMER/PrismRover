//! Complete OpenSSH `~/.ssh/config` parser supporting `Host`, `Match all`,
//! `Include` (with glob & recursion guard), wildcards (`*`, `?`, `!negation`),
//! `ProxyJump`, `IdentityFile`, `ControlMaster`, `StrictHostKeyChecking`, and
//! `UserKnownHostsFile` using OpenSSH's "first obtained value wins" semantics.

use rover_protocol::SshTargetConfig;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

pub const CONFIG_TARGET_ID_PREFIX: &str = "sshcfg_";
const MAX_INCLUDE_DEPTH: usize = 16;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct HostConfig {
    pub alias: String,
    pub hostname: String,
    pub user: String,
    pub port: u16,
    pub identity_files: Vec<String>,
    pub proxy_jump: String,
    pub control_master: String,
    pub strict_host_key_checking: String,
    pub user_known_hosts_files: Vec<String>,
    pub explicit: bool,
}

impl HostConfig {
    pub fn control_master_enabled(&self) -> bool {
        matches!(
            self.control_master.to_ascii_lowercase().as_str(),
            "yes" | "auto" | "autoask" | "ask"
        )
    }

    pub fn address(&self) -> String {
        let host = if self.hostname.is_empty() {
            &self.alias
        } else {
            &self.hostname
        };
        let port = if self.port == 0 { 22 } else { self.port };
        if host.contains(':') && !host.starts_with('[') {
            format!("[{host}]:{port}")
        } else {
            format!("{host}:{port}")
        }
    }

    pub fn to_target_config(&self) -> SshTargetConfig {
        let host = if self.hostname.is_empty() {
            self.alias.clone()
        } else {
            self.hostname.clone()
        };
        SshTargetConfig {
            id: format!("{CONFIG_TARGET_ID_PREFIX}{}", self.alias),
            name: self.alias.clone(),
            host: self.alias.clone(),
            hostname: host,
            user: self.user.clone(),
            port: if self.port == 0 { 22 } else { self.port as i32 },
            identity_file: self.identity_files.first().cloned().unwrap_or_default(),
            proxy_jump: self.proxy_jump.clone(),
            control_master: self.control_master_enabled(),
            auto_bootstrap: true,
            remote_bin_path: "~/.prover/bin/proverd".to_string(),
            source: "ssh_config".to_string(),
            status: "offline".to_string(),
            ..Default::default()
        }
    }
}

#[derive(Debug, Clone)]
struct ConfigEntry {
    key: String,
    value: String,
    args: Vec<String>,
}

#[derive(Debug, Clone)]
struct HostBlock {
    patterns: Vec<String>,
    is_match: bool,
    match_all: bool,
    entries: Vec<ConfigEntry>,
}

impl HostBlock {
    fn matches(&self, alias: &str) -> bool {
        if self.is_match {
            return self.match_all;
        }
        match_host_patterns(&self.patterns, alias)
    }
}

#[derive(Debug, Clone, Default)]
pub struct SshConfig {
    blocks: Vec<HostBlock>,
    home_dir: PathBuf,
    ssh_dir: PathBuf,
}

pub fn default_ssh_config_path() -> Option<PathBuf> {
    home_dir().map(|h| h.join(".ssh").join("config"))
}

pub fn parse_ssh_config_file(path: &Path) -> Result<SshConfig, String> {
    let home = home_dir().unwrap_or_default();
    let expanded = expand_tilde(&path.to_string_lossy(), &home);
    let ssh_dir = expanded
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join(".ssh"));
    let mut cfg = SshConfig {
        blocks: vec![HostBlock {
            patterns: vec!["*".to_string()],
            is_match: false,
            match_all: false,
            entries: Vec::new(),
        }],
        home_dir: home,
        ssh_dir,
    };
    let raw = match std::fs::read_to_string(&expanded) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(cfg),
        Err(e) => return Err(format!("read ssh config {}: {e}", expanded.display())),
    };
    cfg.parse_str(&raw, &expanded.to_string_lossy(), 0, 0)?;
    Ok(cfg)
}

pub fn parse_ssh_config(raw: &str, ssh_dir: Option<&Path>) -> Result<SshConfig, String> {
    let home = home_dir().unwrap_or_default();
    let dir = ssh_dir
        .map(Path::to_path_buf)
        .unwrap_or_else(|| home.join(".ssh"));
    let mut cfg = SshConfig {
        blocks: vec![HostBlock {
            patterns: vec!["*".to_string()],
            is_match: false,
            match_all: false,
            entries: Vec::new(),
        }],
        home_dir: home,
        ssh_dir: dir,
    };
    cfg.parse_str(raw, "<config>", 0, 0)?;
    Ok(cfg)
}

impl SshConfig {
    fn parse_str(
        &mut self,
        raw: &str,
        source: &str,
        mut cur_idx: usize,
        depth: usize,
    ) -> Result<(), String> {
        if depth > MAX_INCLUDE_DEPTH {
            return Err(format!("ssh config {source}: Include nested too deeply"));
        }
        for (idx, line) in raw.lines().enumerate() {
            let line_no = idx + 1;
            let (key, args) = tokenize_config_line(line)
                .map_err(|e| format!("ssh config {source}:{line_no}: {e}"))?;
            if key.is_empty() {
                continue;
            }
            match key.as_str() {
                "host" => {
                    if args.is_empty() {
                        return Err(format!(
                            "ssh config {source}:{line_no}: Host requires at least one pattern"
                        ));
                    }
                    self.blocks.push(HostBlock {
                        patterns: args,
                        is_match: false,
                        match_all: false,
                        entries: Vec::new(),
                    });
                    cur_idx = self.blocks.len() - 1;
                }
                "match" => {
                    let match_all = args.len() == 1 && args[0].eq_ignore_ascii_case("all");
                    self.blocks.push(HostBlock {
                        patterns: Vec::new(),
                        is_match: true,
                        match_all,
                        entries: Vec::new(),
                    });
                    cur_idx = self.blocks.len() - 1;
                }
                "include" => {
                    for pattern in args {
                        self.include_pattern(&pattern, cur_idx, depth)?;
                    }
                }
                _ => {
                    let value = args.join(" ");
                    self.blocks[cur_idx].entries.push(ConfigEntry { key, value, args });
                }
            }
        }
        Ok(())
    }

    fn include_pattern(
        &mut self,
        pattern: &str,
        cur_idx: usize,
        depth: usize,
    ) -> Result<(), String> {
        let mut p = expand_tilde(pattern, &self.home_dir);
        if !p.is_absolute() {
            p = self.ssh_dir.join(p);
        }
        let matches = expand_simple_glob(&p);
        for m in matches {
            if !m.is_file() {
                continue;
            }
            if let Ok(raw) = std::fs::read_to_string(&m) {
                self.parse_str(&raw, &m.to_string_lossy(), cur_idx, depth + 1)?;
            }
        }
        Ok(())
    }

    pub fn resolve(&self, alias: &str) -> HostConfig {
        let mut hc = HostConfig {
            alias: alias.to_string(),
            ..Default::default()
        };
        let mut seen: HashSet<String> = HashSet::new();
        for b in &self.blocks {
            if !b.matches(alias) {
                continue;
            }
            if !b.is_match && block_explicitly_names(b, alias) {
                hc.explicit = true;
            }
            for e in &b.entries {
                if e.key == "identityfile" {
                    for a in &e.args {
                        let exp = expand_tilde(a, &self.home_dir).to_string_lossy().into_owned();
                        if !hc.identity_files.contains(&exp) {
                            hc.identity_files.push(exp);
                        }
                    }
                    continue;
                }
                if e.key == "userknownhostsfile" {
                    if seen.insert(e.key.clone()) {
                        for a in &e.args {
                            hc.user_known_hosts_files.push(
                                expand_tilde(a, &self.home_dir)
                                    .to_string_lossy()
                                    .into_owned(),
                            );
                        }
                    }
                    continue;
                }
                if !seen.insert(e.key.clone()) {
                    continue;
                }
                match e.key.as_str() {
                    "hostname" => hc.hostname = e.value.clone(),
                    "user" => hc.user = e.value.clone(),
                    "port" => {
                        if let Ok(p) = e.value.parse::<u16>() {
                            hc.port = p;
                        }
                    }
                    "proxyjump" => {
                        if !e.value.eq_ignore_ascii_case("none") {
                            hc.proxy_jump = e.value.clone();
                        }
                    }
                    "controlmaster" => hc.control_master = e.value.clone(),
                    "stricthostkeychecking" => hc.strict_host_key_checking = e.value.clone(),
                    _ => {}
                }
            }
        }
        if hc.port == 0 {
            hc.port = 22;
        }
        if hc.user.is_empty() {
            hc.user = std::env::var("USER")
                .or_else(|_| std::env::var("USERNAME"))
                .unwrap_or_else(|_| "root".to_string());
        }
        hc
    }

    pub fn explicit_hosts(&self) -> Vec<HostConfig> {
        let mut names = Vec::new();
        let mut seen = HashSet::new();
        for b in &self.blocks {
            if b.is_match {
                continue;
            }
            for pat in &b.patterns {
                if pat.starts_with('!') || pat.contains('*') || pat.contains('?') {
                    continue;
                }
                if seen.insert(pat.clone()) {
                    names.push(pat.clone());
                }
            }
        }
        names.into_iter().map(|n| self.resolve(&n)).collect()
    }
}

fn tokenize_config_line(line: &str) -> Result<(String, Vec<String>), String> {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return Ok((String::new(), Vec::new()));
    }
    let Some(idx) = trimmed.find([' ', '\t', '=']) else {
        return Ok((trimmed.to_ascii_lowercase(), Vec::new()));
    };
    let key = trimmed[..idx].to_ascii_lowercase();
    let mut rest = trimmed[idx..].trim_start_matches([' ', '\t']);
    if let Some(after_eq) = rest.strip_prefix('=') {
        rest = after_eq.trim_start_matches([' ', '\t']);
    }

    let mut args = Vec::new();
    let mut cur = String::new();
    let mut in_quote = false;
    let mut has_token = false;
    for ch in rest.chars() {
        match ch {
            '"' => {
                in_quote = !in_quote;
                has_token = true;
            }
            ' ' | '\t' if !in_quote => {
                if has_token {
                    args.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            '#' if !in_quote => break,
            _ => {
                cur.push(ch);
                has_token = true;
            }
        }
    }
    if in_quote {
        return Err("unterminated quote".into());
    }
    if has_token {
        args.push(cur);
    }
    Ok((key, args))
}

fn match_host_patterns(patterns: &[String], alias: &str) -> bool {
    let mut matched = false;
    for pat in patterns {
        if let Some(neg) = pat.strip_prefix('!') {
            if wildcard_match(neg, alias) {
                return false;
            }
        } else if wildcard_match(pat, alias) {
            matched = true;
        }
    }
    matched
}

fn block_explicitly_names(b: &HostBlock, alias: &str) -> bool {
    b.patterns
        .iter()
        .any(|p| !p.starts_with('!') && !p.contains('*') && !p.contains('?') && p == alias)
}

pub(crate) fn wildcard_match(pat: &str, text: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let (mut star_idx, mut match_idx) = (None::<usize>, 0usize);
    while ti < t.len() {
        if pi < p.len() && (p[pi] == '?' || p[pi] == t[ti]) {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star_idx = Some(pi);
            match_idx = ti;
            pi += 1;
        } else if let Some(si) = star_idx {
            pi = si + 1;
            match_idx += 1;
            ti = match_idx;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

fn expand_simple_glob(pattern: &Path) -> Vec<PathBuf> {
    let s = pattern.to_string_lossy();
    if !s.contains('*') && !s.contains('?') {
        return if pattern.exists() {
            vec![pattern.to_path_buf()]
        } else {
            Vec::new()
        };
    }
    let Some(parent) = pattern.parent() else {
        return Vec::new();
    };
    let Some(file_pat) = pattern.file_name().and_then(|n| n.to_str()) else {
        return Vec::new();
    };
    let Ok(rd) = std::fs::read_dir(parent) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = rd
        .flatten()
        .map(|d| d.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| wildcard_match(file_pat, n))
                .unwrap_or(false)
        })
        .collect();
    out.sort();
    out
}

pub(crate) fn expand_tilde(raw: &str, home: &Path) -> PathBuf {
    if let Some(rest) = raw.strip_prefix("~/") {
        home.join(rest)
    } else if raw == "~" {
        home.to_path_buf()
    } else {
        PathBuf::from(raw)
    }
}

pub(crate) fn home_dir() -> Option<PathBuf> {
    if let Ok(h) = std::env::var("HOME") {
        if !h.is_empty() {
            return Some(PathBuf::from(h));
        }
    }
    #[cfg(windows)]
    if let Ok(h) = std::env::var("USERPROFILE") {
        if !h.is_empty() {
            return Some(PathBuf::from(h));
        }
    }
    None
}
