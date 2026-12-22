//! Official-API macOS Computer Use v2 backend (AXUIElement / System Events + screencapture).
//!
//! Uses strictly official macOS APIs — zero private WindowServer symbols:
//! - TCC Accessibility probe (`AXIsProcessTrusted`)
//! - Visible window enumeration & compact UI element tree via JXA (`osascript -l JavaScript`)
//! - Native background semantic actions (`AXPress` / `AXSetValue`) without hijacking cursor
//! - Official window screenshot via `/usr/sbin/screencapture -x -o -l <windowID>`
//! - Password manager blocklist + macOS dangerous key-combo guardrails (`super::safety`).

use super::safety::{check_blocked_key_combo, is_blocked_password_manager};
use crate::{field, sensitive_field_label};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};

const JXA_CHECK_TCC: &str = r#"
ObjC.import('ApplicationServices');
const trusted = $.AXIsProcessTrusted();
JSON.stringify({ accessibilityGranted: Boolean(trusted) });
"#;

const JXA_LIST_WINDOWS: &str = r#"
ObjC.import('CoreGraphics');
ObjC.import('AppKit');
const opts = $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements;
const list = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(opts, $.kCGNullWindowID)) || [];
const out = [];
for (const w of list) {
  const layer = Number(w.kCGWindowLayer || 0);
  if (layer !== 0) continue;
  const owner = String(w.kCGWindowOwnerName || '').trim();
  const title = String(w.kCGWindowName || '').trim();
  const pid = Number(w.kCGWindowOwnerPID || 0);
  const wid = Number(w.kCGWindowNumber || 0);
  const b = w.kCGWindowBounds || {};
  if (!owner || !wid || Number(b.Width || 0) < 80 || Number(b.Height || 0) < 60) continue;
  out.push({ owner, title, pid, windowId: wid });
}
JSON.stringify(out);
"#;

const JXA_INSPECT_AND_ACT: &str = r#"
function run(argv) {
  const req = JSON.parse(argv[0]);
  const se = Application('System Events');
  const procs = se.processes.whose({ unixId: req.pid })();
  if (!procs || procs.length === 0) {
    return JSON.stringify({ error: 'Target application process exited' });
  }
  const proc = procs[0];
  let win = null;
  const wins = proc.windows();
  for (let i = 0; i < wins.length; i++) {
    try {
      const name = String(wins[i].name() || '');
      if (!req.title || name === req.title) { win = wins[i]; break; }
    } catch {}
  }
  if (!win && wins.length > 0) win = wins[0];
  if (!win) {
    return JSON.stringify({ error: 'Window no longer available' });
  }
  let winTitle = '';
  try { winTitle = String(win.name() || ''); } catch {}

  const items = [];
  const lines = [];
  let sensitive = false;
  let visited = 0;
  let targetEl = null;

  function walk(el, path) {
    if (visited >= 600 || items.length >= 160) return;
    visited++;
    let role = '';
    let desc = '';
    let title = '';
    let val = '';
    let enabled = true;
    try { role = String(el.role() || ''); } catch {}
    try { title = String(el.title() || ''); } catch {}
    try { desc = String(el.description() || ''); } catch {}
    try { enabled = Boolean(el.enabled()); } catch {}
    const label = (title || desc || '').trim().slice(0, 120);
    const isSecure = role === 'AXSecureTextField' || /password|passwd|passcode|otp|验证码|密码/i.test(label);
    if (isSecure) {
      sensitive = true;
      lines.push(role + ' · [REDACTED]');
      return;
    }
    if (role === 'AXStaticText' || role === 'AXTextField' || role === 'AXTextArea') {
      try { val = String(el.value() || '').trim().slice(0, 140); } catch {}
    }
    if (label || val) {
      lines.push(role + ' · ' + (label || val));
    }
    const isFill = role === 'AXTextField' || role === 'AXTextArea' || role === 'AXComboBox';
    const isClick = role === 'AXButton' || role === 'AXCheckBox' || role === 'AXRadioButton' || role === 'AXLink' || role === 'AXMenuItem' || role === 'AXTab';
    if (enabled && (isFill || isClick)) {
      const id = path + ':' + role + ':' + label;
      items.push({ id, label: label || role, role, fill: isFill });
      if (req.target && req.target === id) {
        targetEl = { el, isFill, role };
      }
    }
    let children = [];
    try { children = el.uiElements(); } catch {}
    for (let i = 0; i < children.length && visited < 600; i++) {
      walk(children[i], path + '/' + i);
    }
  }
  walk(win, '0');

  if (req.op === 'click') {
    if (sensitive) return JSON.stringify({ sensitive: true });
    if (!targetEl) return JSON.stringify({ error: 'Control unavailable. Refresh first' });
    try {
      targetEl.el.actions.byName('AXPress').perform();
    } catch (e) {
      try { targetEl.el.click(); } catch (e2) {
        return JSON.stringify({ error: 'AXPress failed: ' + String(e2) });
      }
    }
  } else if (req.op === 'fill') {
    if (sensitive) return JSON.stringify({ sensitive: true });
    if (!targetEl || !targetEl.isFill) return JSON.stringify({ error: 'Editable control unavailable' });
    try {
      targetEl.el.value = String(req.text || '');
    } catch (e) {
      return JSON.stringify({ error: 'AXSetValue failed: ' + String(e) });
    }
  } else if (req.op === 'press_key') {
    if (sensitive) return JSON.stringify({ sensitive: true });
    const k = String(req.key || '');
    const mods = req.modifiers || [];
    const using = [];
    for (const m of mods) {
      if (m === 'cmd') using.push('command down');
      if (m === 'ctrl') using.push('control down');
      if (m === 'alt') using.push('option down');
      if (m === 'shift') using.push('shift down');
    }
    try {
      se.keystroke(k, { using });
    } catch (e) {
      return JSON.stringify({ error: 'keystroke failed: ' + String(e) });
    }
  }

  return JSON.stringify({
    title: winTitle || req.owner,
    items,
    text: lines.join('\n').slice(0, 8000),
    sensitive,
    mode: 'background',
  });
}
"#;

