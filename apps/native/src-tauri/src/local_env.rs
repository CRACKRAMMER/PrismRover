use serde::{Deserialize, Serialize};
#[cfg(desktop)]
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
    pub name: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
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
    pub has_local_state: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub home_dir: Option<String>,
    pub git: ToolProbe,
    pub codex: ToolProbe,
    pub claude: ToolProbe,
    #[serde(default)]
    pub additional_agents: Vec<String>,
    pub daemon: LocalDaemonStatus,
    pub detected_repos: Vec<LocalRepoCandidate>,
    pub recommendation_codes: Vec<String>,
}

#[cfg(desktop)]
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonRuntimeJson {
    #[serde(default)]
    desktop_managed: bool,
    #[serde(default)]
    instance_id: String,
    #[serde(default)]
    node_id: String,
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
    #[cfg(desktop)]
    starting: Mutex<()>,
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
            #[cfg(desktop)]
            starting: Mutex::new(()),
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
                has_local_state: false,
                home_dir: None,
                git: empty.clone(),
                codex: empty.clone(),
                claude: empty,
                additional_agents: Vec::new(),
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
            let daemon = self.status();
            let (git, codex, claude, additional_agents, detected_repos, mut recs) =
                if cfg!(product_devtools) {
                    // Probe independently so one unresponsive CLI cannot delay the rest.
                    let (git, codex, claude) = std::thread::scope(|scope| {
                        let git = scope.spawn(probe_git);
                        let codex = scope.spawn(|| probe_codex(home.as_deref()));
                        let claude = probe_claude(home.as_deref());
                        (git.join().unwrap(), codex.join().unwrap(), claude)
                    });
                    // Preflight only. The connected engine owns the actual launch catalog,
                    // including user-defined agents, options, versions and permissions.
                    let additional_agents: Vec<String> = [
                        ("opencode", "OpenCode"),
                        ("agy", "Antigravity"),
                        ("pi", "Pi"),
                    ]
                    .into_iter()
                    .filter(|(bin, _)| which_binary(bin).is_some())
                    .map(|(_, label)| label.to_owned())
                    .collect();

                    let detected_repos = discover_local_git_repos(home.as_deref(), 12);

                    let mut recs = Vec::new();
                    if !git.installed {
                        recs.push("install_git".to_string());
                    }
                    if !codex.installed && !claude.installed && additional_agents.is_empty() {
                        recs.push("install_agent_cli_or_api".to_string());
                    } else {
                        if codex.installed && !codex.configured {
                            recs.push("login_codex".to_string());
                        }
                        if claude.installed && !claude.configured {
                            recs.push("login_claude".to_string());
                        }
                    }
                    (git, codex, claude, additional_agents, detected_repos, recs)
                } else {
                    let empty = || ToolProbe {
                        installed: false,
                        configured: false,
                        path: None,
                        version: None,
                        auth_hint: None,
                        install_cmd: None,
                    };
                    (empty(), empty(), empty(), vec![], vec![], vec![])
                };
            if !daemon.binary_found && !daemon.running {
                recs.push("install_proverd".to_string());
            }
            if recs.is_empty() {
                recs.push("ready_local".to_string());
            }

            LocalEnvReport {
                platform: std::env::consts::OS.to_string(),
                supports_local: true,
                // The runtime file is ephemeral. A clean exit leaves the workspace DB behind.
                has_local_state: daemon_json_candidates()
                    .iter()
                    .any(|file| file.with_file_name("proverd.db").is_file()),
                home_dir: home.map(|p| p.to_string_lossy().to_string()),
                git,
                codex,
                claude,
                additional_agents,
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

    /// Only the sidecar shipped with this desktop may take over a managed
    /// runtime. A PATH installation or user-launched service is never upgraded.
    #[cfg(desktop)]
    pub fn stage_upgrade(&self, node_id: &str) -> Result<(), String> {
        let Some(rt) = read_live_daemon_json() else {
            return Ok(());
        };
        if !rt.desktop_managed || rt.node_id != node_id || rt.instance_id.is_empty() {
            return Ok(());
        }
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let Some(dir) = exe.parent() else {
            return Ok(());
        };
        let bin = dir.join(format!(
            "{}{}",
            env!("PRODUCT_HOST"),
            std::env::consts::EXE_SUFFIX
        ));
        if !bin.is_file() {
            return Ok(());
        }
        let engine = dir.join(format!(
            "{}{}",
            env!("PRODUCT_ENGINE"),
            std::env::consts::EXE_SUFFIX
        ));
        // The session host may be busy. Attach a newer engine independently.
        if engine.is_file() {
            let instance = rt.instance_id.clone();
            let mut worker = std::process::Command::new(engine);
            worker
                .arg(&instance)
                .args(daemon_json_candidates())
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                worker.creation_flags(0x08000000);
            }
            std::thread::spawn(move || {
                for delay in [1, 2, 4, 8] {
                    if worker.status().is_ok_and(|exit| exit.success()) {
                        break;
                    }
                    std::thread::sleep(std::time::Duration::from_secs(delay));
                    if read_live_daemon_json().is_none_or(|r| r.instance_id != instance) {
                        break;
                    }
                }
            });
        }
        let mut cmd = std::process::Command::new(bin);
        cmd.env("PRISM_ROVER_DESKTOP_LAUNCH", "1")
            .args(LOCAL_ARGS)
            .arg("--desktop-upgrade-from")
            .arg(rt.instance_id)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x08000000);
        }
        let mut candidate = cmd.spawn().map_err(|e| e.to_string())?;
        std::thread::spawn(move || {
            let _ = candidate.wait();
        });
        Ok(())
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
            // Multiple async callers can request startup before the first
            // daemon publishes its port. Only the first should spawn a host.
            let _start = self.starting.lock().unwrap_or_else(|e| e.into_inner());
            let current = self.status();
            if current.running {
                return Ok(current);
            }
            let _ = (remote_enabled, coord_url);
            let remote_enabled = false;

            let bin = find_proverd_binary().ok_or_else(|| {
                "proverd binary not found in PATH, ~/.prover/bin/proverd, or alongside the app"
                    .to_string()
            })?;

            let mut cmd = std::process::Command::new(&bin);
            cmd.env("PRISM_ROVER_DESKTOP_LAUNCH", "1")
                .args(LOCAL_ARGS)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());

            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
            }
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("spawn {}: {e}", bin.display()))?;
            let pid = child.id();

            // Wait up to 4.5s for daemon.json to reflect the new PID / live port.
            let deadline = std::time::Instant::now() + std::time::Duration::from_millis(4500);
            let mut resolved: Option<DaemonRuntimeJson> = None;
            while std::time::Instant::now() < deadline {
                if let Some(status) = child.try_wait().map_err(|e| e.to_string())? {
                    return Err(format!("proverd exited before ready ({status})"));
                }
                if let Some(rt) = read_live_daemon_json() {
                    if rt.pid == pid && !rt.local_http_url.is_empty() {
                        resolved = Some(rt);
                        break;
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(120));
            }

            if resolved.is_none() {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Timed out waiting for proverd readiness".into());
            }
            let local_url = resolved
                .as_ref()
                .and_then(|r| non_empty(r.local_http_url.clone()));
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
    let candidates = [
        format!("{name}.exe"),
        format!("{name}.cmd"),
        name.to_string(),
    ];
    #[cfg(not(target_os = "windows"))]
    let candidates = [name.to_string()];

    for dir in std::env::split_paths(&path_var).filter(|dir| dir.is_absolute()) {
        for cand in &candidates {
            let full = dir.join(cand);
            if full.is_file() {
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    if !full
                        .metadata()
                        .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
                    {
                        continue;
                    }
                }
                return Some(full);
            }
        }
    }
    None
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn find_proverd_binary() -> Option<PathBuf> {
    if env!("PRODUCT_ID") != "prism-rover" {
        let exe = std::env::current_exe().ok()?;
        let host = exe.with_file_name(format!(
            "{}{}",
            env!("PRODUCT_HOST"),
            std::env::consts::EXE_SUFFIX
        ));
        return host.is_file().then_some(host);
    }
    #[cfg(target_os = "windows")]
    let names = ["proverd.exe", "proverd-windows-amd64.exe"];
    #[cfg(not(target_os = "windows"))]
    let names = [
        "proverd",
        "proverd-0.2.0-linux-amd64",
        "proverd-linux-amd64",
    ];

    let mut search_dirs: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            search_dirs.push(dir.to_path_buf());
            #[cfg(debug_assertions)]
            search_dirs.push(PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../bin"));
        }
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
        let p = home.join(".prover").join("bin").join(if cfg!(windows) {
            "proverd.exe"
        } else {
            "proverd"
        });
        if p.is_file() {
            return Some(p);
        }
        let go_bin = home
            .join(".local")
            .join("share")
            .join("go")
            .join("bin")
            .join("proverd");
        if go_bin.is_file() {
            return Some(go_bin);
        }
    }
    which_binary("proverd")
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn command_version(bin: &Path, arg: &str) -> Option<String> {
    command_version_with_timeout(bin, arg, std::time::Duration::from_secs(2))
}

