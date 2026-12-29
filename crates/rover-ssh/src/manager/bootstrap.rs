//! Deployment is opt-in. Only the matching local sidecar can be uploaded.
//! Existing hosts must confirm their own idle state through authenticated IPC.
use super::*;
use russh_sftp::protocol::OpenFlags;

fn fail(message: &str) -> SshError {
    SshError::Bootstrap(message.into())
}
fn binary_expr(path: &str) -> SshResult<(String, String)> {
    let (absolute, relative, sftp) = sanitize_remote_bin_path(path)?;
    if !relative.ends_with("/proverd") || relative.starts_with('-') || relative.contains("//") {
        return Err(fail("expected a proverd executable path"));
    }
    if absolute {
        Ok((shell_quote(&relative), sftp))
    } else {
        Ok((format!("\"$HOME\"/{}", shell_quote(&relative)), sftp))
    }
}

fn health_command(binary: &str) -> String {
    format!("if [ ! -e {binary} ] && [ ! -L {binary} ]; then echo missing; else {binary} --ssh-service status; fi")
}

fn parse_state(output: &str) -> SshResult<&str> {
    match output.trim() {
        s @ ("missing" | "stopped" | "running" | "busy" | "managed") => Ok(s),
        _ => Err(fail("unverified remote service status")),
    }
}

fn start_command(binary: &str, port: u16) -> String {
    format!(
        r#"umask 077
[ "$({binary} --ssh-service status)" = stopped ] || exit 1
nohup {binary} --listen 127.0.0.1:{port} --bind local --direct-only --tls </dev/null >/dev/null 2>&1 &
for i in 1 2 3 4 5 6 7 8; do
  sleep 1
  case "$({binary} --ssh-service status)" in running|busy) echo running; exit 0;; esac
done
exit 1"#
    )
}

fn upload_supported(os: &str, arch: &str) -> bool {
    let system = match std::env::consts::OS {
        "macos" => "darwin",
        v => v,
    };
    matches!(system, "linux" | "darwin")
        && os == system
        && arch == normalize_arch(std::env::consts::ARCH)
}

impl SshManager {
    pub async fn bootstrap(&self, opts: BootstrapOptions) -> SshResult<BootstrapResult> {
        let _reservation = self
            .deployment
            .try_lock()
            .map_err(|_| fail("another deployment is active"))?;
        tokio::time::timeout(Duration::from_secs(115), self.install(opts))
            .await
            .map_err(|_| fail("deployment timed out, check remote status before retrying"))?
    }

    async fn upload(&self, handle: &Handle<ClientHandler>, path: &str) -> SshResult<()> {
        let bin = std::env::current_exe().map_err(|_| fail("sidecar unavailable"))?;
        if bin.file_name().is_none_or(|name| name != "proverd") {
            return Err(fail("expected local proverd"));
        }
        let mut src = tokio::fs::File::open(bin)
            .await
            .map_err(|_| fail("unable to read sidecar"))?;
        let size = src
            .metadata()
            .await
            .map_err(|_| fail("unknown sidecar size"))?
            .len();
        if !(1..=512 * 1024 * 1024).contains(&size) {
            return Err(fail("invalid sidecar size"));
        }
        let mut channel = handle
            .channel_open_session()
            .await
            .map_err(|_| fail("SFTP unavailable"))?;
        channel
            .request_subsystem(true, "sftp")
            .await
            .map_err(|_| fail("SFTP unavailable"))?;
        expect_success(&mut channel).await?;
        let client = SftpSession::new(channel.into_stream())
            .await
            .map_err(|_| fail("SFTP session failed"))?;
        let mut file = client
            .open_with_flags(
                path,
                OpenFlags::CREATE | OpenFlags::WRITE | OpenFlags::EXCLUDE,
            )
            .await
            .map_err(|_| fail("cannot create deployment file"))?;
        let count = tokio::io::copy(&mut src, &mut file)
            .await
            .map_err(|_| fail("upload failed"))?;
        file.shutdown()
            .await
            .map_err(|_| fail("SFTP flush failed"))?;
        let _ = client.close().await;
        if count != size {
            return Err(fail("incomplete sidecar upload"));
        }
        Ok(())
    }

