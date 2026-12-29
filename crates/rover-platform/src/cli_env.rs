//! Cross-platform 5-tier CLI environment hydration and binary discovery.
//!
//! Solves GUI launch PATH starvation on macOS (Finder/Dock/`launchd` only injects
//! `/usr/bin:/bin:/usr/sbin:/sbin`), Linux desktop sessions, and Windows, while
//! preserving terminal-inherited environments and preventing Node shebang failures.
//!
//! Resolution precedence:
//! 0. User-configured manual override path (validated executable)
//! 1. Inherited process `PATH`
//! 2. Interactive login shell `PATH` (`-ilc` with sentinel markers, timeout + disk cache)
//! 3. macOS `launchctl getenv PATH` (when available)
//! 4. Deterministic fallback directories (version managers BEFORE system dirs):
//!    - `nvm` (`alias/default` chain + semver-descending installed versions)
//!    - `fnm` (`FNM_DIR` / XDG / `~/.fnm` / macOS `Application Support/fnm`)
//!    - `volta`, `asdf`, `mise`, `nodenv`, `n`
//!    - User & package manager bins (`~/.claude/local`, `~/.local/bin`, npm/pnpm/yarn/bun/cargo)
//!    - System bins (Homebrew `/opt/homebrew/bin`, `/usr/local/bin`, MacPorts, Linuxbrew, Nix, Windows)
//!    - macOS Desktop App bundle fallback for `codex` (`Codex.app` / `ChatGPT.app`)

use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
#[cfg(unix)]
use std::process::{Command, Stdio};
use std::sync::{OnceLock, RwLock};
#[cfg(unix)]
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const PATH_SENTINEL_START: &str = "__PROVER_ENV_PATH_START__";
const PATH_SENTINEL_END: &str = "__PROVER_ENV_PATH_END__";
#[cfg(unix)]
const LOGIN_SHELL_TIMEOUT: Duration = Duration::from_millis(4000);
#[cfg(target_os = "macos")]
const LAUNCHCTL_TIMEOUT: Duration = Duration::from_millis(2000);
const NVM_ALIAS_CHAIN_LIMIT: usize = 10;
#[cfg(unix)]
const SHELL_ENV_CACHE_FILE: &str = "shell_env_cache.json";

pub fn explicit_discovery() -> bool {
    std::env::var("PRISM_ROVER_CLI_DISCOVERY").as_deref() == Ok("explicit")
}

fn explicit_binary(bin: &str, configured: &str, home: Option<&Path>) -> CliResolution {
    let override_used = !configured.is_empty();
    let candidate = expand_tilde(if override_used { configured } else { bin.trim() }, home);
    if !candidate.is_absolute() || !is_executable_file(&candidate) {
        return CliResolution {
            source: "missing".into(),
            override_path: configured.to_owned(),
            diagnostic: "Automatic discovery disabled. Configure an absolute executable path.".into(),
            ..CliResolution::default()
        };
    }
    CliResolution {
        path: Some(candidate.to_string_lossy().into_owned()),
        source: if override_used { "override" } else { "explicit_path" }.into(),
        override_path: configured.to_owned(),
        diagnostic: "Explicit executable".into(),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CliResolution {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// One of: `override`, `explicit_path`, `inherited_path`, `login_shell`,
    /// `launchctl`, `version_manager`, `package_manager`, `system_dir`,
    /// `app_bundle`, `missing`.
    pub source: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub override_path: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub diagnostic: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ShellEnvSnapshot {
    pub inherited_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_shell_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_shell_used: Option<String>,
    pub login_shell_elapsed_ms: u64,
    pub login_shell_status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launchctl_path: Option<String>,
    pub merged_path: String,
    pub checked_dirs_count: usize,
}

#[cfg(unix)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiskShellEnvCache {
    shell: String,
    path: String,
    captured_at_epoch_secs: u64,
}

static CACHE_DIR: OnceLock<RwLock<Option<PathBuf>>> = OnceLock::new();
static ENV_SNAPSHOT: OnceLock<RwLock<Option<ShellEnvSnapshot>>> = OnceLock::new();

fn cache_dir_lock() -> &'static RwLock<Option<PathBuf>> {
    CACHE_DIR.get_or_init(|| RwLock::new(None))
}

fn env_snapshot_lock() -> &'static RwLock<Option<ShellEnvSnapshot>> {
    ENV_SNAPSHOT.get_or_init(|| RwLock::new(None))
}

/// Configures the directory used to persist `shell_env_cache.json`.
pub fn init_cache_dir(dir: &Path) {
    if !dir.as_os_str().is_empty() {
        if let Ok(mut guard) = cache_dir_lock().write() {
            *guard = Some(dir.to_path_buf());
        }
    }
}

/// Clears the in-memory shell environment snapshot so the next lookup re-probes.
pub fn invalidate_cache() {
    if let Ok(mut guard) = env_snapshot_lock().write() {
        *guard = None;
    }
}

/// Returns the user's home directory from environment variables.
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .or_else(|| std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()))
        .map(PathBuf::from)
}