#[cfg(desktop)]
fn command_version_with_timeout(
    bin: &Path,
    arg: &str,
    timeout: std::time::Duration,
) -> Option<String> {
    use std::{
        io::{Read, Seek},
        process::{Command, Stdio},
        time::{Duration, Instant},
    };
    // A launcher may outlive the probe through a subprocess inheriting its
    // output handle. Never wait for pipe EOF on the startup path.
    let mut log = tempfile::tempfile().ok()?;
    let mut cmd = Command::new(bin);
    cmd.arg(arg)
        .stdin(Stdio::null())
        .stdout(log.try_clone().ok()?)
        .stderr(log.try_clone().ok()?);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd.spawn().ok()?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    log.rewind().ok()?;
    let mut bytes = Vec::new();
    log.take(4096).read_to_end(&mut bytes).ok()?;
    String::from_utf8_lossy(&bytes)
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(|s| s.chars().take(64).collect())
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn probe_git() -> ToolProbe {
    let path = which_binary("git");
    let version = path
        .as_deref()
        .and_then(|p| command_version(p, "--version"));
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
    let version = path
        .as_deref()
        .and_then(|p| command_version(p, "--version"));
    let has_env = std::env::var("OPENAI_API_KEY")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let has_auth = home
        .map(|h| h.join(".codex").join("auth.json").is_file())
        .unwrap_or(false);
    let configured = has_env || has_auth;
    ToolProbe {
        installed: path.is_some(),
        path: path.map(|p| p.to_string_lossy().to_string()),
        version,
        configured,
        auth_hint: if configured {
            Some(
                if has_auth {
                    "~/.codex"
                } else {
                    "OPENAI_API_KEY"
                }
                .to_string(),
            )
        } else {
            Some("codex login".to_string())
        },
        install_cmd: Some("npm i -g @openai/codex".to_string()),
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn probe_claude(home: Option<&Path>) -> ToolProbe {
    let path = which_binary("claude");
    let version = path
        .as_deref()
        .and_then(|p| command_version(p, "--version"));
    let has_env = std::env::var("ANTHROPIC_API_KEY")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let has_auth = home
        .map(|h| h.join(".claude").join(".credentials.json").is_file())
        .unwrap_or(false);
    let configured = has_env || has_auth;
    ToolProbe {
        installed: path.is_some(),
        path: path.map(|p| p.to_string_lossy().to_string()),
        version,
        configured,
        auth_hint: if configured {
            Some(
                if has_auth {
                    "~/.claude"
                } else {
                    "ANTHROPIC_API_KEY"
                }
                .to_string(),
            )
        } else {
            Some("claude login".to_string())
        },
        install_cmd: Some("npm i -g @anthropic-ai/claude-code".to_string()),
    }
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn daemon_json_candidates() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    if let Some(dir) = std::env::var_os(env!("PRODUCT_DATA_ENV")).filter(|p| !p.is_empty()) {
        return vec![PathBuf::from(dir).join("daemon.json")];
    }
    if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|p| !p.is_empty()) {
        return vec![PathBuf::from(xdg)
            .join(env!("PRODUCT_ID"))
            .join("daemon.json")];
    }
    if let Some(home) = home_dir() {
        paths.push(
            home.join(".local")
                .join("share")
                .join(env!("PRODUCT_ID"))
                .join("daemon.json"),
        );
        paths.push(
            home.join(".config")
                .join(env!("PRODUCT_ID"))
                .join("daemon.json"),
        );
        paths.push(
            home.join("Library")
                .join("Application Support")
                .join(env!("PRODUCT_ID"))
                .join("daemon.json"),
        );
    }
    paths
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
        for sub in [
            "Documents/Code",
            "Code",
            "Projects",
            "Developer",
            "workspace",
            "src",
        ] {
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

#[cfg(any(desktop, test))]
const LOCAL_ARGS: [&str; 3] = ["--direct-only", "--listen", "127.0.0.1:0"];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proverd_launch_args_enforce_loopback_when_remote_off() {
        assert_eq!(LOCAL_ARGS, ["--direct-only", "--listen", "127.0.0.1:0"]);
    }

    #[cfg(all(desktop, unix))]
    #[test]
    fn hanging_version_command_is_reaped_and_failed_probes_have_no_version() {
        use std::time::{Duration, Instant};
        let started = Instant::now();
        let version =
            command_version_with_timeout(Path::new("/bin/sleep"), "10", Duration::from_millis(80));
        assert_eq!(version, None);
        assert!(started.elapsed() < Duration::from_secs(3));
        assert_eq!(command_version(Path::new("/bin/false"), "test"), None);
        assert_eq!(
            command_version(Path::new("/bin/echo"), "v1").as_deref(),
            Some("v1")
        );
    }

    #[test]
    fn probe_env_reports_platform_and_git_status() {
        let ctrl = LocalDaemonController::new();
        let report = ctrl.probe_env();
        assert!(!report.platform.is_empty());
        assert!(!report.recommendation_codes.is_empty());
    }
}
