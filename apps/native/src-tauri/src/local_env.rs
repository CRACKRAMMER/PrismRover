use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolProbe {
    pub installed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_hint: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub install_cmd: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRepoCandidate {
    pub name: string_alias::Str,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
}

mod string_alias {
    pub type Str = String;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalDaemonStatus {
    pub binary_found: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binary_path: Option<String>,
    pub running: bool,
    pub remote_enabled: bool,
    pub mode: String, // "off" | "local_loopback" | "remote"
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub listen_addr: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalEnvReport {
    pub platform: String,
    pub supports_local: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub home_dir: Option<String>,
    pub git: ToolProbe,
    pub codex: ToolProbe,
    pub claude: ToolProbe,
    pub daemon: LocalDaemonStatus,
    pub detected_repos: Vec<LocalRepoCandidate>,
    pub recommendation_codes: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonRuntimeJson {
    #[serde(default)]
    pid: u32,
    #[serde(default)]
    listen_addr: String,
    #[serde(default)]
    local_http_url: String,
    #[serde(default)]
    auth_token: String,
    #[serde(default)]
    direct_only: bool,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct ManagedChild {
    child: std::process::Child,
    remote_enabled: bool,
    local_url: Option<String>,
    auth_token: Option<String>,
    listen_addr: Option<String>,
}

pub struct LocalDaemonController {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    inner: Mutex<Option<ManagedChild>>,
    #[cfg(any(target_os = "android", target_os = "ios"))]
    _phantom: Mutex<()>,
}

impl Default for LocalDaemonController {
    fn default() -> Self {
        Self::new()
    }
}

impl LocalDaemonController {
    pub fn new() -> Self {
        Self {
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            inner: Mutex::new(None),
            #[cfg(any(target_os = "android", target_os = "ios"))]
            _phantom: Mutex::new(()),
        }
    }

    pub fn probe_env(&self) -> LocalEnvReport {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let empty = ToolProbe {
                installed: false,
                path: None,
                version: None,
                configured: false,
                auth_hint: None,
                install_cmd: None,
            };
            LocalEnvReport {
                platform: std::env::consts::OS.to_string(),
                supports_local: false,
                home_dir: None,
                git: empty.clone(),
                codex: empty.clone(),
                claude: empty,
                daemon: LocalDaemonStatus {
                    binary_found: false,
                    binary_path: None,
                    running: false,
                    remote_enabled: false,
                    mode: "off".to_string(),
                    local_url: None,
                    auth_token: None,
                    listen_addr: None,
                },
                detected_repos: Vec::new(),
                recommendation_codes: vec!["mobile_connect_remote".to_string()],
            }
        }

        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let home = home_dir();
            let git = probe_git();
            let codex = probe_codex(home.as_deref());
            let claude = probe_claude(home.as_deref());
            let daemon = self.status();
            let detected_repos = discover_local_git_repos(home.as_deref(), 12);

            let mut recs = Vec::new();
            if !git.installed {
                recs.push("install_git".to_string());
            }
            if !codex.installed && !claude.installed {
                recs.push("install_agent_cli_or_api".to_string());
            } else {
                if codex.installed && !codex.configured {
                    recs.push("login_codex".to_string());
                }
                if claude.installed && !claude.configured {
                    recs.push("login_claude".to_string());
                }
            }
            if !daemon.binary_found && !daemon.running {
                recs.push("install_proverd".to_string());
            }
            if recs.is_empty() {
                recs.push("ready_local".to_string());
            }

            LocalEnvReport {
                platform: std::env::consts::OS.to_string(),
                supports_local: true,
                home_dir: home.map(|p| p.to_string_lossy().to_string()),
                git,
                codex,
                claude,
                daemon,
                detected_repos,
                recommendation_codes: recs,
            }
        }
    }

    pub fn status(&self) -> LocalDaemonStatus {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            LocalDaemonStatus {
                binary_found: false,
                binary_path: None,
                running: false,
                remote_enabled: false,
                mode: "off".to_string(),
                local_url: None,
                auth_token: None,
                listen_addr: None,
            }
        }

        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let bin = find_proverd_binary();
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mc) = guard.as_mut() {
                match mc.child.try_wait() {
                    Ok(None) => {
                        return LocalDaemonStatus {
                            binary_found: bin.is_some(),
                            binary_path: bin.map(|p| p.to_string_lossy().to_string()),
                            running: true,
                            remote_enabled: mc.remote_enabled,
                            mode: if mc.remote_enabled {
                                "remote".to_string()
                            } else {
                                "local_loopback".to_string()
                            },
                            local_url: mc.local_url.clone(),
                            auth_token: mc.auth_token.clone(),
                            listen_addr: mc.listen_addr.clone(),
                        };
                    }
                    _ => {
                        *guard = None;
                    }
                }
            }
            drop(guard);

            // Detect externally launched proverd via daemon.json if reachable.
            if let Some(rt) = read_live_daemon_json() {
                let remote = !is_loopback_listen(&rt.listen_addr) || !rt.direct_only;
                return LocalDaemonStatus {
                    binary_found: bin.is_some(),
                    binary_path: bin.map(|p| p.to_string_lossy().to_string()),
                    running: true,
                    remote_enabled: remote,
                    mode: if remote {
                        "remote".to_string()
                    } else {
                        "local_loopback".to_string()
                    },
                    local_url: non_empty(rt.local_http_url),
                    auth_token: non_empty(rt.auth_token),
                    listen_addr: non_empty(rt.listen_addr),
                };
            }

            LocalDaemonStatus {
                binary_found: bin.is_some(),
                binary_path: bin.map(|p| p.to_string_lossy().to_string()),
                running: false,
                remote_enabled: false,
                mode: "off".to_string(),
                local_url: None,
                auth_token: None,
                listen_addr: None,
            }
        }
    }

    pub fn start_engine(
        &self,
        remote_enabled: bool,
        coord_url: Option<String>,
    ) -> Result<LocalDaemonStatus, String> {
        #[cfg(any(target_os = "android", target_os = "ios"))]
        {
            let _ = (remote_enabled, coord_url);
            Err("Local proverd engine is only supported on desktop platforms".to_string())
        }

        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            // Reuse existing matching engine when already running.
            let current = self.status();
            if current.running && current.remote_enabled == remote_enabled {
                return Ok(current);
            }

            // Stop previously managed child before switching between local_loopback and remote.
            self.stop_engine()?;

            let bin = find_proverd_binary().ok_or_else(|| {
                "proverd binary not found in PATH, ~/.prover/bin/proverd, or alongside the app"
                    .to_string()
            })?;

            let args = build_proverd_args(remote_enabled, coord_url.as_deref());
            let prev_mtime = daemon_json_mtime();

            let mut cmd = std::process::Command::new(&bin);
            cmd.args(&args)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());

            let child = cmd
                .spawn()
                .map_err(|e| format!("spawn {}: {e}", bin.display()))?;
            let pid = child.id();

            // Wait up to 4.5s for daemon.json to reflect the new PID / live port.
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(4500);
            let mut resolved: Option<DaemonRuntimeJson> = None;
            while std::time::Instant::now() < deadline {
                if let Some(rt) = read_live_daemon_json() {
                    if rt.pid == pid || daemon_json_mtime() != prev_mtime {
                        resolved = Some(rt);
                        break;
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(120));
            }

            let local_url = resolved
                .as_ref()
                .and_then(|r| non_empty(r.local_http_url.clone()))
                .or_else(|| Some("http://127.0.0.1:7420".to_string()));
            let auth_token = resolved
                .as_ref()
                .and_then(|r| non_empty(r.auth_token.clone()));
            let listen_addr = resolved
                .as_ref()
                .and_then(|r| non_empty(r.listen_addr.clone()));

            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(ManagedChild {
                child,
                remote_enabled,
                local_url: local_url.clone(),
                auth_token: auth_token.clone(),
                listen_addr: listen_addr.clone(),
            });
            drop(guard);

            Ok(LocalDaemonStatus {
                binary_found: true,
                binary_path: Some(bin.to_string_lossy().to_string()),
                running: true,
                remote_enabled,
                mode: if remote_enabled {
                    "remote".to_string()
                } else {
                    "local_loopback".to_string()
                },
                local_url,
                auth_token,
                listen_addr,
            })
        }
    }

    pub fn stop_engine(&self) -> Result<(), String> {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mut mc) = guard.take() {
                let _ = mc.child.kill();
                let _ = mc.child.wait();
            }
        }
        Ok(())
    }

    /// Terminates loopback-only local engine on desktop app exit so no background
    /// process lingers when Remote Control is OFF.
    pub fn shutdown_if_local_only(&self) {
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        {
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mc) = guard.as_ref() {
                if !mc.remote_enabled {
                    if let Some(mut owned) = guard.take() {
                        let _ = owned.child.kill();
                        let _ = owned.child.wait();
                    }
                }
            }
        }
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn pick_local_folder() -> Result<Option<String>, String> {
    #[cfg(target_os = "linux")]
    {
        if let Some(kdialog) = which_binary("kdialog") {
            let out = std::process::Command::new(kdialog)
                .args(["--getexistingdirectory", &home_dir().map(|p| p.to_string_lossy().to_string()).unwrap_or_else(|| ".".to_string())])
                .output()
                .map_err(|e| e.to_string())?;
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                return Ok(if s.is_empty() { None } else { Some(s) });
            }
            return Ok(None);
        }
        if let Some(zenity) = which_binary("zenity") {
            let out = std::process::Command::new(zenity)
                .args(["--file-selection", "--directory", "--title=Select Local Repository"])
                .output()
                .map_err(|e| e.to_string())?;
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                return Ok(if s.is_empty() { None } else { Some(s) });
            }
            return Ok(None);
        }
        Ok(None)
    }
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("osascript")
            .args(["-e", "POSIX path of (choose folder with prompt \"Select Local Repository\")"])
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            return Ok(if s.is_empty() { None } else { Some(s) });
        }
        Ok(None)
    }
    #[cfg(target_os = "windows")]
    {
        let script = "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; if ($d.ShowDialog() -eq 'OK') { Write-Output $d.SelectedPath }";
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-Command", script])
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            return Ok(if s.is_empty() { None } else { Some(s) });
        }
        Ok(None)
    }
}