/// Expands a leading `~` or `~/` path against `home`.
pub fn expand_tilde(raw: &str, home: Option<&Path>) -> PathBuf {
    let trimmed = raw.trim();
    if let Some(h) = home {
        if trimmed == "~" {
            return h.to_path_buf();
        }
        if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
            return h.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

/// Checks whether `path` is an existing regular (or symlink-to-regular) executable file.
pub fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Returns the candidate filenames to test inside a directory for `bin`.
pub fn executable_candidates(bin: &str) -> Vec<String> {
    #[cfg(windows)]
    {
        let lower = bin.to_ascii_lowercase();
        if lower.ends_with(".exe") || lower.ends_with(".cmd") || lower.ends_with(".bat") {
            vec![bin.to_string()]
        } else {
            vec![
                format!("{bin}.exe"),
                format!("{bin}.cmd"),
                format!("{bin}.bat"),
                bin.to_string(),
            ]
        }
    }
    #[cfg(not(windows))]
    {
        vec![bin.to_string()]
    }
}

/// Builds the POSIX shell snippet that emits `PATH` wrapped in unique sentinel lines,
/// neutralizing interactive `DEBUG` traps and ignoring profile stdout noise.
pub fn build_posix_path_capture_command(shell_path: &str) -> String {
    let shell_name = Path::new(shell_path)
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or("sh")
        .to_ascii_lowercase();
    if shell_name == "fish" {
        return format!(
            "printf '%s\\n' '{PATH_SENTINEL_START}'; printenv PATH; or /usr/bin/printenv PATH; or true; printf '%s\\n' '{PATH_SENTINEL_END}'"
        );
    }
    let body = format!(
        "printf '%s\\n' '{PATH_SENTINEL_START}'; printenv PATH || /usr/bin/printenv PATH || true; printf '%s\\n' '{PATH_SENTINEL_END}'"
    );
    if matches!(shell_name.as_str(), "bash" | "zsh" | "sh" | "ksh" | "ksh93") {
        format!("(trap - DEBUG) 2>/dev/null && trap - DEBUG; {body}")
    } else {
        body
    }
}

/// Extracts the exact value printed between `PATH_SENTINEL_START` and `PATH_SENTINEL_END`,
/// ignoring arbitrary banner/plugin noise (e.g. Oh-My-Zsh / gitstatus warnings) before or after.
pub fn extract_sentinel_value(stdout: &str, start_marker: &str, end_marker: &str) -> Option<String> {
    let start_idx = stdout.find(start_marker)?;
    let rest = &stdout[start_idx + start_marker.len()..];
    let rest = rest.strip_prefix("\r\n").or_else(|| rest.strip_prefix('\n'))?;

    // Match end_marker on its own line (`\nEND` or `^END`).
    let mut offset = 0usize;
    let mut end_pos = None;
    for line in rest.split_inclusive('\n') {
        let clean = line.trim_end_matches(&['\r', '\n'][..]);
        if clean == end_marker {
            end_pos = Some(offset);
            break;
        }
        offset += line.len();
    }
    let raw = rest[..end_pos?].trim_end_matches(&['\r', '\n'][..]);
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Splits a `PATH` string, drops empty/relative/AppImage-mount entries, and deduplicates.
fn parse_clean_path_entries(raw: &str) -> Vec<PathBuf> {
    let appdir = std::env::var_os("APPDIR").map(PathBuf::from);
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for dir in std::env::split_paths(raw) {
        if dir.as_os_str().is_empty() || !dir.is_absolute() {
            continue;
        }
        let s = dir.to_string_lossy();
        if s.contains("/.mount_") {
            continue;
        }
        if let Some(ref ad) = appdir {
            if !ad.as_os_str().is_empty() && dir.starts_with(ad) {
                continue;
            }
        }
        let key = normalize_dir_key(&dir);
        if seen.insert(key) {
            out.push(dir);
        }
    }
    out
}

fn normalize_dir_key(path: &Path) -> String {
    let s = path.to_string_lossy();
    let trimmed = s.trim_end_matches(&['/', '\\'][..]);
    let base = if trimmed.is_empty() { s.as_ref() } else { trimmed };
    #[cfg(windows)]
    {
        base.to_ascii_lowercase()
    }
    #[cfg(not(windows))]
    {
        base.to_string()
    }
}

fn join_unique_paths(groups: &[Vec<PathBuf>]) -> (String, usize) {
    let mut merged: Vec<PathBuf> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for group in groups {
        for dir in group {
            if dir.as_os_str().is_empty() || !dir.is_absolute() {
                continue;
            }
            let key = normalize_dir_key(dir);
            if seen.insert(key) {
                merged.push(dir.clone());
            }
        }
    }
    let count = merged.len();
    let joined = std::env::join_paths(&merged)
        .map(|os| os.to_string_lossy().into_owned())
        .unwrap_or_else(|_| {
            let sep = if cfg!(windows) { ";" } else { ":" };
            merged
                .iter()
                .map(|p| p.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(sep)
        });
    (joined, count)
}

#[cfg(unix)]
fn run_command_stdout_with_timeout(
    program: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<String, String> {
    use std::io::Read;
    use std::os::unix::process::CommandExt;

    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .process_group(0);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("spawn {program}: {e}"))?;
    let mut stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("{program} stdout unavailable"))?;

    let reader = std::thread::spawn(move || {
        let mut buf = Vec::with_capacity(4096);
        let _ = stdout.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(_status)) => {
                let bytes = reader.join().unwrap_or_default();
                return Ok(String::from_utf8_lossy(&bytes).into_owned());
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = reader.join();
                    return Err(format!("timed out after {}ms", timeout.as_millis()));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return Err(format!("wait {program}: {e}"));
            }
        }
    }
}

#[cfg(unix)]
fn candidate_login_shells() -> Vec<String> {
    let mut out = Vec::new();
    let mut push = |cand: &str| {
        let trimmed = cand.trim();
        if trimmed.starts_with('/')
            && !trimmed.contains('\0')
            && is_executable_file(Path::new(trimmed))
            && !out.iter().any(|existing: &String| existing == trimmed)
        {
            out.push(trimmed.to_string());
        }
    };

    if let Ok(sh) = std::env::var("SHELL") {
        push(&sh);
    }
    #[cfg(target_os = "macos")]
    {
        push("/bin/zsh");
        push("/bin/bash");
    }
    #[cfg(not(target_os = "macos"))]
    {
        push("/bin/bash");
        push("/bin/zsh");
    }
    push("/bin/sh");
    out
}

#[cfg(unix)]
fn read_disk_shell_cache() -> Option<DiskShellEnvCache> {
    let dir = cache_dir_lock().read().ok()?.clone()?;
    rover_crypto::atomic::check_private_dir(&dir).ok()?;
    let raw = rover_crypto::atomic::read_private(dir.join(SHELL_ENV_CACHE_FILE), 256 * 1024).ok()?;
    let parsed: DiskShellEnvCache = serde_json::from_str(&raw).ok()?;
    if parsed.path.trim().is_empty() {
        return None;
    }
    Some(parsed)
}

#[cfg(unix)]
fn write_disk_shell_cache(shell: &str, path: &str) {
    let Some(dir) = cache_dir_lock().read().ok().and_then(|g| g.clone()) else {
        return;
    };
    persist_shell_cache(&dir, shell, path)
}

#[cfg(unix)]
fn persist_shell_cache(dir: &Path, shell: &str, path: &str) {
    if rover_crypto::atomic::prepare_private_dir(dir).is_err() || path.len() > 128 * 1024 {
        return;
    }
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let cache = DiskShellEnvCache {
        shell: shell.to_string(),
        path: path.to_string(),
        captured_at_epoch_secs: now,
    };
    let Ok(bytes) = serde_json::to_vec_pretty(&cache) else {
        return;
    };
    let target = dir.join(SHELL_ENV_CACHE_FILE);
    if rover_crypto::atomic::private_entry_exists(&target).is_ok() {
        let _ = rover_crypto::atomic::replace_private(&target, &bytes);
    }
}

#[cfg(unix)]
fn probe_login_shell_path() -> (Option<String>, Option<String>, u64, String) {
    let start = Instant::now();
    let shells = candidate_login_shells();
    if shells.is_empty() {
        return (None, None, 0, "no_shell_found".to_string());
    }

    let mut last_err = String::new();
    for shell in &shells {
        let cmd = build_posix_path_capture_command(shell);
        let shell_name = Path::new(shell)
            .file_name()
            .and_then(OsStr::to_str)
            .unwrap_or("sh");
        // Try interactive login shell first (loads .zshrc/.bashrc + nvm/fnm/homebrew);
        // fall back to non-interactive login shell if interactive probe fails or times out.
        let modes: &[&str] = if matches!(shell_name, "sh" | "dash") {
            &["-lc"]
        } else {
            &["-ilc", "-lc"]
        };
        for mode in modes {
            match run_command_stdout_with_timeout(shell, &[mode, &cmd], LOGIN_SHELL_TIMEOUT) {
                Ok(stdout) => {
                    if let Some(captured) =
                        extract_sentinel_value(&stdout, PATH_SENTINEL_START, PATH_SENTINEL_END)
                    {
                        let elapsed = start.elapsed().as_millis() as u64;
                        write_disk_shell_cache(shell, &captured);
                        return (
                            Some(captured),
                            Some(shell.clone()),
                            elapsed,
                            format!("ok({shell} {mode}, {elapsed}ms)"),
                        );
                    }
                    last_err = format!("{shell} {mode}: missing sentinel");
                }
                Err(err) => {
                    last_err = format!("{shell} {mode}: {err}");
                }
            }
        }
    }

    let elapsed = start.elapsed().as_millis() as u64;
    if let Some(cached) = read_disk_shell_cache() {
        return (
            Some(cached.path),
            Some(cached.shell),
            elapsed,
            format!("disk_cache_fallback({last_err})"),
        );
    }
    (None, shells.first().cloned(), elapsed, format!("failed({last_err})"))
}

#[cfg(not(unix))]
fn probe_login_shell_path() -> (Option<String>, Option<String>, u64, String) {
    (None, None, 0, "not_applicable".to_string())
}

#[cfg(target_os = "macos")]
fn probe_launchctl_path() -> Option<String> {
    let stdout = run_command_stdout_with_timeout(
        "/bin/launchctl",
        &["getenv", "PATH"],
        LAUNCHCTL_TIMEOUT,
    )
    .ok()?;
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

#[cfg(not(target_os = "macos"))]
fn probe_launchctl_path() -> Option<String> {
    None
}

/// Parses a dotted semver string (e.g. `v22.14.0` or `22`) into numeric segments.
fn parse_version_segments(raw: &str) -> Vec<u64> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    trimmed
        .split('.')
        .map(|seg| seg.parse::<u64>().unwrap_or(0))
        .collect()
}

fn compare_version_desc(a: &str, b: &str) -> std::cmp::Ordering {
    let la = parse_version_segments(a);
    let lb = parse_version_segments(b);
    let len = la.len().max(lb.len());
    for i in 0..len {
        let va = la.get(i).copied().unwrap_or(0);
        let vb = lb.get(i).copied().unwrap_or(0);
        match vb.cmp(&va) {
            std::cmp::Ordering::Equal => continue,
            ord => return ord,
        }
    }
    b.cmp(a)
}

fn is_valid_nvm_version_token(token: &str) -> bool {
    let s = token.strip_prefix('v').or_else(|| token.strip_prefix('V')).unwrap_or(token);
    if s.is_empty() {
        return false;
    }
    s.split('.').all(|part| {
        !part.is_empty()
            && part.bytes().all(|b| b.is_ascii_digit())
            && (part.len() == 1 || !part.starts_with('0'))
    })
}

fn match_nvm_version(token: &str, installed_desc: &[String]) -> Option<String> {
    if !is_valid_nvm_version_token(token) {
        return None;
    }
    let wanted = parse_version_segments(token);
    installed_desc
        .iter()
        .find(|entry| {
            let parts = parse_version_segments(entry);
            wanted
                .iter()
                .enumerate()
                .all(|(i, seg)| parts.get(i).copied() == Some(*seg))
        })
        .cloned()
}

fn read_nvm_alias_file(alias_dir: &Path, name: &str) -> Option<String> {
    if name.contains("..") || name.starts_with('/') || name.starts_with('\\') {
        return None;
    }
    let raw = std::fs::read_to_string(alias_dir.join(name)).ok()?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// Resolves nvm `bin` directories under `nvm_root`, placing the `alias/default`
/// target first (following up to 10 alias hops with cycle detection) and ordering
/// remaining installed Node versions by semver descending.
pub fn nvm_version_bin_dirs(nvm_root: &Path) -> Vec<PathBuf> {
    let versions_dir = nvm_root.join("versions").join("node");
    let Ok(rd) = std::fs::read_dir(&versions_dir) else {
        return Vec::new();
    };
    let mut installed: Vec<String> = rd
        .filter_map(|e| e.ok())
        .filter(|e| e.file_type().map(|ft| ft.is_dir() || ft.is_symlink()).unwrap_or(false))
        .filter_map(|e| e.file_name().into_string().ok())
        .collect();
    if installed.is_empty() {
        return Vec::new();
    }
    installed.sort_by(|a, b| compare_version_desc(a, b));

    let alias_dir = nvm_root.join("alias");
    let preferred = (|| -> Option<String> {
        let mut token = read_nvm_alias_file(&alias_dir, "default")?;
        let mut seen = HashSet::new();
        for _ in 0..NVM_ALIAS_CHAIN_LIMIT {
            if !seen.insert(token.clone()) {
                return None;
            }
            if let Some(next) = read_nvm_alias_file(&alias_dir, &token) {
                token = next;
            } else {
                break;
            }
        }
        if matches!(token.as_str(), "system" | "node" | "stable") {
            return None;
        }
        match_nvm_version(&token, &installed)
    })();

    let mut ordered = Vec::with_capacity(installed.len());
    if let Some(ref pref) = preferred {
        ordered.push(pref.clone());
    }
    for ver in installed {
        if preferred.as_deref() != Some(ver.as_str()) {
            ordered.push(ver);
        }
    }
    ordered
        .into_iter()
        .map(|ver| versions_dir.join(ver).join("bin"))
        .filter(|p| p.is_dir())
        .collect()
}

/// Resolves fnm default alias and installed version `bin` directories across
/// `FNM_DIR`, XDG data dir, legacy `~/.fnm`, and macOS `Application Support/fnm`.
pub fn fnm_bin_dirs(home: &Path, fnm_dir_env: Option<&Path>, xdg_data_home: Option<&Path>) -> Vec<PathBuf> {
    let mut bases: Vec<PathBuf> = Vec::new();
    if let Some(f) = fnm_dir_env {
        if f.is_absolute() {
            bases.push(f.to_path_buf());
        }
    }
    if let Some(xdg) = xdg_data_home {
        if xdg.is_absolute() {
            bases.push(xdg.join("fnm"));
        }
    } else {
        bases.push(home.join(".local").join("share").join("fnm"));
    }
    bases.push(home.join(".fnm"));
    #[cfg(target_os = "macos")]
    {
        bases.push(home.join("Library").join("Application Support").join("fnm"));
    }
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) {
            bases.push(appdata.join("fnm"));
        }
    }

    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for base in bases {
        if !base.is_dir() || !seen.insert(normalize_dir_key(&base)) {
            continue;
        }
        let default_bin = if cfg!(windows) {
            base.join("aliases").join("default")
        } else {
            base.join("aliases").join("default").join("bin")
        };
        if default_bin.is_dir() {
            out.push(default_bin);
        }
        let node_versions = base.join("node-versions");
        if let Ok(rd) = std::fs::read_dir(&node_versions) {
            let mut vers: Vec<String> = rd
                .filter_map(|e| e.ok())
                .filter(|e| e.file_type().map(|ft| ft.is_dir()).unwrap_or(false))
                .filter_map(|e| e.file_name().into_string().ok())
                .collect();
            vers.sort_by(|a, b| compare_version_desc(a, b));
            for ver in vers {
                let bin = if cfg!(windows) {
                    node_versions.join(&ver).join("installation")
                } else {
                    node_versions.join(&ver).join("installation").join("bin")
                };
                if bin.is_dir() {
                    out.push(bin);
                }
            }
        }
    }
    out
}

/// Deterministic Tier-4a: version manager directories (checked BEFORE system dirs).
pub fn version_manager_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let nvm_root = std::env::var_os("NVM_DIR")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| home.join(".nvm"));
    dirs.extend(nvm_version_bin_dirs(&nvm_root));

    let fnm_env = std::env::var_os("FNM_DIR").map(PathBuf::from);
    let xdg_env = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from);
    dirs.extend(fnm_bin_dirs(home, fnm_env.as_deref(), xdg_env.as_deref()));

    for rel in [
        ".volta/bin",
        ".asdf/shims",
        ".local/share/mise/shims",
        ".nodenv/shims",
        "n/bin",
    ] {
        let p = home.join(rel);
        if p.is_dir() {
            dirs.push(p);
        }
    }
    #[cfg(windows)]
    {
        if let Some(local_app) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            let volta = local_app.join("Volta").join("bin");
            if volta.is_dir() {
                dirs.push(volta);
            }
        }
    }
    dirs
}

