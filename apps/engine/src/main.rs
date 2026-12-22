mod agents;
mod browser;
mod desktop;

use anyhow::{bail, ensure, Context, Result};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    env, fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};

fn main() -> Result<()> {
    #[cfg(target_os = "linux")]
    if let Some(res) = desktop::linux_virtual::maybe_run_virtual_launch_helper() {
        return res;
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .context("build tokio runtime")?;
    rt.block_on(async_main())
}

async fn async_main() -> Result<()> {
    let mut args = env::args_os().skip(1);
    let instance = args.next().context("missing session instance")?;
    for path in args {
        let Ok(data) = fs::read(&path) else { continue };
        let Ok(rt) = serde_json::from_slice::<Value>(&data) else {
            continue;
        };
        if rt["instanceId"].as_str() != instance.to_str() || rt["desktopManaged"] != true {
            continue;
        }
        return serve(rt, Path::new(&path)).await;
    }
    bail!("no matching managed host")
}

async fn serve(rt: Value, path: &Path) -> Result<()> {
    let addr = rt["listenAddr"]
        .as_str()
        .context("missing address")?
        .parse::<std::net::SocketAddr>()?;
    ensure!(
        addr.ip().is_loopback() && rt["authDisabled"] != true,
        "requires authenticated loopback"
    );
    let url = format!("ws://{addr}/ws");
    ensure!(rt["localWsUrl"] == url, "unexpected endpoint");
    let mut request = url.into_client_request()?;
    let token = rt["authToken"]
        .as_str()
        .filter(|v| !v.is_empty())
        .context("missing authentication")?;
    request
        .headers_mut()
        .insert("Authorization", format!("Bearer {token}").parse()?);
    request.headers_mut().insert("X-Rover-Engine", "1".parse()?);

    let (ws_stream, _) = connect_async(request).await?;
    let (mut ws_sink, mut ws_rx) = ws_stream.split();
    let build = option_env!("ROVER_BUILD").unwrap_or("1").parse::<u64>()?;
    ws_sink
        .send(Message::Text(
            json!({"jsonrpc":"2.0","method":"core.register","params":{"build":build},"id":1})
                .to_string()
                .into(),
        ))
        .await?;

    let (event_tx, mut event_rx) = tokio::sync::watch::channel(Value::Null);
    let mut engine = Engine::with_events(event_tx);
    let log = path.with_file_name("automation.jsonl");

    let (commands, mut requests) = tokio::sync::mpsc::channel::<Value>(8);
    let (results, mut replies) = tokio::sync::mpsc::channel(8);
    let worker = async {
        while let Some(p) = requests.recv().await {
            let mut result = json!({"id":p["id"]});
            match engine.run(&p["action"], &log).await {
                Ok(r) => result["result"] = r,
                Err(e) => result["error"] = json!(e.to_string()),
            }
            if results.send(result).await.is_err() {
                break;
            }
        }
    };
    tokio::pin!(worker);
    loop {
        tokio::select! {
            _=&mut worker=>break,
            Some(reply)=replies.recv()=>{
                ws_sink.send(Message::Text(json!({"jsonrpc":"2.0","method":"core.reply","params":reply}).to_string().into())).await?;
            }
            Ok(()) = event_rx.changed() => {
                let ev=event_rx.borrow_and_update().clone();
                if ws_sink
                    .send(Message::Text(
                        json!({"jsonrpc":"2.0","method":"core.event","params":ev})
                            .to_string()
                            .into(),
                    ))
                    .await
                    .is_err()
                {
                    break;
                }
            }
            maybe_msg = ws_rx.next() => {
                let Some(msg_res) = maybe_msg else { break };
                let message = msg_res?;
                if message.is_close() {
                    break;
                }
                if !message.is_text() {
                    continue;
                }
                let frame: Value = serde_json::from_str(message.to_text()?)?;
                if frame["id"] == 1 && frame["result"] != true {
                    break;
                }
                if frame["method"] == "core.retire" {
                    break;
                }
                if frame["method"] != "core.request" {
                    continue;
                }
                let p=&frame["params"];
                if commands.try_send(p.clone()).is_err(){
                    ws_sink.send(Message::Text(json!({"jsonrpc":"2.0","method":"core.reply","params":{"id":p["id"],"error":"engine busy"}}).to_string().into())).await?;
                }
            }
        }
    }
    Ok(())
}

enum Target {
    Browser(Box<browser::Browser>),
    Computer(desktop::DesktopSession),
}

#[derive(Default)]
struct Engine {
    target: Option<Target>,
    paused: bool,
    event_tx: Option<tokio::sync::watch::Sender<Value>>,
    audit: Vec<Value>,
}

impl Engine {
    fn with_events(event_tx: tokio::sync::watch::Sender<Value>) -> Self {
        Self {
            target: None,
            paused: false,
            event_tx: Some(event_tx),
            audit: Vec::new(),
        }
    }

    async fn run(&mut self, a: &Value, log: &Path) -> Result<Value> {
        let op = a["op"].as_str().context("operation required")?;
        let kind = match self.target {
            Some(Target::Browser(_)) => "browser",
            Some(Target::Computer(_)) => "computer",
            None => a["kind"].as_str().unwrap_or(""),
        };
        let res = self.dispatch(op, a).await;
        if matches!(
            op,
            "start"
                | "stop"
                | "pause"
                | "resume"
                | "click"
                | "fill"
                | "press_key"
                | "select"
                | "scroll"
                | "navigate"
                | "back"
                | "forward"
                | "reload"
                | "set_viewport"
                | "new_tab"
                | "switch_tab"
                | "close_tab"
                | "stream_start"
                | "stream_stop"
                | "assert"
                | "design_pick"
                | "visual_snapshot"
        ) {
            let entry = json!({
                "time": SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs(),
                "kind": kind,
                "op": op,
                "ok": res.as_ref().is_ok_and(|r| r["sensitive"] != true && r["passed"] != false)
            });
            if self.audit.len() >= 30 {
                self.audit.remove(0);
            }
            self.audit.push(entry.clone());
            use std::io::Write;
            let mut options = fs::OpenOptions::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            if log.metadata().is_ok_and(|m| m.len() > 1_000_000) {
                let _ = fs::rename(log, log.with_extension("previous.jsonl"));
            }
            if let Ok(mut file) = options.create(true).append(true).open(log) {
                let _ = writeln!(file, "{entry}");
            }
        }
        let mut out = res?;
        out["audit"] = json!(self.audit);
        Ok(out)
    }

    async fn dispatch(&mut self, op: &str, a: &Value) -> Result<Value> {
        match op {
            "login" => return agents::login(field(a, "target")?),
            "capabilities" => {
                let desk = desktop::capabilities();
                return Ok(json!({
                    "browser": browser::binary().is_some(),
                    "browserModes": ["dev", "standalone"],
                    "browserProfiles": browser::list_profiles(),
                    "computer": desk["available"].as_bool().unwrap_or(false),
                    "desktop": desk,
                }));
            }
            "windows" => return desktop::windows(),
            "start" => {
                ensure!(self.target.is_none(), "session already active");
                self.paused = false;
                self.target = Some(match a["kind"].as_str() {
                    Some("browser") => {
                        let raw_url = field(a, "url")?;
                        let mode = match a.get("mode").and_then(Value::as_str).unwrap_or("dev") {
                            "standalone" | "web" => browser::BrowserMode::Standalone,
                            _ => browser::BrowserMode::Dev,
                        };
                        let profile = a
                            .get("profile")
                            .and_then(Value::as_str)
                            .unwrap_or("ephemeral");
                        let allowed_origins: Vec<String> = a
                            .get("allowedOrigins")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(Value::as_str)
                                    .map(ToOwned::to_owned)
                                    .collect()
                            })
                            .unwrap_or_default();
                        let vw = a.get("width").and_then(Value::as_i64).unwrap_or(1280);
                        let vh = a.get("height").and_then(Value::as_i64).unwrap_or(800);
                        Target::Browser(Box::new(
                            browser::Browser::open(
                                raw_url,
                                mode,
                                profile,
                                allowed_origins,
                                (vw, vh),
                                self.event_tx.clone(),
                            )
                            .await?,
                        ))
                    }
                    Some("computer") => Target::Computer(desktop::DesktopSession::open(a)?),
                    _ => bail!("unsupported target"),
                });
            }
            "stop" => {
                self.target = None;
                self.paused = false;
                return Ok(json!({ "stopped": true }));
            }
            "pause" => {
                self.paused = true;
                if let Some(Target::Browser(ref mut b)) = self.target {
                    b.stop_screencast().await;
                }
                return Ok(json!({ "paused": true }));
            }
            "resume" => {
                self.paused = false;
            }
            "inspect"
            | "assert"
            | "fill"
            | "click"
            | "hover"
            | "move"
            | "press_key"
            | "select"
            | "scroll"
            | "navigate"
            | "back"
            | "forward"
            | "reload"
            | "set_viewport"
            | "wait_for"
            | "design_pick"
            | "console_logs"
            | "visual_snapshot"
            | "new_tab"
            | "list_tabs"
            | "switch_tab"
            | "close_tab"
            | "stream_start"
            | "stream_stop" => {
                if self.paused
                    && matches!(
                        op,
                        "fill"
                            | "click"
                            | "press_key"
                            | "select"
                            | "scroll"
                            | "navigate"
                            | "back"
                            | "forward"
                            | "reload"
                            | "set_viewport"
                            | "new_tab"
                            | "switch_tab"
                            | "close_tab"
                    )
                {
                    bail!("automation session is paused; resume before performing {op}");
                }
            }
            _ => bail!("unsupported operation"),
        }

        let result = match self.target.as_mut().context("no session")? {
            Target::Browser(b) => b.perform(op, a).await,
            Target::Computer(w) => {
                // AT-SPI blocking D-Bus & X11 calls run synchronously on this single-session engine.
                let mut res = w.perform(op, a);
                if let Ok(ref mut v) = res {
                    v["isolated"] = json!(w.is_isolated());
                }
                res
            }
        };
        if result.is_err() && op == "start" {
            self.target = None;
        }
        let mut out = result?;
        if op == "assert" && out["sensitive"] != true {
            let needle = field(a, "text")?;
            out["passed"] = json!(out["text"].as_str().unwrap_or("").contains(needle));
        }
        Ok(out)
    }
}

