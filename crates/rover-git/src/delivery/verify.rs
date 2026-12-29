//! Validate the proposed result, never a contributor checkout. Portable file
//! predicates need no process. For project scripts, fail closed without an OS
//! sandbox. No shell output, host paths or project commands enter the journal.
use super::*;
use rover_protocol::{ProverProjectConfig, VerificationCheckConfig};
use std::time::Instant;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Validation {
    pub status: String,
    pub checks: Vec<Check>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Check {
    pub name: String,
    pub command: String,
    pub required: bool,
    pub duration_ms: Option<u64>,
    pub exit_code: Option<i32>,
    pub environment: &'static str,
}
pub struct Suite {
    checks: Vec<VerificationCheckConfig>,
    shared: Vec<String>,
}

fn portable(command: &str) -> Option<(&str, &str)> {
    let mut tokens = command.split_ascii_whitespace();
    if tokens.next()? != "test" {
        return None;
    }
    let kind = tokens.next()?;
    let p = tokens.next()?;
    if !matches!(kind, "-f" | "-s")
        || tokens.next().is_some()
        || !safe_path(p)
        || !p
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'.' | b'_' | b'/'))
    {
        return None;
    }
    Some((kind, p))
}

/// For the editor. A platform check is advisory. At runtime a failed
/// namespace setup always returns a failed run.
pub fn script_environment(command: &str) -> Option<&'static str> {
    if portable(command).is_some() {
        Some("files")
    } else if cfg!(target_os = "linux") && std::path::Path::new("/usr/bin/bwrap").is_file() {
        Some("sandbox")
    } else {
        None
    }
}
impl Suite {
    pub fn commands(&self) -> impl Iterator<Item = &str> {
        self.checks.iter().map(|v| v.command.as_str())
    }
    pub fn preview(&self, local: bool) -> Validation {
        let all_required = self.checks.iter().all(|c| !c.required);
        Validation {
            status: if self.checks.is_empty() {
                "structural"
            } else if local {
                "approval_required"
            } else {
                "local_required"
            }
            .into(),
            checks: self
                .checks
                .iter()
                .map(|c| Check {
                    name: if local { c.name.clone() } else { String::new() },
                    command: if local {
                        c.command.clone()
                    } else {
                        String::new()
                    },
                    required: c.required || all_required,
                    duration_ms: None,
                    exit_code: None,
                    environment: if portable(&c.command).is_some() {
                        "files"
                    } else {
                        "sandbox"
                    },
                })
                .collect(),
        }
    }
}