/// Deterministic Tier-4b: user & package manager global CLI directories.
pub fn package_manager_dirs(home: &Path) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = vec![
        home.join(".claude").join("local"),
        home.join(".claude").join("local").join("bin"),
        home.join(".local").join("bin"),
        home.join(".cargo").join("bin"),
        home.join(".npm-global").join("bin"),
        home.join("npm-global").join("bin"),
        home.join(".yarn").join("bin"),
        home.join(".config").join("yarn").join("global").join("node_modules").join(".bin"),
        home.join(".bun").join("bin"),
        home.join(".opencode").join("bin"),
    ];
    #[cfg(target_os = "macos")]
    {
        candidates.push(home.join("Library").join("pnpm"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        candidates.push(home.join(".local").join("share").join("pnpm"));
    }
    #[cfg(windows)]
    {
        if let Some(appdata) = std::env::var_os("APPDATA").map(PathBuf::from) {
            candidates.push(appdata.join("npm"));
        }
        if let Some(local_app) = std::env::var_os("LOCALAPPDATA").map(PathBuf::from) {
            candidates.push(local_app.join("pnpm"));
            candidates.push(local_app.join("Programs").join("nodejs"));
            candidates.push(
                local_app
                    .join("Programs")
                    .join("OpenAI")
                    .join("Codex")
                    .join("bin"),
            );
        }
        candidates.push(home.join("scoop").join("shims"));
    }
    candidates.into_iter().filter(|p| p.is_dir()).collect()
}

/// Deterministic Tier-4c: system package manager directories (strictly AFTER version managers).
pub fn system_cli_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    #[cfg(unix)]
    let mut candidates: Vec<PathBuf> = Vec::new();
    #[cfg(target_os = "macos")]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin"));
        candidates.push(PathBuf::from("/opt/homebrew/sbin"));
        candidates.push(PathBuf::from("/usr/local/bin"));
        candidates.push(PathBuf::from("/usr/local/sbin"));
        candidates.push(PathBuf::from("/opt/local/bin"));
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        candidates.push(PathBuf::from("/usr/local/bin"));
        candidates.push(PathBuf::from("/home/linuxbrew/.linuxbrew/bin"));
        candidates.push(PathBuf::from("/snap/bin"));
    }
    #[cfg(unix)]
    {
        candidates.push(PathBuf::from("/nix/var/nix/profiles/default/bin"));
        if let Some(h) = home {
            candidates.push(h.join(".nix-profile").join("bin"));
        }
    }
    #[cfg(not(unix))]
    {
        let _ = home;
        Vec::new()
    }
    #[cfg(unix)]
    candidates.into_iter().filter(|p| p.is_dir()).collect()
}