pub fn field<'a>(a: &'a Value, key: &str) -> Result<&'a str> {
    a[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 2048)
        .context("missing or too long parameter")
}

/// Detects genuine credential/payment/OTP field labels (for AT-SPI & sensitive control checks)
/// without false-positiving on normal developer terminology like "token" or "iframe".
pub fn sensitive_field_label(s: &str) -> bool {
    let value = s.to_lowercase();
    [
        "password",
        "passwd",
        "passcode",
        "credit card",
        "card number",
        "security code",
        "pin code",
        "cvv",
        "cvc",
        "verification code",
        "one-time code",
        "one-time password",
        "api key",
        "api_key",
        "private key",
        "密码",
        "验证码",
        "银行卡",
        "安全码",
        "私钥",
    ]
    .iter()
    .any(|w| value.contains(w))
}

/// Redacts high-confidence live secret prefixes inside browser console logs without dropping
/// normal developer logs mentioning words like "token".
pub fn sensitive_secret_value(s: &str) -> bool {
    let prefixes = [
        "sk-",
        "sk_live_",
        "sk_test_",
        "ghp_",
        "gho_",
        "github_pat_",
        "AKIA",
        "AIza",
        "-----BEGIN ",
        "Bearer eyJ",
        "xoxb-",
        "xoxp-",
    ];
    prefixes.iter().any(|p| s.contains(p))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_real_credentials_without_false_positives() {
        assert!(sensitive_field_label("Password text"));
        assert!(sensitive_field_label("输入验证码"));
        assert!(!sensitive_field_label("Search"));
        assert!(!sensitive_field_label("Design Token Inspector"));
        assert!(sensitive_secret_value("Authorization: Bearer eyJhbGciOi..."));
        assert!(sensitive_secret_value("key=sk-proj-12345"));
        assert!(!sensitive_secret_value("Rendered 14 design tokens in 2ms"));
    }

    #[tokio::test]
    async fn audit_has_no_payload() {
        let mut e = Engine::default();
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("log");
        assert!(e
            .run(&json!({"op":"fill","text":"private message"}), &p)
            .await
            .is_err());
        assert!(!fs::read_to_string(p).unwrap().contains("private message"));
    }

    #[tokio::test]
    async fn paused_engine_rejects_mutating_ops() {
        let mut e = Engine::default();
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("log");
        let paused = e.run(&json!({"op": "pause"}), &p).await.unwrap();
        assert_eq!(paused["paused"], true);
        let err = e
            .run(&json!({"op": "click", "x": 10, "y": 10}), &p)
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("paused"),
            "expected paused error, got: {err}"
        );
    }
}
