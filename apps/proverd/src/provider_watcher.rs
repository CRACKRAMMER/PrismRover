//! Host filesystem watcher (`notify`) for CLI binary directories and local
//! provider config directories. Debounces changes by 800ms, invalidates
//! hydrated PATH & model catalog caches, refreshes the atomic disk status
//! cache, and broadcasts `providers.updated` to all connected clients.

use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use rover_agent::{invalidate_model_cache, AgentManager};
use rover_platform::cli_env::home_dir;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

const DEBOUNCE_MS: u64 = 800;

fn collect_watch_dirs(data_dir: &Path) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    let mut push_existing = |p: PathBuf| {
        if p.is_dir() {
            let key = p.to_string_lossy().into_owned();
            if seen.insert(key) {
                dirs.push(p);
            }
        }
    };

    push_existing(data_dir.to_path_buf());

    for sys in [
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/home/linuxbrew/.linuxbrew/bin",
    ] {
        push_existing(PathBuf::from(sys));
    }

    if let Some(h) = home_dir() {
        for rel in [
            ".local/bin",
            ".nvm/versions/node",
            ".volta/bin",
            ".codex",
            ".claude",
            ".config/opencode",
            ".gemini",
        ] {
            push_existing(h.join(rel));
        }
    }

    if let Ok(codex_home) = std::env::var("CODEX_HOME") {
        let trimmed = codex_home.trim();
        if !trimmed.is_empty() {
            push_existing(PathBuf::from(trimmed));
        }
    }
    if let Ok(claude_dir) = std::env::var("CLAUDE_CONFIG_DIR") {
        let trimmed = claude_dir.trim();
        if !trimmed.is_empty() {
            push_existing(PathBuf::from(trimmed));
        }
    }

    dirs
}

fn is_ignored_event_path(path: &Path, data_dir: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    // Prevent self-trigger feedback loops on SQLite WAL, engine lock, and our own cache files.
    if matches!(
        name,
        "prover.db"
            | "prover.db-wal"
            | "prover.db-shm"
            | "prover.db-journal"
            | "engine.lock"
            | "provider_status_cache.json"
            | "shell_env_cache.json"
    ) || name.ends_with(".tmp")
        || name.starts_with(".tmp")
    {
        return true;
    }
    // Inside data_dir only watch `api_profiles.json` and `config.yaml`.
    if path.starts_with(data_dir) {
        return !matches!(name, "api_profiles.json" | "config.yaml");
    }
    false
}

/// Spawns a non-fatal background watcher task. Errors while registering
/// individual directories (e.g., restricted permissions or missing paths) are
/// silently ignored so daemon startup is never blocked.
pub fn spawn_provider_watcher(data_dir: &Path, agent: Arc<AgentManager>) {
    let watch_dirs = collect_watch_dirs(data_dir);
    if watch_dirs.is_empty() {
        return;
    }
    let data_dir_owned = data_dir.to_path_buf();
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(64);

    let data_dir_filter = data_dir_owned.clone();
    let watcher_res = RecommendedWatcher::new(
        move |res: notify::Result<Event>| {
            let Ok(ev) = res else { return };
            for p in &ev.paths {
                if !is_ignored_event_path(p, &data_dir_filter) {
                    let _ = tx.try_send(p.to_string_lossy().into_owned());
                    break;
                }
            }
        },
        Config::default(),
    );

    let Ok(mut watcher) = watcher_res else {
        eprintln!("[provider-watcher] failed to initialize filesystem watcher; continuing without live watch");
        return;
    };

    let mut watched_count = 0usize;
    for dir in &watch_dirs {
        if watcher.watch(dir, RecursiveMode::NonRecursive).is_ok() {
            watched_count += 1;
        }
    }
    if watched_count == 0 {
        return;
    }
    eprintln!("[provider-watcher] watching {watched_count} host CLI/config directories");

    tokio::spawn(async move {
        // Keep `_watcher` alive for the lifetime of the daemon task.
        let _watcher = watcher;
        while let Some(first_path) = rx.recv().await {
            let mut changed = HashSet::new();
            changed.insert(first_path);
            let deadline = tokio::time::Instant::now() + Duration::from_millis(DEBOUNCE_MS);
            loop {
                match tokio::time::timeout_at(deadline, rx.recv()).await {
                    Ok(Some(p)) => {
                        changed.insert(p);
                    }
                    Ok(None) => return,
                    Err(_) => break,
                }
            }
            let agent_bg = agent.clone();
            let _ = tokio::task::spawn_blocking(move || {
                rover_platform::cli_env::invalidate_cache();
                invalidate_model_cache();
                let _ = agent_bg.refresh_disk_status_cache(false);
            })
            .await;
            agent.publish_providers_updated("fs_watch", false, "");
        }
    });
}