/// Deterministic Tier-4d: macOS desktop app bundle fallback for `codex`.
pub fn macos_codex_app_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    #[cfg(target_os = "macos")]
    {
        let mut roots = Vec::new();
        if let Some(h) = home {
            roots.push(h.join("Applications"));
        }
        roots.push(PathBuf::from("/Applications"));
        let mut out = Vec::new();
        for sub in ["Contents/Resources/codex-cli/bin", "Contents/Resources"] {
            for root in &roots {
                for app in ["Codex.app", "ChatGPT.app"] {
                    let dir = root.join(app).join(sub);
                    if dir.is_dir() {
                        out.push(dir);
                    }
                }
            }
        }
        out
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = home;
        Vec::new()
    }
}

/// Returns the cached (or freshly probed) cross-platform `ShellEnvSnapshot`.
pub fn hydrated_env_snapshot(force_refresh: bool) -> ShellEnvSnapshot {
    // Managed installations and hermetic tests can require explicit providers.
    // Never probe a login shell, restore an expanded cache, or append system paths.
    if explicit_discovery() {
        let inherited_path = std::env::var("PATH").unwrap_or_default();
        return ShellEnvSnapshot {
            merged_path: inherited_path.clone(),
            inherited_path,
            login_shell_status: "disabled".into(),
            ..ShellEnvSnapshot::default()
        };
    }
    if !force_refresh {
        if let Ok(guard) = env_snapshot_lock().read() {
            if let Some(ref cached) = *guard {
                return cached.clone();
            }
        }
    }

    let inherited_raw = std::env::var("PATH").unwrap_or_default();
    let inherited_dirs = parse_clean_path_entries(&inherited_raw);

    let (login_path, login_shell, login_elapsed_ms, login_status) = probe_login_shell_path();
    let login_dirs = login_path
        .as_deref()
        .map(parse_clean_path_entries)
        .unwrap_or_default();

    let launchctl_path = probe_launchctl_path();
    let launchctl_dirs = launchctl_path
        .as_deref()
        .map(parse_clean_path_entries)
        .unwrap_or_default();

    let home = home_dir();
    let vm_dirs = home.as_deref().map(version_manager_dirs).unwrap_or_default();
    let pkg_dirs = home.as_deref().map(package_manager_dirs).unwrap_or_default();
    let sys_dirs = system_cli_dirs(home.as_deref());

    let (merged_path, checked_dirs_count) = join_unique_paths(&[
        inherited_dirs,
        login_dirs,
        launchctl_dirs,
        vm_dirs,
        pkg_dirs,
        sys_dirs,
    ]);

    let snap = ShellEnvSnapshot {
        inherited_path: inherited_raw,
        login_shell_path: login_path,
        login_shell_used: login_shell,
        login_shell_elapsed_ms: login_elapsed_ms,
        login_shell_status: login_status,
        launchctl_path,
        merged_path,
        checked_dirs_count,
    };

    eprintln!(
        "[cli_env] hydrated PATH: dirs={}, login_shell={}, launchctl={}",
        snap.checked_dirs_count,
        snap.login_shell_status,
        snap.launchctl_path.is_some()
    );

    if let Ok(mut guard) = env_snapshot_lock().write() {
        *guard = Some(snap.clone());
    }
    snap
}

