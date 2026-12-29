//! A single daemon-owned sleep inhibitor. No handle is persisted or inherited
//! by the next host process. A closed UI cannot renew its app lease.
use crate::rpc::DaemonHandles;
use rover_net::{ClientConn, RpcServer};
use std::{
    sync::{Arc, Mutex, Weak},
    time::Duration,
};
use tokio::sync::Notify;

#[derive(Default)]
pub struct Power {
    apps: Mutex<Vec<Weak<ClientConn>>>,
    changed: Notify,
}

impl Power {
    pub fn app_connected(&self, client: &Arc<ClientConn>) {
        if !client.local || client.is_closed() {
            return;
        }
        let mut clients = self.apps.lock().expect("app pulse lock");
        clients.retain(live);
        let current = Arc::downgrade(client);
        if !clients.iter().any(|c| c.ptr_eq(&current)) {
            clients.push(current);
            self.changed();
        }
    }
    pub fn changed(&self) {
        self.changed.notify_one();
    }

    fn open(&self) -> bool {
        let mut clients = self.apps.lock().expect("app pulse lock");
        clients.retain(live);
        !clients.is_empty()
    }
}

fn live(app: &Weak<ClientConn>) -> bool {
    app.upgrade().is_some_and(|conn| !conn.is_closed())
}

fn wants_lock(policy: &str, desktop: bool, work: bool) -> bool {
    match policy {
        "engine" => true,
        "app" => desktop,
        "tasks" => work,
        _ => false,
    }
}

async fn has_work(h: &DaemonHandles, server: &Weak<RpcServer>, job: bool) -> bool {
    if job
        || h.agent.has_active_work()
        || h.agent.has_extension_writes()
        || h.workflows.active_count() != 0
        || h.git.has_work()
    {
        return true;
    }
    if let Some(s) = server.upgrade() {
        return s.pty.active_count() != 0 || s.engine.busy().await;
    }
    false
}

pub async fn monitor(h: Arc<DaemonHandles>, server: Weak<RpcServer>) {
    let mut stop = h.shutdown_rx.clone();
    let mut lease: Option<os::Lease> = None;
    let mut retry = None;
    while !*stop.borrow() {
        let (policy, job) = h.desk.power_request();
        let needed = wants_lock(
            &policy,
            policy == "app" && h.power.open(),
            policy == "tasks" && has_work(&h, &server, job).await,
        );
        if lease.as_mut().is_some_and(|l| !l.alive()) {
            lease = None;
        }
        if !needed {
            lease = None;
            retry = None;
        } else if lease.is_none() && retry.is_none_or(|after| tokio::time::Instant::now() >= after)
        {
            let result = tokio::select! {
                biased;
                _ = stop.changed() => break,
                _ = h.power.changed.notified() => continue,
                value = tokio::time::timeout(Duration::from_secs(4), os::acquire()) => value,
            };
            lease = result.ok().flatten();
            retry = lease
                .is_none()
                .then(|| tokio::time::Instant::now() + Duration::from_secs(30));
        }
        if let Some(version) =
            h.desk
                .power_status(&policy, lease.is_some(), needed && lease.is_none())
        {
            h.agent.bus.publish_ephemeral(
                rover_protocol::EVENT_DESK_CHANGED,
                &serde_json::json!({"version":version}),
            );
        }
        let periodic = matches!(policy.as_str(), "app" | "tasks" | "engine");
        let interval = if policy == "engine" { 30 } else { 1 };
        tokio::select! {
            _ = stop.changed() => break,
            _ = h.power.changed.notified() => {retry = None;},
            _ = tokio::time::sleep(Duration::from_secs(interval)), if periodic => {}
        }
    }
    drop(lease);
}

#[cfg(target_os = "linux")]
mod os {
    use zbus::{zvariant::OwnedFd, Connection};
    pub(super) struct Lease {
        _fd: OwnedFd,
        connection: Connection,
    }
    impl Lease {
        pub(super) fn alive(&mut self) -> bool {
            !self.connection.is_closed()
        }
    }
    pub(super) async fn acquire() -> Option<Lease> {
        let connection = Connection::system().await.ok()?;
        // logind owns the other end of the pipe. Only block automatic idle
        // actions, never lid switches, explicit suspend or shutdown.
        let reply = connection
            .call_method(
                Some("org.freedesktop.login1"),
                "/org/freedesktop/login1",
                Some("org.freedesktop.login1.Manager"),
                "Inhibit",
                &(
                    "idle",
                    "PrismRover",
                    "User-requested background work",
                    "block",
                ),
            )
            .await
            .ok()?;
        let fd: OwnedFd = reply.body().deserialize().ok()?;
        Some(Lease {
            _fd: fd,
            connection,
        })
    }
}