impl GitManager {
    pub fn delivery_suite(&self, target: &Worktree, plan: &mut Composition) -> GitResult<Suite> {
        self.check_delivery_root(target)?;
        let cfg = read_image(Path::new(&target.path), "prover.yaml")?;
        let checks = match cfg.as_ref() {
            None => Vec::new(),
            Some(i) => serde_yaml_ng::from_str::<ProverProjectConfig>(&i.text)
                .map_err(|_| changed())?
                .verification
                .map(|v| v.checks)
                .unwrap_or_default(),
        };
        if checks.len() > 12
            || checks.iter().any(|c| {
                c.command.trim().is_empty()
                    || c.command.len() > 2048
                    || c.name.len() > 128
                    || c.command.chars().chain(c.name.chars()).any(|c| {
                        c.is_control()
                            || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                    })
            })
        {
            return Err(limit());
        }
        let shared = self.delivery_rules(target)?;
        // Verification comes only from the target before applying. A proposed
        // config change cannot grant itself authority to execute new checks.
        plan.revision = digest(&(&plan.revision, &cfg, &shared))?;
        Ok(Suite { checks, shared })
    }
    async fn validation_copy(
        &self,
        target: &Worktree,
        plan: Option<&Composition>,
        suite: &Suite,
    ) -> GitResult<tempfile::TempDir> {
        let root = Path::new(&target.path);
        let mut paths = if target.git_enabled() {
            super::baseline::git_paths(
                &self
                    .delivery_git(
                        root,
                        &[
                            "ls-files",
                            "--cached",
                            "--others",
                            "--exclude-standard",
                            "-z",
                        ],
                    )
                    .await?,
            )?
        } else {
            let root = root.to_owned();
            let rules = suite.shared.clone();
            tokio::task::spawn_blocking(move || super::baseline::folder_paths(&root, &rules))
                .await
                .map_err(|_| changed())??
                .0
        };
        paths.extend(
            plan.into_iter()
                .flat_map(|v| &v.updates)
                .map(|u| u.path.clone()),
        );
        let root = root.to_owned();
        let mut changed_files: Contents = plan
            .into_iter()
            .flat_map(|v| &v.updates)
            .map(|u| (u.path.clone(), u.after.clone()))
            .collect();
        let rules = suite.shared.clone();
        tokio::task::spawn_blocking(move || {
            let dir = tempfile::Builder::new()
                .prefix("prism-verify-")
                .tempdir()
                .map_err(|_| changed())?;
            let mut size = 0usize;
            if paths.len() > 12_000 {
                return Err(limit());
            }
            for p in paths {
                if excluded(&p, &rules) {
                    continue;
                }
                let value = match changed_files.remove(&p) {
                    Some(v) => v,
                    None => read_image(&root, &p)?,
                };
                if let Some(image) = value {
                    size += image.text.len();
                    if size > 64 * MAX_FILE {
                        return Err(limit());
                    }
                    let dest = dir.path().join(&p);
                    std::fs::create_dir_all(dest.parent().ok_or_else(changed)?)
                        .map_err(|_| changed())?;
                    let mut out = std::fs::File::create_new(&dest).map_err(|_| changed())?;
                    std::io::Write::write_all(&mut out, image.text.as_bytes())
                        .map_err(|_| changed())?;
                    #[cfg(unix)]
                    if image.executable {
                        use std::os::unix::fs::PermissionsExt;
                        out.set_permissions(std::fs::Permissions::from_mode(0o700))
                            .map_err(|_| changed())?;
                    }
                }
            }
            if !changed_files.is_empty() {
                return Err(unsafe_file());
            }
            Ok(dir)
        })
        .await
        .map_err(|_| changed())?
    }
    /// Workflow scripts use the same disposable, network-isolated validation
    /// copy as candidate delivery. Never fall back to an unrestricted shell.
    pub async fn check_workflow_command(
        &self,
        target: &Worktree,
        command: &str,
        budget: Duration,
    ) -> GitResult<i32> {
        self.check_delivery_root(target)?;
        let shared = self.delivery_rules(target)?;
        if let Some((kind, path)) = portable(command) {
            if excluded(path, &shared) {
                return Err(unsafe_file());
            }
            let image = read_image(Path::new(&target.path), path)?;
            return Ok(
                if image.is_some_and(|v| kind == "-f" || !v.text.is_empty()) {
                    0
                } else {
                    1
                },
            );
        }
        let suite = Suite {
            checks: vec![],
            shared,
        };
        let copy = self.validation_copy(target, None, &suite).await?;
        run_in_sandbox(copy.path(), command, budget)
            .await
            .ok_or_else(changed)
    }
    pub async fn validate_composition(
        &self,
        target: &Worktree,
        plan: &Composition,
        suite: &Suite,
    ) -> GitResult<Validation> {
        if target.id != plan.target_id
            || plan.updates.is_empty()
            || !plan.conflicts.is_empty()
            || suite.checks.is_empty()
        {
            return Err(changed());
        }
        let mut report = suite.preview(true);
        let Ok(copy) = self.validation_copy(target, Some(plan), suite).await else {
            report.status = "unavailable".into();
            return Ok(report);
        };
        report.status = "passed".into();
        let deadline = Instant::now() + Duration::from_secs(120);
        for (item, cfg) in report.checks.iter_mut().zip(&suite.checks) {
            let start = Instant::now();
            let budget = deadline
                .saturating_duration_since(start)
                .min(Duration::from_secs(if cfg.timeout_sec <= 0 {
                    30
                } else {
                    cfg.timeout_sec.min(90) as u64
                }));
            let code = if budget.is_zero() {
                Some(124)
            } else if let Some((kind, path)) = portable(&cfg.command) {
                if excluded(path, &suite.shared) {
                    None
                } else {
                    read_image(copy.path(), path).ok().map(|i| {
                        if i.is_some_and(|x| kind == "-f" || !x.text.is_empty()) {
                            0
                        } else {
                            1
                        }
                    })
                }
            } else {
                run_in_sandbox(copy.path(), &cfg.command, budget).await
            };
            item.exit_code = code;
            item.duration_ms = Some(start.elapsed().as_millis() as u64);
            if item.required && code != Some(0) {
                report.status = if code.is_none() {
                    "unavailable"
                } else {
                    "failed"
                }
                .into();
            }
        }
        Ok(report)
    }
}

