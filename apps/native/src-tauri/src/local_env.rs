use serde::{Deserialize, Serialize};
#[cfg(desktop)]
use std::path::{Path, PathBuf};
use std::sync::Mutex;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub managed_instance: Option<String>,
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
#[derive(Deserialize)]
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
    auth_disabled: bool,
    #[serde(default)]
    direct_only: bool,
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
struct ManagedChild {
    child: std::process::Child,
    instance: String,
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
                    managed_instance: None,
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
                        let claude = scope.spawn(|| probe_claude(home.as_deref()));
                        (
                            git.join().unwrap_or_default(),
                            codex.join().unwrap_or_default(),
                            claude.join().unwrap_or_default(),
                        )
                    });
                    // Preflight only. The connected engine owns the actual launch catalog,
                    // including user-defined agents, options, versions and permissions.
                    let additional_agents: Vec<String> = [
                        ("opencode", "OpenCode"),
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
                managed_instance: None,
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
                            managed_instance: Some(mc.instance.clone()),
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
                    managed_instance: rt.desktop_managed.then_some(rt.instance_id),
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
                managed_instance: None,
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
            .env("PATH", rover_platform::cli_env::hydrated_path(false))
            .args(LOCAL_ARGS)
            .arg("--desktop-upgrade-from")
            .arg(rt.instance_id)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null());
        if let Some(staged_prover) = stage_persistent_prover_for_appimage(dir) {
            cmd.env("PRISM_ROVER_PROVER_BIN", staged_prover);
        }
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
                .env("PATH", rover_platform::cli_env::hydrated_path(false))
                .args(LOCAL_ARGS)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null());
            if let Some(parent) = bin.parent() {
                if let Some(staged_prover) = stage_persistent_prover_for_appimage(parent) {
                    cmd.env("PRISM_ROVER_PROVER_BIN", staged_prover);
                }
            }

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
                    if rt.desktop_managed && rt.pid == pid && !rt.local_http_url.is_empty() {
                        resolved = Some(rt);
                        break;
                    }
                }
                std::thread::sleep(std::time::Duration::from_millis(120));
            }

            let Some(ready) = resolved else {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Timed out waiting for proverd readiness".into());
            };
            let local_url = non_empty(ready.local_http_url);
            let auth_token = non_empty(ready.auth_token);
            let listen_addr = non_empty(ready.listen_addr);

            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            *guard = Some(ManagedChild {
                child,
                instance: ready.instance_id.clone(),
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
                managed_instance: Some(ready.instance_id),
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

    /// Last resort after an explicit confirmation and failed authenticated
    /// shutdown. An old window must never redirect this action to a new host.
    pub fn force_stop_engine(&self, instance: &str) -> Result<(), String> {
        if instance.trim().is_empty() {
            return Err("missing desktop instance".to_string());
        }
        #[cfg(mobile)]
        return Err("requires desktop".to_string());

        #[cfg(desktop)]
        {
            let _start = self.starting.lock().unwrap_or_else(|e| e.into_inner());
            let mut guard = self.inner.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(mc) = guard.as_mut() {
                if mc.child.try_wait().map_err(|e| e.to_string())?.is_some() {
                    *guard = None;
                } else {
                    if instance != mc.instance {
                        return Err("desktop instance changed".to_string());
                    }
                    // Keep the Child handle until wait completes. No PID
                    // lookup, detached child or signal to a replacement.
                    stop_child(&mut mc.child).map_err(|e| e.to_string())?;
                    *guard = None;
                    return Ok(());
                }
            }
            drop(guard);
            for path in daemon_json_candidates() {
                if let Some(rt) = read_daemon_descriptor(&path) {
                    if !rt.desktop_managed || rt.instance_id != instance {
                        return Err("desktop instance changed".to_string());
                    }
                    return stop_reattached(&path, &rt).map_err(String::from);
                }
            }
            Err("desktop instance could not be verified".to_string())
        }
    }
}

/// On Linux AppImage runs, `/tmp/.mount_*` unmounts when the GUI exits, which would break
/// `prover mcp` if `proverd` stays alive in the background. Mirror sibling `prover` into
/// `<data_dir>/bin/prover` so reverse MCP keeps working across GUI restarts.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn stage_persistent_prover_for_appimage(sidecar_dir: &Path) -> Option<PathBuf> {
    let sidecar_str = sidecar_dir.to_string_lossy();
    let is_appimage = std::env::var_os("APPIMAGE").is_some()
        || sidecar_str.contains("/.mount_")
        || sidecar_str.contains("/appimage");
    if !is_appimage {
        return None;
    }
    let exe_name = format!("prover{}", std::env::consts::EXE_SUFFIX);
    let src = sidecar_dir.join(&exe_name);
    if !src.is_file() {
        return None;
    }
    let data_dir = daemon_json_candidates().into_iter().next()?.parent()?.to_path_buf();
    publish_persistent_prover(&data_dir, &src)
}

