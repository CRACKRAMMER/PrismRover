use anyhow::{bail, Result};
use serde_json::{json, Value};
use std::{
    env,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

// Only the host's built-in status commands. No worktree executable, shell,
// credentials, or CLI output crosses the engine boundary.
pub fn login(provider: &str) -> Result<Value> {
    let (name, args) = match provider {
        "codex" => ("codex", vec!["login", "status"]),
        "claude_code" => ("claude", vec!["auth", "status", "--json"]),
        _ => bail!("No login probe for this provider"),
    };
    let file = format!("{name}{}", env::consts::EXE_SUFFIX);
    let path = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|d| d.is_absolute())
        .map(|d| d.join(&file))
        .find(|p| p.is_file());
    let Some(path) = path else {
        return Ok(json!({"login":"unknown"}));
    };
    let dir = tempfile::tempdir()?;
    let mut child = Command::new(path)
        .args(args)
        .current_dir(dir.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(json!({"login":if status.success(){"signed_in"}else{"unconfirmed"}}));
        }
        if start.elapsed() > Duration::from_secs(4) {
            let _ = child.kill();
            let _ = child.wait();
            return Ok(json!({"login":"unknown"}));
        }
        thread::sleep(Duration::from_millis(50));
    }
}