#[cfg(any(target_os = "android", target_os = "ios"))]
pub fn pick_local_folder() -> Result<Option<String>, String> {
    Ok(None)
}

pub fn build_proverd_args(remote_enabled: bool, coord_url: Option<&str>) -> Vec<String> {
    if !remote_enabled {
        return vec![
            "--direct-only".to_string(),
            "--listen".to_string(),
            "127.0.0.1:0".to_string(),
            "--no-auth".to_string(),
        ];
    }
    let mut args = vec!["--bind".to_string(), "auto".to_string(), "--tls".to_string()];
    if let Some(url) = coord_url.map(str::trim).filter(|s| !s.is_empty()) {
        args.push("--coord".to_string());
        args.push(url.to_string());
    } else {
        args.push("--direct-only".to_string());
    }
    args
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn non_empty(s: String) -> Option<String> {
    let t = s.trim();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn is_loopback_listen(addr: &str) -> bool {
    addr.starts_with("127.0.0.1:") || addr.starts_with("[::1]:") || addr.starts_with("localhost:")
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn home_dir() -> Option<PathBuf> {
    directories::UserDirs::new().map(|u| u.home_dir().to_path_buf())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn which_binary(name: &str) -> Option<PathBuf> {
    let path_var = std::env::var_os("PATH")?;
    #[cfg(target_os = "windows")]
    let candidates = [format!("{name}.exe"), format!("{name}.cmd"), name.to_string()];
    #[cfg(not(target_os = "windows"))]
    let candidates = [name.to_string()];

    for dir in std::env::split_paths(&path_var) {
        for cand in &candidates {
            let full = dir.join(cand);
            if full.is_file() {
                return Some(full);
            }
        }
    }
    None
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn find_proverd_binary() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let names = ["proverd.exe", "proverd-windows-amd64.exe"];
    #[cfg(not(target_os = "windows"))]
    let names = ["proverd", "proverd-0.2.0-linux-amd64", "proverd-linux-amd64"];

    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Some(appimage) = std::env::var_os("APPIMAGE") {
        if let Some(dir) = PathBuf::from(appimage).parent() {
            search_dirs.push(dir.to_path_buf());
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            search_dirs.push(dir.to_path_buf());
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        search_dirs.push(cwd.clone());
        search_dirs.push(cwd.join("releases"));
    }
    for dir in search_dirs {
        for n in names {
            let p = dir.join(n);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    if let Some(home) = home_dir() {
        let p = home.join(".prover").join("bin").join(if cfg!(windows) { "proverd.exe" } else { "proverd" });
        if p.is_file() {
            return Some(p);
        }
        let go_bin = home.join(".local").join("share").join("go").join("bin").join("proverd");
        if go_bin.is_file() {
            return Some(go_bin);
        }
    }
    which_binary("proverd")
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn command_version(bin: &Path, arg: &str) -> Option<String> {
    let out = std::process::Command::new(bin)
        .arg(arg)
        .stdin(std::process::Stdio::null())
        .output()
        .ok()?;
    let combined = if out.stdout.is_empty() {
        String::from_utf8_lossy(&out.stderr).to_string()
    } else {
        String::from_utf8_lossy(&out.stdout).to_string()
    };
    combined
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|s| s.chars().take(64).collect())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn probe_git() -> ToolProbe {
    let path = which_binary("git");
    let version = path.as_deref().and_then(|p| command_version(p, "--version"));
    ToolProbe {
        installed: path.is_some(),
        path: path.map(|p| p.to_string_lossy().to_string()),
        version,
        configured: true,
        auth_hint: None,
        install_cmd: Some("https://git-scm.com/downloads".to_string()),
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn probe_codex(home: Option<&Path>) -> ToolProbe {
    let path = which_binary("codex");
    let version = path.as_deref().and_then(|p| command_version(p, "--version"));
    let has_env = std::env::var("OPENAI_API_KEY")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let has_auth = home
        .map(|h| h.join(".codex").join("auth.json").is_file() || h.join(".codex").join("config.toml").is_file())
        .unwrap_or(false);
    let configured = has_env || has_auth;
    ToolProbe {
        installed: path.is_some(),
        path: path.map(|p| p.to_string_lossy().to_string()),
        version,
        configured,
        auth_hint: if configured {
            Some(if has_auth { "~/.codex" } else { "OPENAI_API_KEY" }.to_string())
        } else {
            Some("codex login".to_string())
        },
        install_cmd: Some("npm i -g @openai/codex".to_string()),
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn probe_claude(home: Option<&Path>) -> ToolProbe {
    let path = which_binary("claude");
    let version = path.as_deref().and_then(|p| command_version(p, "--version"));
    let has_env = std::env::var("ANTHROPIC_API_KEY")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let has_auth = home
        .map(|h| {
            h.join(".claude").join(".credentials.json").is_file()
                || h.join(".claude.json").is_file()
                || h.join(".claude").join("settings.json").is_file()
        })
        .unwrap_or(false);
    let configured = has_env || has_auth;
    ToolProbe {
        installed: path.is_some(),
        path: path.map(|p| p.to_string_lossy().to_string()),
        version,
        configured,
        auth_hint: if configured {
            Some(if has_auth { "~/.claude" } else { "ANTHROPIC_API_KEY" }.to_string())
        } else {
            Some("claude login".to_string())
        },
        install_cmd: Some("npm i -g @anthropic-ai/claude-code".to_string()),
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn daemon_json_candidates() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(home) = home_dir() {
        paths.push(home.join(".local").join("share").join("prism-rover").join("daemon.json"));
        paths.push(home.join(".config").join("prism-rover").join("daemon.json"));
        paths.push(home.join("Library").join("Application Support").join("prism-rover").join("daemon.json"));
    }
    if let Ok(xdg) = std::env::var("XDG_DATA_HOME") {
        paths.push(PathBuf::from(xdg).join("prism-rover").join("daemon.json"));
    }
    paths
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn daemon_json_mtime() -> Option<std::time::SystemTime> {
    for p in daemon_json_candidates() {
        if let Ok(meta) = std::fs::metadata(&p) {
            if let Ok(mt) = meta.modified() {
                return Some(mt);
            }
        }
    }
    None
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn read_live_daemon_json() -> Option<DaemonRuntimeJson> {
    for p in daemon_json_candidates() {
        let Ok(raw) = std::fs::read_to_string(&p) else {
            continue;
        };
        let Ok(rt) = serde_json::from_str::<DaemonRuntimeJson>(&raw) else {
            continue;
        };
        if !rt.listen_addr.is_empty() && tcp_port_open(&rt.listen_addr) {
            return Some(rt);
        }
    }
    if tcp_port_open("127.0.0.1:7420") {
        return Some(DaemonRuntimeJson {
            pid: 0,
            listen_addr: "127.0.0.1:7420".to_string(),
            local_http_url: "http://127.0.0.1:7420".to_string(),
            auth_token: String::new(),
            direct_only: true,
        });
    }
    None
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn tcp_port_open(addr: &str) -> bool {
    use std::net::{TcpStream, ToSocketAddrs};
    let Ok(mut addrs) = addr.to_socket_addrs() else {
        return false;
    };
    let Some(sock) = addrs.next() else {
        return false;
    };
    TcpStream::connect_timeout(&sock, std::time::Duration::from_millis(160)).is_ok()
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn discover_local_git_repos(home: Option<&Path>, limit: usize) -> Vec<LocalRepoCandidate> {
    let mut roots = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        roots.push(cwd);
    }
    if let Some(h) = home {
        for sub in ["Documents/Code", "Code", "Projects", "Developer", "workspace", "src"] {
            let p = h.join(sub);
            if p.is_dir() {
                roots.push(p);
            }
        }
    }

    let mut seen = std::collections::HashSet::new();
    let mut found = Vec::new();
    for root in roots {
        if found.len() >= limit {
            break;
        }
        check_git_dir(&root, &mut seen, &mut found, limit);
        if let Ok(entries) = std::fs::read_dir(&root) {
            for ent in entries.flatten() {
                if found.len() >= limit {
                    break;
                }
                let p = ent.path();
                if p.is_dir() {
                    check_git_dir(&p, &mut seen, &mut found, limit);
                }
            }
        }
    }
    found
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn check_git_dir(
    dir: &Path,
    seen: &mut std::collections::HashSet<PathBuf>,
    found: &mut Vec<LocalRepoCandidate>,
    limit: usize,
) {
    if found.len() >= limit || !dir.join(".git").exists() {
        return;
    }
    let canon = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    if !seen.insert(canon.clone()) {
        return;
    }
    let name = canon
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| "repo".to_string());
    let branch = read_git_head_branch(&canon);
    found.push(LocalRepoCandidate {
        name,
        path: canon.to_string_lossy().to_string(),
        branch,
    });
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn read_git_head_branch(repo: &Path) -> Option<String> {
    let head = std::fs::read_to_string(repo.join(".git").join("HEAD")).ok()?;
    let trimmed = head.trim();
    if let Some(r) = trimmed.strip_prefix("ref: refs/heads/") {
        Some(r.to_string())
    } else if !trimmed.is_empty() {
        Some(trimmed.chars().take(8).collect())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proverd_launch_args_enforce_loopback_when_remote_off() {
        let local = build_proverd_args(false, Some("https://coord.example.com"));
        assert!(local.contains(&"--direct-only".to_string()));
        assert!(local.contains(&"127.0.0.1:0".to_string()));
        assert!(!local.contains(&"--coord".to_string()));

        let remote_with_coord = build_proverd_args(true, Some("https://coord.example.com"));
        assert!(remote_with_coord.contains(&"--bind".to_string()));
        assert!(remote_with_coord.contains(&"--tls".to_string()));
        assert!(remote_with_coord.contains(&"--coord".to_string()));
        assert!(remote_with_coord.contains(&"https://coord.example.com".to_string()));

        let remote_direct = build_proverd_args(true, None);
        assert!(remote_direct.contains(&"--bind".to_string()));
        assert!(remote_direct.contains(&"--direct-only".to_string()));
    }

    #[test]
    fn probe_env_reports_platform_and_git_status() {
        let ctrl = LocalDaemonController::new();
        let report = ctrl.probe_env();
        assert!(!report.platform.is_empty());
        assert!(!report.recommendation_codes.is_empty());
    }
}