/// Returns the hydrated `PATH` string ready to inject into spawned child processes.
pub fn hydrated_path(force_refresh: bool) -> String {
    hydrated_env_snapshot(force_refresh).merged_path
}

fn find_in_dirs(dirs: &[PathBuf], candidates: &[String]) -> Option<PathBuf> {
    for dir in dirs {
        for cand in candidates {
            let full = dir.join(cand);
            if is_executable_file(&full) {
                return Some(full);
            }
        }
    }
    None
}

/// An explicit assistant binding is authoritative. Never replace an unavailable
/// or retired program with a different executable from the user's PATH.
pub fn resolve_assistant_binary(
    bin: &str,
    override_path: Option<&str>,
    force_refresh: bool,
) -> CliResolution {
    use crate::adapter_guard::{protected_binary, BLOCKED};
    let configured = override_path.unwrap_or("").trim();
    let blocked = || CliResolution {
        source: "blocked".into(),
        diagnostic: BLOCKED.into(),
        ..CliResolution::default()
    };
    if protected_binary(bin) || protected_binary(configured) {
        return blocked();
    }
    let result = if configured.is_empty() {
        resolve_binary(bin, None, force_refresh)
    } else {
        explicit_binary(bin, configured, home_dir().as_deref())
    };
    if result.path.as_deref().is_some_and(protected_binary) {
        return blocked();
    }
    result
}