#[cfg(target_os = "macos")]
mod os {
    use std::process::{Child, Command, Stdio};
    pub(super) struct Lease(Child);
    impl Lease {
        pub(super) fn alive(&mut self) -> bool {
            matches!(self.0.try_wait(), Ok(None))
        }
    }
    pub(super) async fn acquire() -> Option<Lease> {
        let child = Command::new("/usr/bin/caffeinate")
            .env_clear()
            .args(["-i", "-w", &std::process::id().to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .ok()?;
        let mut lease = Lease(child);
        tokio::time::sleep(std::time::Duration::from_millis(80)).await;
        lease.alive().then_some(lease)
    }
    impl Drop for Lease {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

#[cfg(target_os = "windows")]
mod os {
    use std::sync::mpsc;
    const CONTINUOUS: u32 = 0x80000000;
    const SYSTEM_REQUIRED: u32 = 1;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn SetThreadExecutionState(flags: u32) -> u32;
    }
    pub(super) struct Lease {
        stop: mpsc::Sender<()>,
        thread: Option<std::thread::JoinHandle<()>>,
    }
    impl Lease {
        pub(super) fn alive(&mut self) -> bool {
            self.thread.as_ref().is_some_and(|t| !t.is_finished())
        }
    }
    pub(super) async fn acquire() -> Option<Lease> {
        let (stop, rx) = mpsc::channel();
        let (ready, started) = tokio::sync::oneshot::channel();
        // The execution state is thread-local. Set and reset it on the same
        // dedicated OS thread, including cancellation during startup.
        let thread = std::thread::Builder::new()
            .name("idle-inhibitor".into())
            .spawn(move || {
                // SAFETY: fixed documented flags only, no pointers, no display request.
                if unsafe { SetThreadExecutionState(CONTINUOUS | SYSTEM_REQUIRED) } == 0 {
                    return;
                }
                if ready.send(()).is_ok() {
                    let _ = rx.recv();
                }
                // SAFETY: clear this thread's own idle requirement.
                unsafe {
                    SetThreadExecutionState(CONTINUOUS);
                }
            })
            .ok()?;
        let lease = Lease {
            stop,
            thread: Some(thread),
        };
        started.await.ok()?;
        Some(lease)
    }
    impl Drop for Lease {
        fn drop(&mut self) {
            let _ = self.stop.send(());
            if let Some(t) = self.thread.take() {
                let _ = t.join();
            }
        }
    }
}
#[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
mod os {
    pub(super) struct Lease;
    impl Lease {
        pub(super) fn alive(&mut self) -> bool {
            false
        }
    }
    pub(super) async fn acquire() -> Option<Lease> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn system_is_the_fail_safe_and_task_and_app_are_distinct() {
        for mode in ["", "system", "invalid"] {
            assert!(!wants_lock(mode, true, true));
        }
        assert!(wants_lock("app", true, false));
        assert!(!wants_lock("app", false, true));
        assert!(wants_lock("tasks", false, true));
        assert!(!wants_lock("tasks", true, false));
        assert!(wants_lock("engine", false, false));
    }

    #[test]
    fn no_phantom_windows_and_no_activity_from_a_peer() {
        use rover_net::ClientRole;
        let p = Power::default();
        let (conn, _rx) = ClientConn::new("owner".into(), true, ClientRole::LocalOwner);
        let (peer, _rx2) = ClientConn::new(
            "mobile".into(),
            false,
            ClientRole::Paired {
                device_id: "peer".into(),
                role: Arc::new(|| "control".into()),
            },
        );
        p.app_connected(&peer);
        assert!(!p.open());
        for _ in 0..50 {
            p.app_connected(&conn);
        }
        assert!(p.open());
        assert_eq!(p.apps.lock().unwrap().len(), 1);
        drop(conn);
        assert!(!p.open());
    }
}