    async fn install(&self, opts: BootstrapOptions) -> SshResult<BootstrapResult> {
        if !opts.local_binary_path.is_empty() {
            return Err(fail("custom sidecar uploads are disabled"));
        }
        let (target, hc) = self.resolve_target(&opts.target_id).await?;
        let (binary, path) = binary_expr(&target.remote_bin_path)?;
        let handle = self.get_or_connect_handle(&target.id, &hc, 0).await?;
        let uname = self.exec_on_handle(&handle, "uname -s && uname -m").await?;
        let mut parts = uname.split_whitespace();
        let remote_os = parts
            .next()
            .ok_or_else(|| fail("missing OS"))?
            .to_ascii_lowercase();
        let remote_arch = normalize_arch(parts.next().ok_or_else(|| fail("missing architecture"))?);
        let state = self
            .exec_on_handle(&handle, &health_command(&binary))
            .await?;
        let state = parse_state(&state)?;
        let uploaded = state == "missing" || opts.force_upgrade;
        if uploaded {
            // Upgrading from a machine with a different ABI, or swapping a
            // binary under a running service, requires an explicit local install.
            if !matches!(state, "missing" | "stopped") {
                return Err(fail("stop the idle remote host before upgrading"));
            }
            if !upload_supported(&remote_os, &remote_arch) {
                return Err(fail("install a matching proverd on the target platform"));
            }
            let suffix = format!(".upload-{}", rand_hex(16));
            let stage = format!("{binary}{suffix}");
            self.exec_on_handle(
                &handle,
                &format!("umask 077; mkdir -p \"$(dirname {binary})\""),
            )
            .await?;
            self.upload(&handle, &format!("{path}{suffix}")).await?;
            let guard = if state == "missing" {
                format!("[ ! -e {binary} ] && [ ! -L {binary} ]")
            } else {
                format!("[ -f {binary} ] && [ ! -L {binary} ] && [ \"$({binary} --ssh-service status)\" = stopped ]")
            };
            let promote=format!(
                "chmod 0700 {stage} && {stage} --version >/dev/null && [ \"$({stage} --ssh-service status)\" = stopped ] && {guard} && mv -f {stage} {binary}"
            );
            if self.exec_on_handle(&handle, &promote).await.is_err() {
                let _ = self
                    .exec_on_handle(&handle, &format!("rm -f {stage}"))
                    .await;
                return Err(fail("remote host changed or sidecar verification failed"));
            }
        }
        let version = self
            .exec_on_handle(&handle, &format!("{binary} --version"))
            .await?;
        let remote_version = version
            .strip_prefix("proverd ")
            .and_then(|v| v.split_whitespace().next())
            .filter(|v| {
                v.len() <= 64
                    && v.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b".-+".contains(&b))
            })
            .ok_or_else(|| fail("unrecognized proverd version"))?
            .to_owned();
        let status = if matches!(state, "missing" | "stopped") {
            let port = if opts.remote_port == 0 {
                7420
            } else {
                opts.remote_port
            };
            let started = self
                .exec_on_handle(&handle, &start_command(&binary, port))
                .await?;
            parse_state(&started)?.to_string()
        } else {
            state.to_owned()
        };
        if !matches!(status.as_str(), "running" | "busy" | "managed") {
            return Err(fail("startup unconfirmed"));
        }
        Ok(BootstrapResult {
            target_id: target.id,
            remote_os,
            remote_arch,
            remote_bin_path: target.remote_bin_path,
            remote_version,
            uploaded,
            started: true,
            status,
        })
    }

    pub async fn remote_service(
        &self,
        target_id: &str,
        action: RemoteServiceAction,
    ) -> SshResult<String> {
        if matches!(
            action,
            RemoteServiceAction::Upgrade | RemoteServiceAction::Start
        ) {
            let result = self
                .bootstrap(BootstrapOptions {
                    target_id: target_id.into(),
                    force_upgrade: action == RemoteServiceAction::Upgrade,
                    ..Default::default()
                })
                .await?;
            return Ok(result.status);
        }
        let _reservation = self
            .deployment
            .try_lock()
            .map_err(|_| fail("another deployment is active"))?;
        let (target, hc) = self.resolve_target(target_id).await?;
        let (binary, _) = binary_expr(&target.remote_bin_path)?;
        let handle = self.get_or_connect_handle(&target.id, &hc, 0).await?;
        let status = self
            .exec_on_handle(&handle, &health_command(&binary))
            .await?;
        let status = parse_state(&status)?;
        match action {
            RemoteServiceAction::Status => Ok(status.to_owned()),
            RemoteServiceAction::Stop if status == "running" => {
                let stopped = self
                    .exec_on_handle(&handle, &format!("{binary} --ssh-service stop"))
                    .await?;
                if stopped.trim() != "stopped" {
                    return Err(fail("stop unconfirmed"));
                }
                Ok("stopped".into())
            }
            RemoteServiceAction::Stop if status == "stopped" => Ok("stopped".into()),
            RemoteServiceAction::Clean if status == "stopped" => {
                // Only remove the old launcher's own regular log. No recursive
                // removal, no pid file signals and no following directory links.
                self.exec_on_handle(&handle,r#"cd "$HOME" && [ ! -L .prover ] && [ ! -L .prover/logs ] && rm -f .prover/logs/proverd.log"#).await?;
                Ok("log cleared".into())
            }
            _ => Err(fail("remote host is unavailable, managed or busy")),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn deployment_validates_platform_and_uses_only_verified_loopback() {
        assert!(!upload_supported("different", "different"));
        assert!(binary_expr("/").is_err());
        assert!(binary_expr("~/.prover/bin/other").is_err());
        let (bin, _) = binary_expr("~/.prover/bin/proverd").unwrap();
        let start = start_command(&bin, 7420);
        assert!(start.contains("127.0.0.1:7420 --bind local --direct-only --tls"));
        assert!(start.contains("--ssh-service status"));
        assert!(!start.contains("kill ") && !start.contains("pid"));
        assert!(parse_state("inactive").is_err());
        assert!(parse_state("running\nbusy").is_err());
        assert_eq!(parse_state("busy\n").unwrap(), "busy");
    }
}