/// Resolves a CLI binary across all 5 tiers and returns detailed diagnostics.
pub fn resolve_binary(
    bin: &str,
    override_path: Option<&str>,
    force_refresh: bool,
) -> CliResolution {
    let home = home_dir();
    let trimmed_override = override_path.unwrap_or("").trim();
    if explicit_discovery() {
        return explicit_binary(bin, trimmed_override, home.as_deref());
    }
    let mut override_warning = String::new();

    // Tier 0: explicit user override path.
    if !trimmed_override.is_empty() {
        let expanded = expand_tilde(trimmed_override, home.as_deref());
        if is_executable_file(&expanded) {
            let resolved = expanded.to_string_lossy().into_owned();
            return CliResolution {
                path: Some(resolved.clone()),
                source: "override".to_string(),
                override_path: trimmed_override.to_string(),
                diagnostic: format!("using configured override: {resolved}"),
            };
        }
        override_warning = format!("override not executable ({}); ", expanded.display());
    }

    let trimmed_bin = bin.trim();
    if trimmed_bin.is_empty() {
        return CliResolution {
            path: None,
            source: "missing".to_string(),
            override_path: trimmed_override.to_string(),
            diagnostic: format!("{override_warning}empty binary name"),
        };
    }

    // Direct path command (e.g. custom provider with absolute path or ~/...).
    if trimmed_bin.contains('/') || trimmed_bin.contains('\\') || trimmed_bin.starts_with('~') {
        let expanded = expand_tilde(trimmed_bin, home.as_deref());
        if is_executable_file(&expanded) {
            let resolved = expanded.to_string_lossy().into_owned();
            return CliResolution {
                path: Some(resolved.clone()),
                source: "explicit_path".to_string(),
                override_path: trimmed_override.to_string(),
                diagnostic: format!("{override_warning}explicit path: {resolved}"),
            };
        }
        return CliResolution {
            path: None,
            source: "missing".to_string(),
            override_path: trimmed_override.to_string(),
            diagnostic: format!("{override_warning}path not executable: {}", expanded.display()),
        };
    }

    let snap = hydrated_env_snapshot(force_refresh);
    let candidates = executable_candidates(trimmed_bin);

    // Tier 1: inherited PATH.
    let inherited_dirs = parse_clean_path_entries(&snap.inherited_path);
    if let Some(hit) = find_in_dirs(&inherited_dirs, &candidates) {
        let resolved = hit.to_string_lossy().into_owned();
        return CliResolution {
            path: Some(resolved),
            source: "inherited_path".to_string(),
            override_path: trimmed_override.to_string(),
            diagnostic: format!("{override_warning}found in inherited PATH"),
        };
    }

    // Tier 2: interactive login shell PATH.
    if let Some(ref lp) = snap.login_shell_path {
        let login_dirs = parse_clean_path_entries(lp);
        if let Some(hit) = find_in_dirs(&login_dirs, &candidates) {
            let resolved = hit.to_string_lossy().into_owned();
            return CliResolution {
                path: Some(resolved),
                source: "login_shell".to_string(),
                override_path: trimmed_override.to_string(),
                diagnostic: format!(
                    "{override_warning}found via login shell ({})",
                    snap.login_shell_status
                ),
            };
        }
    }

    // Tier 3: macOS launchctl getenv PATH.
    if let Some(ref lc) = snap.launchctl_path {
        let lc_dirs = parse_clean_path_entries(lc);
        if let Some(hit) = find_in_dirs(&lc_dirs, &candidates) {
            let resolved = hit.to_string_lossy().into_owned();
            return CliResolution {
                path: Some(resolved),
                source: "launchctl".to_string(),
                override_path: trimmed_override.to_string(),
                diagnostic: format!("{override_warning}found via launchctl PATH"),
            };
        }
    }

    // Tier 4a: version managers (nvm, fnm, volta, asdf, mise, nodenv, n).
    if let Some(ref h) = home {
        let vm_dirs = version_manager_dirs(h);
        if let Some(hit) = find_in_dirs(&vm_dirs, &candidates) {
            let resolved = hit.to_string_lossy().into_owned();
            return CliResolution {
                path: Some(resolved),
                source: "version_manager".to_string(),
                override_path: trimmed_override.to_string(),
                diagnostic: format!("{override_warning}found in version manager dir"),
            };
        }

        // Tier 4b: user & package manager bins.
        let pkg_dirs = package_manager_dirs(h);
        if let Some(hit) = find_in_dirs(&pkg_dirs, &candidates) {
            let resolved = hit.to_string_lossy().into_owned();
            return CliResolution {
                path: Some(resolved),
                source: "package_manager".to_string(),
                override_path: trimmed_override.to_string(),
                diagnostic: format!("{override_warning}found in user/package manager bin dir"),
            };
        }
    }

    // Tier 4c: system dirs (Homebrew, /usr/local/bin, MacPorts, Nix, Linuxbrew).
    let sys_dirs = system_cli_dirs(home.as_deref());
    if let Some(hit) = find_in_dirs(&sys_dirs, &candidates) {
        let resolved = hit.to_string_lossy().into_owned();
        return CliResolution {
            path: Some(resolved),
            source: "system_dir".to_string(),
            override_path: trimmed_override.to_string(),
            diagnostic: format!("{override_warning}found in system CLI dir"),
        };
    }

    // Tier 4d: macOS desktop app bundle fallback for `codex`.
    if trimmed_bin == "codex" {
        let app_dirs = macos_codex_app_dirs(home.as_deref());
        if let Some(hit) = find_in_dirs(&app_dirs, &candidates) {
            let resolved = hit.to_string_lossy().into_owned();
            return CliResolution {
                path: Some(resolved),
                source: "app_bundle".to_string(),
                override_path: trimmed_override.to_string(),
                diagnostic: format!("{override_warning}found in macOS desktop app bundle"),
            };
        }
    }

    let diag = format!(
        "{override_warning}'{trimmed_bin}' not found across {} dirs (login_shell={}, launchctl={})",
        snap.checked_dirs_count,
        snap.login_shell_status,
        if snap.launchctl_path.is_some() { "ok" } else { "none" }
    );
    CliResolution {
        path: None,
        source: "missing".to_string(),
        override_path: trimmed_override.to_string(),
        diagnostic: diag,
    }
}