#[cfg(target_os = "linux")]
async fn run_in_sandbox(copy: &Path, command: &str, budget: Duration) -> Option<i32> {
    use std::process::Stdio;
    let mut cmd = crate::shell::sandbox_base(copy);
    cmd.stdout(Stdio::null())
        .stderr(Stdio::null())
        .arg("--ro-bind")
        .arg(copy)
        .args([
            "/input",
            "--size",
            "268435456",
            "--tmpfs",
            "/work",
            "--chdir",
            "/work",
            "--setenv",
            "PATH",
            "/usr/bin:/bin",
            "--setenv",
            "HOME",
            "/tmp",
            "--setenv",
            "CI",
            "true",
            "--",
            "/bin/sh",
            "-c",
            r#"cp -R /input/. . || exit 125; exec /bin/sh -c "$1""#,
            "verify",
            command,
        ]);
    let mut tree = rover_platform::process::ProcessTree::spawn(cmd).ok()?;
    match tokio::time::timeout(budget, std::pin::Pin::from(tree.child_mut().ok()?.wait())).await {
        Ok(Ok(status)) => {
            tree.reaped();
            Some(status.code().unwrap_or(-1))
        }
        _ => {
            tree.kill_and_wait().await;
            Some(124)
        }
    }
}

#[cfg(not(target_os = "linux"))]
async fn run_in_sandbox(_: &Path, _: &str, _: Duration) -> Option<i32> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn predicates_only_recognize_literal_project_paths() {
        assert_eq!(portable("test -s src/a.txt"), Some(("-s", "src/a.txt")));
        for bad in [
            "test -f /tmp/a",
            "test -s ../x",
            "test -s f;",
            "test -f a && true",
            "test -x foo",
            "! test -f a",
        ] {
            assert!(portable(bad).is_none());
        }
    }
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn disposable_check_cannot_change_source_or_read_sibling() {
        let required = std::env::var_os("PRISM_REQUIRE_READONLY_SANDBOX").is_some();
        if !Path::new("/usr/bin/bwrap").is_file() {
            assert!(!required, "required bubblewrap binary missing");
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        std::fs::write(temp.path().join("text"), "old").unwrap();
        let result=run_in_sandbox(temp.path(),"test -s text && test ! -e /etc/passwd && test ! -e /home && test -z \"$USER\" && echo different > text && test -f /input/text",Duration::from_secs(5)).await;
        // Hosts disabling unprivileged namespaces refuse the entire run.
        if required { assert_eq!(result,Some(0),"disposable validation failed"); }
        if result != Some(0) {
            assert_ne!(
                run_in_sandbox(temp.path(), "true", Duration::from_secs(5)).await,
                Some(0)
            );
        }
        assert_eq!(
            std::fs::read_to_string(temp.path().join("text")).unwrap(),
            "old"
        );
    }
}
