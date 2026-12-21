use crate::field;
use anyhow::{bail, ensure, Context, Result};
use serde_json::{json, Value};
use std::{
    env, fs,
    net::TcpStream,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tungstenite::{connect, stream::MaybeTlsStream, Message, WebSocket};
use url::Url;

fn executable(path: &Path) -> bool {
    if !path.is_absolute() || !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        path.metadata()
            .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn binary() -> Option<PathBuf> {
    if let Some(path) = env::var_os("PRISM_ROVER_BROWSER") {
        return Some(PathBuf::from(path)).filter(|p| executable(p));
    }
    #[cfg(windows)]
    let names = ["chrome.exe", "msedge.exe", "chromium.exe"];
    #[cfg(not(windows))]
    let names = [
        "chromium",
        "google-chrome",
        "chromium-browser",
        "google-chrome-stable",
        "microsoft-edge",
    ];
    let mut dirs: Vec<_> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    // Desktop launches often omit browsers from PATH.
    #[cfg(windows)]
    for key in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Some(root) = env::var_os(key).map(PathBuf::from) {
            dirs.extend(
                [
                    "Google/Chrome/Application",
                    "Microsoft/Edge/Application",
                    "Chromium/Application",
                ]
                .map(|p| root.join(p)),
            );
        }
    }
    #[cfg(target_os = "linux")]
    dirs.extend(["/usr/bin", "/usr/local/bin", "/snap/bin"].map(PathBuf::from));
    #[cfg(target_os = "macos")]
    {
        let locations = std::iter::once(PathBuf::from("/Applications"))
            .chain(env::var_os("HOME").map(|home| PathBuf::from(home).join("Applications")));
        for root in locations {
            for name in ["Google Chrome", "Microsoft Edge", "Chromium"] {
                let app = root.join(format!("{name}.app/Contents/MacOS/{name}"));
                if executable(&app) {
                    return Some(app);
                }
            }
        }
        dirs.extend(["/opt/homebrew/bin", "/usr/local/bin"].map(PathBuf::from));
    }
    for dir in dirs {
        for name in names {
            let path = dir.join(name);
            if executable(&path) {
                return Some(path);
            }
        }
    }
    let cache = PathBuf::from(env::var_os("HOME")?).join(".cache/ms-playwright");
    fs::read_dir(cache)
        .ok()?
        .flatten()
        .map(|d| d.path().join("chrome-linux64/chrome"))
        .filter(|p| executable(p))
        .max()
}
fn preview(s: &str) -> Result<Url> {
    let u = Url::parse(s)?;
    ensure!(
        u.scheme() == "http"
            && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
            && u.username().is_empty()
            && u.password().is_none()
            && u.port().is_some_and(|p| p > 0),
        "Use a local HTTP preview with an explicit port"
    );
    Ok(u)
}

struct Profile(Child, tempfile::TempDir);
impl Drop for Profile {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
pub struct Browser {
    socket: WebSocket<MaybeTlsStream<TcpStream>>,
    _profile: Profile,
    session: Option<String>,
    id: u64,
    origin: String,
    logs: Vec<String>,
    network_errors: Vec<Value>,
}
impl Drop for Browser {
    fn drop(&mut self) {
        let _ = self
            .socket
            .send(Message::text(r#"{"id":0,"method":"Browser.close"}"#));
        for _ in 0..10 {
            if matches!(self._profile.0.try_wait(), Ok(Some(_))) {
                break;
            }
            thread::sleep(Duration::from_millis(30));
        }
    }
}
impl Browser {
    pub fn open(s: &str) -> Result<Self> {
        let url = preview(s)?;
        let origin = url.origin().ascii_serialization();
        let dir = tempfile::tempdir()?;
        let child = Command::new(binary().context("Install Chromium or set PRISM_ROVER_BROWSER")?)
            .args([
                "--headless=new",
                "--no-first-run",
                "--disable-background-networking",
                "--disable-sync",
                "--disable-extensions",
                "--disable-component-update",
                "--no-default-browser-check",
                "--remote-debugging-port=0",
                "--remote-debugging-address=127.0.0.1",
                "--window-size=1100,720",
                "--disable-dev-shm-usage",
                "--proxy-server=127.0.0.1:0",
            ])
            .arg(format!(
                "--proxy-bypass-list=<-loopback>;{}",
                url.host_str().unwrap().to_owned() + ":" + &url.port().unwrap().to_string()
            ))
            .arg(format!("--user-data-dir={}", dir.path().display()))
            .arg("about:blank")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?;
        let mut profile = Profile(child, dir);
        let start = Instant::now();
        let (port, path) = loop {
            if let Ok(raw) = fs::read_to_string(profile.1.path().join("DevToolsActivePort")) {
                let mut lines = raw.lines();
                if let (Some(p), Some(path)) = (lines.next(), lines.next()) {
                    break (p.parse::<u16>()?, path.to_owned());
                }
            }
            ensure!(
                profile.0.try_wait()?.is_none() && start.elapsed().as_secs() < 7,
                "Chromium did not start"
            );
            thread::sleep(Duration::from_millis(50));
        };
        let (mut socket, _) = connect(format!("ws://127.0.0.1:{port}{path}"))?;
        if let MaybeTlsStream::Plain(t) = socket.get_mut() {
            t.set_read_timeout(Some(Duration::from_secs(5)))?;
            t.set_write_timeout(Some(Duration::from_secs(3)))?;
        }
        let mut b = Self {
            socket,
            _profile: profile,
            id: 0,
            session: None,
            origin,
            logs: vec![],
            network_errors: vec![],
        };
        b.call("Browser.setDownloadBehavior", json!({"behavior":"deny"}))?;
        let info = b.call("Target.getTargets", json!({}))?;
        let target = info["targetInfos"]
            .as_array()
            .and_then(|a| a.iter().find(|t| t["type"] == "page"))
            .context("no page")?;
        let attached = b.call(
            "Target.attachToTarget",
            json!({"targetId":target["targetId"],"flatten":true}),
        )?;
        b.session = Some(field(&attached, "sessionId")?.to_owned());
        for method in [
            "Page.enable",
            "Runtime.enable",
            "Log.enable",
            "Network.enable",
            "Fetch.enable",
        ] {
            b.call(method, json!({}))?;
        }
        b.call(
            "Page.addScriptToEvaluateOnNewDocument",
            json!({"source":"window.open=()=>null"}),
        )?;
        let nav = b.call("Page.navigate", json!({"url":url.as_str()}))?;
        ensure!(nav["errorText"].is_null(), "Cannot open preview");
        Ok(b)
    }
    pub fn pump(&mut self) -> Result<()> {
        self.call("Page.getFrameTree", json!({}))?;
        Ok(())
    }
    fn send(&mut self, method: &str, params: Value) -> Result<u64> {
        self.id += 1;
        let mut msg = json!({"id":self.id,"method":method,"params":params});
        if let Some(s) = &self.session {
            msg["sessionId"] = json!(s);
        }
        self.socket.send(Message::text(msg.to_string()))?;
        Ok(self.id)
    }
    fn call(&mut self, method: &str, params: Value) -> Result<Value> {
        let id = self.send(method, params)?;
        let start = Instant::now();
        loop {
            ensure!(start.elapsed().as_secs() < 6, "preview timed out");
            let msg = self.socket.read()?;
            if !msg.is_text() {
                continue;
            }
            let mut m: Value = serde_json::from_str(msg.to_text()?)?;
            if m["id"] == id {
                ensure!(m["error"].is_null(), "Chromium rejected {method}");
                return Ok(m["result"].take());
            }
            let p = &m["params"];
            let log = match m["method"].as_str() {
                Some("Fetch.requestPaused") => {
                    let u = p["request"]["url"].as_str().unwrap_or_default();
                    if preview(u).is_ok_and(|url| url.origin().ascii_serialization() == self.origin)
                    {
                        self.send("Fetch.continueRequest", json!({"requestId":p["requestId"]}))?;
                    } else {
                        self.send(
                            "Fetch.failRequest",
                            json!({"requestId":p["requestId"],"errorReason":"BlockedByClient"}),
                        )?;
                    }
                    None
                }
                Some("Runtime.exceptionThrown") => {
                    p["exceptionDetails"]["exception"]["description"].as_str()
                }
                Some("Runtime.consoleAPICalled")
                    if matches!(p["type"].as_str(), Some("error" | "warning")) =>
                {
                    p["args"][0]["value"].as_str()
                }
                Some("Log.entryAdded") if p["entry"]["level"] == "error" => {
                    p["entry"]["text"].as_str()
                }
                Some("Network.responseReceived") => {
                    let status = p["response"]["status"].as_u64().unwrap_or(200);
                    let url = p["response"]["url"].as_str().unwrap_or_default();
                    if status >= 400 && !crate::sensitive(url) {
                        if self.network_errors.len() >= 24 {
                            self.network_errors.remove(0);
                        }
                        self.network_errors.push(json!({
                            "kind": "http_error",
                            "status": status,
                            "statusText": p["response"]["statusText"].as_str().unwrap_or_default(),
                            "url": url.chars().take(300).collect::<String>(),
                            "mimeType": p["response"]["mimeType"].as_str().unwrap_or_default(),
                        }));
                    }
                    None
                }
                Some("Network.loadingFailed") => {
                    let err_text = p["errorText"].as_str().unwrap_or("request failed");
                    if !crate::sensitive(err_text) {
                        if self.network_errors.len() >= 24 {
                            self.network_errors.remove(0);
                        }
                        self.network_errors.push(json!({
                            "kind": "network_failed",
                            "errorText": err_text.chars().take(300).collect::<String>(),
                            "requestId": p["requestId"].as_str().unwrap_or_default(),
                        }));
                    }
                    None
                }
                Some("Page.javascriptDialogOpening") => {
                    self.send("Page.handleJavaScriptDialog", json!({"accept":false}))?;
                    Some("Dialog dismissed")
                }
                _ => None,
            };
            if let Some(s) = log.filter(|s| !crate::sensitive(s)) {
                if self.logs.len() == 12 {
                    self.logs.remove(0);
                }
                self.logs.push(s.chars().take(300).collect())
            }
        }
    }
    fn evaluate(&mut self, a: &Value) -> Result<Value> {
        let frame = self.call("Page.getFrameTree", json!({}))?;
        let world = self.call(
            "Page.createIsolatedWorld",
            json!({"frameId":frame["frameTree"]["frame"]["id"],"worldName":"prism-preview"}),
        )?;
        let expression = format!(
            "({})({},{})",
            include_str!("preview.js").trim_end().trim_end_matches(';'),
            a,
            json!(self.origin)
        );
        let res=self.call("Runtime.evaluate",json!({"contextId":world["executionContextId"],"expression":expression,"returnByValue":true}))?;
        let v = &res["result"]["value"];
        ensure!(v.is_object(), "Preview changed. Refresh and try again");
        if let Some(e) = v["error"].as_str() {
            bail!("{e}")
        }
        Ok(v.clone())
    }
    pub fn perform(&mut self, op: &str, a: &Value) -> Result<Value> {
        if op == "console_logs" {
            let _ = self.pump();
            return Ok(json!({
                "consoleLogs": self.logs,
                "networkErrors": self.network_errors,
            }));
        }
        if op == "visual_snapshot" {
            let check = self.evaluate(&json!({"op":"inspect"}))?;
            if check["sensitive"] == true {
                return Ok(check);
            }
            let shot = self.call(
                "Page.captureScreenshot",
                json!({"format":"png","captureBeyondViewport":false}),
            )?;
            return Ok(json!({
                "url": self.origin,
                "title": check["title"],
                "imageBase64": shot["data"],
                "format": "png",
                "consoleLogs": self.logs,
                "networkErrors": self.network_errors,
            }));
        }
        if op == "design_pick" {
            let v = self.evaluate(a)?;
            if v["sensitive"] == true {
                return Ok(v);
            }
            let mut picked = v["picked"].clone();
            let bx = picked["boundingBox"]["x"].as_f64().unwrap_or(0.0);
            let by = picked["boundingBox"]["y"].as_f64().unwrap_or(0.0);
            let bw = picked["boundingBox"]["width"].as_f64().unwrap_or(320.0).max(1.0);
            let bh = picked["boundingBox"]["height"].as_f64().unwrap_or(180.0).max(1.0);
            let shot = self.call(
                "Page.captureScreenshot",
                json!({
                    "format": "png",
                    "clip": { "x": bx, "y": by, "width": bw, "height": bh, "scale": 1 }
                }),
            )?;
            picked["screenshotBase64"] = shot["data"].clone();
            picked["width"] = json!(bw as i32);
            picked["height"] = json!(bh as i32);
            picked["consoleLogs"] = json!(self.logs);
            picked["networkErrors"] = json!(self.network_errors);
            return Ok(picked);
        }
        if matches!(op, "fill" | "click" | "scroll") {
            if op == "fill" {
                field(a, "text")?;
            }
            let v = self.evaluate(a)?;
            ensure!(
                v["loading"] != true,
                "Page is loading. Refresh before interacting"
            );
            if v["sensitive"] == true {
                return Ok(v);
            }
        }
        let mut out = json!(null);
        for _ in 0..16 {
            thread::sleep(Duration::from_millis(80));
            out = self.evaluate(&json!({"op":"inspect"}))?;
            if out["loading"] != true {
                break;
            }
        }
        ensure!(out["loading"] != true, "Preview still loading");
        if out["sensitive"] != true {
            let shot = self.call(
                "Page.captureScreenshot",
                json!({"format":"jpeg","quality":65,"captureBeyondViewport":false}),
            )?;
            let check = self.evaluate(&json!({"op":"inspect"}))?;
            if check["sensitive"] == true {
                return Ok(check);
            }
            out = check;
            out["image"] = shot["data"].clone();
            out["logs"] = json!(self.logs);
            out["networkErrors"] = json!(self.network_errors);
        }
        Ok(out)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn browser_must_be_an_absolute_executable_file() {
        assert!(!executable(Path::new("./chromium")));
        assert!(executable(&env::current_exe().unwrap()));
        let dir = tempfile::tempdir().unwrap();
        assert!(!executable(dir.path()));
        #[cfg(unix)]
        {
            let plain = dir.path().join("chromium");
            fs::write(&plain, b"plain").unwrap();
            assert!(!executable(&plain));
        }
    }
    #[test]
    fn restrict_origin() {
        for u in [
            "https://example.com",
            "file:///etc/passwd",
            "http://localhost:3000@example.org",
            "http://evil.localhost:8080",
            "http://127.0.0.1:0",
        ] {
            assert!(preview(u).is_err());
        }
        assert!(preview("http://localhost:3000/home").is_ok());
    }
}