#[cfg(desktop)]
fn publish_persistent_prover(data_dir: &Path, src: &Path) -> Option<PathBuf> {
    use rover_crypto::atomic;
    atomic::prepare_private_dir(data_dir).ok()?;
    let bin_dir = data_dir.join("bin");
    atomic::prepare_private_dir(&bin_dir).ok()?;
    let dst = bin_dir.join(src.file_name()?);
    atomic::private_entry_exists(&dst).ok()?;
    let mut tmp = tempfile::NamedTempFile::new_in(&bin_dir).ok()?;
    std::io::copy(&mut std::fs::File::open(src).ok()?, tmp.as_file_mut()).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tmp.as_file().set_permissions(std::fs::Permissions::from_mode(0o700)).ok()?;
    }
    tmp.as_file().sync_all().ok()?;
    tmp.persist(&dst).ok()?;
    Some(dst)
}

#[cfg(all(desktop, any(test, target_os = "linux", target_os = "windows")))]
fn is_host_executable(name: &str) -> bool {
    let expected = format!("{}{}", env!("PRODUCT_HOST"), std::env::consts::EXE_SUFFIX);
    if cfg!(windows) {
        name.eq_ignore_ascii_case(&expected)
    } else {
        name == expected
    }
}

#[cfg(desktop)]
fn stop_child(child: &mut std::process::Child) -> std::io::Result<()> {
    #[cfg(any(target_os="macos",target_os="linux"))]
    {
        use rustix::process::{kill_process, Pid, Signal};
        // The child has not been reaped and the controller holds its mutex.
        // Allow SIGTERM to close PTYs, providers and the runtime record first.
        if kill_process(Pid::from_child(child), Signal::TERM).is_ok() {
            let deadline = std::time::Instant::now() + std::time::Duration::from_secs(1);
            while std::time::Instant::now() < deadline {
                if child.try_wait()?.is_some() {return Ok(());}
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
        }
    }
    child.kill()?;
    child.wait().map(|_| ())
}

#[cfg(desktop)]
fn stop_reattached(path: &Path, expected: &DaemonRuntimeJson) -> Result<(), &'static str> {
    const UNVERIFIED: &str = "desktop instance could not be verified";
    if expected.pid == 0 || expected.pid == std::process::id() || !expected.desktop_managed {
        return Err(UNVERIFIED);
    }
    // Re-check the private, locked descriptor *after* acquiring a stable
    // process handle. Never kill by a PID that can be recycled during I/O.
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    let verify = |exe: &Path| {
        let name = exe.file_name().and_then(|n| n.to_str()).ok_or(UNVERIFIED)?;
        #[cfg(target_os = "linux")]
        let name = name.strip_suffix(" (deleted)").unwrap_or(name);
        if !is_host_executable(name) || !read_daemon_descriptor(path).is_some_and(|live| {
            live.desktop_managed && live.pid == expected.pid && live.instance_id == expected.instance_id
        }) {
            return Err(UNVERIFIED);
        }
        Ok(())
    };
    #[cfg(target_os = "linux")]
    {
        use rustix::event::{poll, PollFd, PollFlags, Timespec};
        use rustix::process::{pidfd_open, pidfd_send_signal, Pid, PidfdFlags, Signal};
        let pid = Pid::from_raw(expected.pid.try_into().map_err(|_| UNVERIFIED)?).ok_or(UNVERIFIED)?;
        let fd = pidfd_open(pid, PidfdFlags::empty()).map_err(|_| UNVERIFIED)?;
        let exe = std::fs::read_link(format!("/proc/{pid}/exe")).map_err(|_| UNVERIFIED)?;
        verify(&exe)?;
        for signal in [Signal::TERM, Signal::KILL] {
            pidfd_send_signal(&fd,signal).map_err(|_| "failed to signal desktop instance")?;
            let mut fds = [PollFd::new(&fd, PollFlags::IN)];
            poll(&mut fds, Some(&Timespec{tv_sec:1, tv_nsec:0})).map_err(|_| UNVERIFIED)?;
            if fds[0].revents().contains(PollFlags::IN) {
                return Ok(());
            }
        }
        Err("desktop instance has not stopped")
    }
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::io::{FromRawHandle, OwnedHandle};
        use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, QueryFullProcessImageNameW, TerminateProcess, WaitForSingleObject,
            PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
        };
        let rights = PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | PROCESS_SYNCHRONIZE;
        // SAFETY: OpenProcess returns either a new handle or null. The owned
        // handle below keeps it valid until all synchronous calls finish.
        let handle = unsafe { OpenProcess(rights,0,expected.pid) };
        if handle.is_null() { return Err(UNVERIFIED); }
        // SAFETY: we hold the only ownership of this non-null handle.
        let _owned = unsafe { OwnedHandle::from_raw_handle(handle) };
        let mut image = vec![0u16; 32768];
        let mut size = image.len() as u32;
        // SAFETY: size specifies the available buffer in WCHAR units.
        if unsafe { QueryFullProcessImageNameW(handle,0,image.as_mut_ptr(),&mut size) } == 0 {
            return Err(UNVERIFIED);
        }
        verify(Path::new(&String::from_utf16_lossy(&image[..size as usize])))?;
        // SAFETY: the open, verified handle refers to exactly one process.
        if unsafe { TerminateProcess(handle,1) != 0 && WaitForSingleObject(handle,2000) == WAIT_OBJECT_0 } {
            Ok(())
        } else {
            Err("desktop instance has not stopped")
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    {
        // Without an owned handle use authenticated engine.quit only.
        let _ = path;
        Err(UNVERIFIED)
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
    if let Some(first_daemon_json) = daemon_json_candidates().first() {
        if let Some(parent) = first_daemon_json.parent() {
            rover_platform::cli_env::init_cache_dir(parent);
        }
    }
    rover_platform::cli_env::resolve_assistant_binary(name, None, false)
        .path
        .map(PathBuf::from)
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
        .env(
            "PATH",
            rover_platform::cli_env::child_path_for_binary(bin.to_str(), false),
        )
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
fn read_daemon_descriptor(path: &Path) -> Option<DaemonRuntimeJson> {
    use rover_crypto::atomic;
    let raw = atomic::read_runtime(path).ok()?;
    let mut rt: DaemonRuntimeJson = serde_json::from_str(&raw).ok()?;
    let mut addr = rt.listen_addr.parse::<std::net::SocketAddr>().ok()?;
    if rt.pid == 0 || addr.port() == 0 || rt.instance_id.is_empty() || rt.node_id.is_empty()
        || rt.auth_token.is_empty() != rt.auth_disabled
    {
        return None;
    }
    let scheme = if rt.local_http_url == format!("http://{addr}") {
        "http"
    } else if rt.local_http_url == format!("https://{addr}") {
        "https"
    } else {
        return None;
    };
    if rt.desktop_managed && (!addr.ip().is_loopback() || rt.auth_disabled || !rt.direct_only || scheme != "http") {
        return None;
    }
    if addr.ip().is_unspecified() {
        addr.set_ip(if addr.is_ipv4() {
            std::net::Ipv4Addr::LOCALHOST.into()
        } else {
            std::net::Ipv6Addr::LOCALHOST.into()
        });
        rt.local_http_url = format!("{scheme}://{addr}");
    }
    if !addr.ip().is_loopback() {
        return None;
    }
    // A stale descriptor and a re-used TCP port do not imply a live daemon.
    let lock = path.with_file_name("engine.lock");
    if !atomic::private_entry_exists(&lock).ok()? {
        return None;
    }
    let handle = atomic::open_private_lock(&lock).ok()?;
    if !matches!(handle.try_lock(), Err(std::fs::TryLockError::WouldBlock)) {
        return None;
    }
    Some(rt)
}

#[cfg(desktop)]
fn read_live_daemon_json() -> Option<DaemonRuntimeJson> {
    daemon_json_candidates().into_iter().find_map(|p| {
        let rt = read_daemon_descriptor(&p)?;
        let addr = rt.local_http_url.split_once("://")?.1.parse().ok()?;
        std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_millis(160)).ok()?;
        Some(rt)
    })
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
        // Warm up the one-time login-shell PATH hydration cache outside the
        // child-reaping deadline so slow user rc files never flake this test.
        let _ = rover_platform::cli_env::child_path_for_binary(Some("/bin/sleep"), false);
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

    #[cfg(all(desktop, unix))]
    #[test]
    fn stale_force_stop_preserves_the_active_child_and_waits_for_verified_shutdown() {
        let dir = tempfile::tempdir().unwrap();
        let mut child = std::process::Command::new("/bin/sh")
            .env_clear().current_dir(dir.path())
            .args(["-c", "trap 'echo stopped > stopped; exit 0' TERM; echo ready; i=0; while [ $i -lt 100 ]; do i=$((i+1)); /bin/sleep 0.05; done"])
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::piped()).spawn().unwrap();
        use std::io::BufRead;
        let mut ready = String::new();
        std::io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut ready).unwrap();
        let ctl = LocalDaemonController::new();
        *ctl.inner.lock().unwrap() = Some(ManagedChild{
            child,instance:"new".into(),remote_enabled:false,local_url:None,auth_token:None,listen_addr:None,
        });
        let rejected = ["", "old"].map(|id| ctl.force_stop_engine(id).is_err());
        let alive = ctl.inner.lock().unwrap().as_mut().is_some_and(|mc| matches!(mc.child.try_wait(), Ok(None)));
        let result = alive.then(|| ctl.force_stop_engine("new"));
        if let Some(mut mc) = ctl.inner.lock().unwrap().take() {
            let _ = mc.child.kill();
            let _ = mc.child.wait();
        }
        assert_eq!(ready.trim(),"ready");
        assert_eq!(rejected, [true,true]);
        assert!(alive);
        result.unwrap().unwrap();
        assert!(dir.path().join("stopped").is_file());
    }

    #[cfg(desktop)]
    #[test]
    fn discovery_needs_live_lock_local_endpoint_and_exact_host_name() {
        use rover_crypto::atomic;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("daemon.json");
        let record = serde_json::json!({
            "pid": 42, "instanceId": "id", "nodeId": "node", "listenAddr": "127.0.0.1:40001",
            "localHttpUrl": "http://127.0.0.1:40001", "authToken": "fixture",
            "desktopManaged":true, "directOnly":true, "authDisabled":false
        });
        atomic::replace_private(&path, record.to_string().as_bytes()).unwrap();
        assert!(read_daemon_descriptor(&path).is_none());
        let lock = atomic::open_private_lock(&dir.path().join("engine.lock")).unwrap();
        lock.lock().unwrap();
        assert!(read_daemon_descriptor(&path).is_some());
        for (field, bad) in [
            ("localHttpUrl", "http://127.0.0.1:40002"),
            ("localHttpUrl", "http://127.0.0.1:40001/redirect"),
            ("localHttpUrl", "http://other.invalid"),
            ("listenAddr", "localhost:40001"),
            ("instanceId", ""),
            ("authToken", ""),
        ] {
            let mut copy = record.clone();
            copy[field] = bad.into();
            atomic::replace_private(&path, copy.to_string().as_bytes()).unwrap();
            assert!(read_daemon_descriptor(&path).is_none());
        }
        let mut lan = record.clone();
        lan["listenAddr"] = "192.0.2.10:40001".into();
        lan["localHttpUrl"] = "http://192.0.2.10:40001".into();
        atomic::replace_private(&path, lan.to_string().as_bytes()).unwrap();
        assert!(read_daemon_descriptor(&path).is_none());
        atomic::replace_private(&path, record.to_string().as_bytes()).unwrap();
        // A concurrent fork can hold a second reference until exec.
        // Model this deterministically instead of depending on its timing.
        #[cfg(unix)]
        let _inherited = lock.try_clone().unwrap();
        lock.unlock().unwrap();
        drop(lock);
        assert!(read_daemon_descriptor(&path).is_none());
        let name = format!("{}{}", env!("PRODUCT_HOST"), std::env::consts::EXE_SUFFIX);
        assert!(is_host_executable(&name));
        assert!(!is_host_executable(&format!("my-{name}")));
        assert!(!is_host_executable(&format!("{name}-monitor")));
    }

    #[cfg(all(desktop,unix))]
    #[test]
    fn appimage_cli_is_published_without_following_destination_links() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let bin = data.join("bin");
        let src = dir.path().join("prover");
        let other = dir.path().join("other");
        std::fs::write(&src, b"new").unwrap();
        std::fs::write(&other, b"original").unwrap();
        std::fs::create_dir_all(&bin).unwrap();
        symlink(&other, bin.join(format!(".prover.tmp.{}", std::process::id()))).unwrap();
        let published = publish_persistent_prover(&data, &src).unwrap();
        assert_eq!(std::fs::read(&published).unwrap(), b"new");
        assert_eq!(published.metadata().unwrap().permissions().mode() & 0o777, 0o700);
        std::fs::remove_file(&published).unwrap();
        symlink(&other, &published).unwrap();
        assert!(publish_persistent_prover(&data, &src).is_none());
        assert_eq!(std::fs::read(&other).unwrap(), b"original");
    }

    #[test]
    fn probe_env_reports_platform_and_git_status() {
        let ctrl = LocalDaemonController::new();
        let report = ctrl.probe_env();
        assert!(!report.platform.is_empty());
        assert!(!report.recommendation_codes.is_empty());
    }
}