fn run_jxa(script: &str, arg: Option<&str>) -> Result<Value> {
    let mut cmd = Command::new("/usr/bin/osascript");
    cmd.args(["-l", "JavaScript", "-e", script]);
    if let Some(a) = arg {
        cmd.arg(a);
    }
    let out = cmd
        .stdin(Stdio::null())
        .stderr(Stdio::piped())
        .stdout(Stdio::piped())
        .output()
        .context("run osascript JXA")?;
    ensure!(
        out.status.success(),
        "macOS JXA failed: {}",
        String::from_utf8_lossy(&out.stderr).trim()
    );
    let raw = String::from_utf8_lossy(&out.stdout);
    serde_json::from_str(raw.trim()).context("parse macOS JXA JSON")
}

fn capture_window_png_base64(window_id: u64) -> Option<String> {
    if window_id == 0 || !Path::new("/usr/sbin/screencapture").is_file() {
        return None;
    }
    let tmp = tempfile::Builder::new()
        .prefix("prismrover-macshot-")
        .suffix(".png")
        .tempfile()
        .ok()?;
    let status = Command::new("/usr/sbin/screencapture")
        .args(["-x", "-o", "-l", &window_id.to_string()])
        .arg(tmp.path())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .ok()?;
    if !status.success() {
        return None;
    }
    let bytes = fs::read(tmp.path()).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(BASE64.encode(bytes))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct MacWindowPin {
    pid: i32,
    owner: String,
    title: String,
    window_id: u64,
}

pub fn capabilities() -> Value {
    let has_osascript = Path::new("/usr/bin/osascript").is_file();
    let has_capture = Path::new("/usr/sbin/screencapture").is_file();
    let tcc_ok = has_osascript
        && run_jxa(JXA_CHECK_TCC, None)
            .ok()
            .and_then(|v| v["accessibilityGranted"].as_bool())
            .unwrap_or(false);
    json!({
        "available": has_osascript,
        "platform": "macos",
        "isolatedVirtualDisplay": false,
        "backgroundA11y": has_osascript && tcc_ok,
        "accessibilityGranted": tcc_ok,
        "screenCaptureAvailable": has_capture,
        "foregroundTakeover": false,
        "note": if tcc_ok {
            "Official macOS AXUIElement + screencapture ready (no private WindowServer symbols)."
        } else {
            "Grant Accessibility (and Screen Recording for screenshots) to PrismRover in System Settings → Privacy & Security."
        },
    })
}

pub fn windows() -> Result<Value> {
    let raw = run_jxa(JXA_LIST_WINDOWS, None)?;
    let mut items = Vec::new();
    for entry in raw.as_array().cloned().unwrap_or_default() {
        let owner = entry["owner"].as_str().unwrap_or("").trim().to_string();
        let title = entry["title"].as_str().unwrap_or("").trim().to_string();
        let pid = entry["pid"].as_i64().unwrap_or(0) as i32;
        let window_id = entry["windowId"].as_u64().unwrap_or(0);
        let label = if title.is_empty() {
            owner.clone()
        } else {
            format!("{owner} — {title}")
        };
        if owner.to_ascii_lowercase().contains("prismrover")
            || is_blocked_password_manager(&owner)
            || is_blocked_password_manager(&title)
            || sensitive_field_label(&title)
        {
            continue;
        }
        let pin = MacWindowPin {
            pid,
            owner,
            title,
            window_id,
        };
        let id = serde_json::to_string(&pin)?;
        items.push(json!({
            "id": id,
            "label": label,
            "mode": "background",
        }));
    }
    Ok(json!({ "items": items }))
}

pub struct MacosSession {
    pin: MacWindowPin,
}

impl MacosSession {
    pub fn open(a: &Value) -> Result<Self> {
        let target = field(a, "target")?;
        let pin: MacWindowPin =
            serde_json::from_str(target).context("invalid macOS window target id")?;
        ensure!(
            !is_blocked_password_manager(&pin.owner)
                && !is_blocked_password_manager(&pin.title)
                && !sensitive_field_label(&pin.title),
            "Protected credential/password-manager window cannot be automated"
        );
        Ok(Self { pin })
    }

    pub fn perform(&mut self, op: &str, a: &Value) -> Result<Value> {
        if op == "scroll" {
            bail!("Scroll is not supported in official macOS background A11y mode");
        }
        let mut req = json!({
            "op": op,
            "pid": self.pin.pid,
            "owner": self.pin.owner,
            "title": self.pin.title,
            "target": a.get("target").and_then(Value::as_str).unwrap_or(""),
            "text": a.get("text").and_then(Value::as_str).unwrap_or(""),
        });
        if op == "press_key" {
            let combo = a
                .get("key")
                .or_else(|| a.get("text"))
                .and_then(Value::as_str)
                .context("key combo required")?;
            if let Err(reason) = check_blocked_key_combo("macos", combo) {
                bail!("{reason}");
            }
            let parts: Vec<String> = combo
                .split('+')
                .map(|s| s.trim().to_ascii_lowercase())
                .filter(|s| !s.is_empty())
                .collect();
            let key = parts.last().cloned().unwrap_or_default();
            let mods: Vec<&str> = parts[..parts.len().saturating_sub(1)]
                .iter()
                .filter_map(|m| match m.as_str() {
                    "cmd" | "command" | "meta" | "super" => Some("cmd"),
                    "ctrl" | "control" => Some("ctrl"),
                    "alt" | "option" => Some("alt"),
                    "shift" => Some("shift"),
                    _ => None,
                })
                .collect();
            req["key"] = json!(key);
            req["modifiers"] = json!(mods);
        }

        let mut out = run_jxa(JXA_INSPECT_AND_ACT, Some(&req.to_string()))?;
        if let Some(err) = out.get("error").and_then(Value::as_str) {
            bail!("{err}");
        }
        if out["sensitive"] != true {
            if let Some(png_b64) = capture_window_png_base64(self.pin.window_id) {
                if op == "visual_snapshot" {
                    out["imageBase64"] = json!(png_b64);
                    out["format"] = json!("png");
                } else {
                    out["image"] = json!(png_b64);
                }
            }
        }
        Ok(out)
    }
}
