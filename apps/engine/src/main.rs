mod agents;
mod browser;
#[cfg(target_os = "linux")]
mod desktop;

use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    env, fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};
use tungstenite::{client::IntoClientRequest, connect, Message};

fn main() -> Result<()> {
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
        return serve(rt, Path::new(&path));
    }
    bail!("no matching managed host")
}

fn serve(rt: Value, path: &Path) -> Result<()> {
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
    let (mut conn, _) = connect(request)?;
    let build = option_env!("ROVER_BUILD").unwrap_or("1").parse::<u64>()?;
    conn.send(Message::text(
        json!({"jsonrpc":"2.0","method":"core.register","params":{"build":build},"id":1})
            .to_string(),
    ))?;
    let mut engine = Engine::default();
    let log = path.with_file_name("automation.jsonl");
    loop {
        // While a preview is open keep processing intercepted requests even
        // between UI snapshots (e.g. lazy imports and async test results).
        if let tungstenite::stream::MaybeTlsStream::Plain(t) = conn.get_mut() {
            let timeout = matches!(engine.target, Some(Target::Browser(_)))
                .then(|| std::time::Duration::from_millis(150));
            t.set_read_timeout(timeout)?;
        }
        let message = match conn.read() {
            Err(tungstenite::Error::Io(e))
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                if let Some(Target::Browser(browser)) = &mut engine.target {
                    browser.pump()?
                }
                continue;
            }
            other => other?,
        };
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
        let p = &frame["params"];
        let mut result = json!({"id":p["id"]});
        match engine.run(&p["action"], &log) {
            Ok(r) => result["result"] = r,
            Err(e) => result["error"] = json!(e.to_string()),
        }
        conn.send(Message::text(
            json!({"jsonrpc":"2.0","method":"core.reply","params":result}).to_string(),
        ))?;
    }
    Ok(())
}

enum Target {
    Browser(Box<browser::Browser>),
    #[cfg(target_os = "linux")]
    Computer(desktop::Window),
}
#[derive(Default)]
struct Engine {
    target: Option<Target>,
    audit: Vec<Value>,
}
impl Engine {
    fn run(&mut self, a: &Value, log: &Path) -> Result<Value> {
        let op = a["op"].as_str().context("operation required")?;
        let kind = match self.target {
            Some(Target::Browser(_)) => "browser",
            #[cfg(target_os = "linux")]
            Some(Target::Computer(_)) => "computer",
            None => a["kind"].as_str().unwrap_or(""),
        };
        let res = self.dispatch(op, a);
        if matches!(
            op,
            "start"
                | "stop"
                | "pause"
                | "resume"
                | "click"
                | "fill"
                | "scroll"
                | "assert"
                | "design_pick"
                | "visual_snapshot"
        ) {
            let entry = json!({"time":SystemTime::now().duration_since(UNIX_EPOCH)?.as_secs(),"kind":kind,"op":op,"ok":res.as_ref().is_ok_and(|r|r["sensitive"]!=true && r["passed"]!=false)});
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
    fn dispatch(&mut self, op: &str, a: &Value) -> Result<Value> {
        match op {
            "login" => return agents::login(field(a, "target")?),
            "capabilities" => {
                return Ok(
                    json!({"browser":browser::binary().is_some(),"computer":cfg!(target_os="linux")}),
                )
            }
            #[cfg(target_os = "linux")]
            "windows" => return desktop::windows(),
            "start" => {
                ensure!(self.target.is_none(), "session already active");
                self.target = Some(match a["kind"].as_str() {
                    Some("browser") => {
                        Target::Browser(Box::new(browser::Browser::open(field(a, "url")?)?))
                    }
                    #[cfg(target_os = "linux")]
                    Some("computer") => {
                        Target::Computer(desktop::Window::open(field(a, "target")?)?)
                    }
                    _ => bail!("unsupported target"),
                });
            }
            "stop" => {
                self.target = None;
                return Ok(json!({"stopped":true}));
            }
            "pause" => return Ok(json!({"paused":true})),
            "inspect"
            | "resume"
            | "assert"
            | "fill"
            | "click"
            | "scroll"
            | "design_pick"
            | "console_logs"
            | "visual_snapshot" => {}
            _ => bail!("unsupported operation"),
        }
        let result = match self.target.as_mut().context("no session")? {
            Target::Browser(b) => b.perform(op, a),
            #[cfg(target_os = "linux")]
            Target::Computer(w) => w.perform(op, a),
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

fn field<'a>(a: &'a Value, key: &str) -> Result<&'a str> {
    a[key]
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 2048)
        .context("missing or too long parameter")
}
fn sensitive(s: &str) -> bool {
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
        "verification code",
        "one-time",
        "secret",
        "token",
        "api key",
        "api_key",
        "密码",
        "验证码",
        "银行卡",
        "密钥",
    ]
    .iter()
    .any(|w| value.contains(w))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn redact() {
        assert!(sensitive("Password text"));
        assert!(sensitive("输入验证码"));
        assert!(!sensitive("Search"));
    }
    #[test]
    fn audit_has_no_payload() {
        let mut e = Engine::default();
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("log");
        assert!(e
            .run(&json!({"op":"fill","text":"private message"}), &p)
            .is_err());
        assert!(!fs::read_to_string(p).unwrap().contains("private message"));
    }
}