/// Builds the child-process `PATH` for executing `resolved_bin`: starts from the
/// hydrated `PATH`, and if `resolved_bin`'s directory contains a sibling `node`
/// executable (e.g. nvm/fnm Node-backed CLIs like `claude` or `codex`), prepends
/// that directory so `#!/usr/bin/env node` resolves to the exact matching runtime.
pub fn child_path_for_binary(resolved_bin: Option<&str>, force_refresh: bool) -> String {
    let base = hydrated_path(force_refresh);
    let Some(bin_str) = resolved_bin.filter(|s| !s.trim().is_empty()) else {
        return base;
    };
    let Some(parent) = Path::new(bin_str).parent() else {
        return base;
    };
    if !parent.is_absolute() {
        return base;
    }
    let has_sibling_node = executable_candidates("node")
        .iter()
        .any(|c| is_executable_file(&parent.join(c)));
    if !has_sibling_node {
        return base;
    }
    let existing = parse_clean_path_entries(&base);
    join_unique_paths(&[vec![parent.to_path_buf()], existing]).0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn shell_cache_publication_is_private_and_isolated() {
        use std::os::unix::fs::{symlink,PermissionsExt};
        let dir = tempfile::tempdir().unwrap();
        let outside = dir.path().join("outside");
        std::fs::write(&outside, b"preserve").unwrap();
        symlink(&outside, dir.path().join(format!("{SHELL_ENV_CACHE_FILE}.tmp"))).unwrap();
        persist_shell_cache(dir.path(), "/bin/sh", "/bin");
        assert_eq!(std::fs::read(&outside).unwrap(), b"preserve");
        let cache = dir.path().join(SHELL_ENV_CACHE_FILE);
        assert_eq!(cache.metadata().unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[cfg(unix)]
    fn make_exec(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, "#!/bin/sh\nexit 0\n").unwrap();
        let mut perms = std::fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(path, perms).unwrap();
    }

    #[test]
    fn extracts_path_between_sentinels_ignoring_noisy_zsh_output() {
        let noisy = concat!(
            "(anon):setopt:7: can't change option: monitor\n",
            "[ERROR]: gitstatus failed to initialize.\n",
            "__PROVER_ENV_PATH_START__\n",
            "/opt/homebrew/bin:/Users/test/.nvm/versions/node/v22.14.0/bin:/usr/bin:/bin\n",
            "__PROVER_ENV_PATH_END__\n",
            "trailing prompt noise\n"
        );
        let parsed = extract_sentinel_value(noisy, PATH_SENTINEL_START, PATH_SENTINEL_END);
        assert_eq!(
            parsed.as_deref(),
            Some("/opt/homebrew/bin:/Users/test/.nvm/versions/node/v22.14.0/bin:/usr/bin:/bin")
        );
    }

    #[test]
    fn sentinel_extraction_returns_none_when_end_marker_missing() {
        let truncated = "__PROVER_ENV_PATH_START__\n/opt/homebrew/bin\n";
        assert_eq!(
            extract_sentinel_value(truncated, PATH_SENTINEL_START, PATH_SENTINEL_END),
            None
        );
    }

    #[test]
    fn nvm_alias_default_chain_precedes_newer_versions_and_guards_cycles() {
        let td = tempfile::tempdir().unwrap();
        let root = td.path().join(".nvm");
        for ver in ["v20.11.0", "v22.14.0", "v24.1.0"] {
            std::fs::create_dir_all(root.join("versions/node").join(ver).join("bin")).unwrap();
        }
        std::fs::create_dir_all(root.join("alias/lts")).unwrap();
        std::fs::write(root.join("alias/default"), "lts/jod\n").unwrap();
        std::fs::write(root.join("alias/lts/jod"), "22\n").unwrap();

        let dirs = nvm_version_bin_dirs(&root);
        let names: Vec<String> = dirs
            .iter()
            .map(|p| {
                p.parent()
                    .unwrap()
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(names, vec!["v22.14.0", "v24.1.0", "v20.11.0"]);

        // Cycle in aliases must not loop infinitely; falls back to semver descending.
        std::fs::write(root.join("alias/default"), "loop_a").unwrap();
        std::fs::write(root.join("alias/loop_a"), "loop_b").unwrap();
        std::fs::write(root.join("alias/loop_b"), "loop_a").unwrap();
        let cyclic = nvm_version_bin_dirs(&root);
        let cyclic_names: Vec<String> = cyclic
            .iter()
            .map(|p| {
                p.parent()
                    .unwrap()
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();
        assert_eq!(cyclic_names, vec!["v24.1.0", "v22.14.0", "v20.11.0"]);
    }

    #[test]
    fn fnm_discovers_default_alias_before_versioned_installs() {
        let td = tempfile::tempdir().unwrap();
        let home = td.path();
        let fnm_base = home.join(".fnm");
        let default_bin = if cfg!(windows) {
            fnm_base.join("aliases/default")
        } else {
            fnm_base.join("aliases/default/bin")
        };
        let v22_bin = if cfg!(windows) {
            fnm_base.join("node-versions/v22.5.0/installation")
        } else {
            fnm_base.join("node-versions/v22.5.0/installation/bin")
        };
        std::fs::create_dir_all(&default_bin).unwrap();
        std::fs::create_dir_all(&v22_bin).unwrap();

        let dirs = fnm_bin_dirs(home, None, None);
        assert_eq!(dirs.first(), Some(&default_bin));
        assert!(dirs.contains(&v22_bin));
    }

    #[cfg(unix)]
    #[test]
    fn override_priority_sibling_node_pairing_and_missing_diagnostics() {
        let td = tempfile::tempdir().unwrap();
        let bin_dir = td.path().join("node22/bin");
        let fake_claude = bin_dir.join("claude");
        let fake_node = bin_dir.join("node");
        make_exec(&fake_claude);
        make_exec(&fake_node);

        // 1. Valid override wins immediately.
        let res = resolve_binary("claude", Some(fake_claude.to_str().unwrap()), false);
        assert_eq!(res.source, "override");
        assert_eq!(res.path.as_deref(), fake_claude.to_str());

        // 2. Sibling `node` directory is prepended to child PATH.
        let child_path = child_path_for_binary(res.path.as_deref(), false);
        let first_dir = std::env::split_paths(&child_path).next().unwrap();
        assert_eq!(first_dir, bin_dir);

        // 3. Invalid override falls back cleanly and preserves warning in diagnostic.
        let bad = td.path().join("nonexistent-cli-xyz");
        let missing = resolve_binary(
            "definitely_nonexistent_prism_cli_999",
            Some(bad.to_str().unwrap()),
            false,
        );
        assert_eq!(missing.source, "missing");
        assert!(missing.path.is_none());
        assert!(missing.diagnostic.contains("override not executable"));
        assert!(missing.diagnostic.contains("not found across"));
        let bound = resolve_assistant_binary(fake_claude.to_str().unwrap(), bad.to_str(), false);
        assert!(bound.path.is_none(), "never substitute a different assistant for an override");
        assert_eq!(resolve_assistant_binary("agy", None, false).source, "blocked");
    }

    #[test]
    fn explicit_only_never_searches_path_or_falls_back_from_an_invalid_override() {
        let exe = std::env::current_exe().unwrap();
        let exe = exe.to_str().unwrap();
        assert!(explicit_binary("git", "", None).path.is_none());
        assert!(explicit_binary(exe, "relative", None).path.is_none());
        assert_eq!(explicit_binary(exe, "", None).path.as_deref(), Some(exe));
        assert_eq!(explicit_binary("cli", exe, None).source, "override");
    }

    #[test]
    fn expands_tilde_paths() {
        let home = PathBuf::from("/Users/alice");
        assert_eq!(
            expand_tilde("~/.local/bin/claude", Some(&home)),
            PathBuf::from("/Users/alice/.local/bin/claude")
        );
        assert_eq!(
            expand_tilde("/opt/homebrew/bin/codex", Some(&home)),
            PathBuf::from("/opt/homebrew/bin/codex")
        );
    }
}
