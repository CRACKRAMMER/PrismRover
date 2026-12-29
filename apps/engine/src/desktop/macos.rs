//! Official-API macOS Computer Use v2 backend (AXUIElement / System Events + screencapture).
//!
//! Uses strictly official macOS APIs — zero private WindowServer symbols:
//! - TCC Accessibility probe (`AXIsProcessTrusted`)
//! - Visible window enumeration & compact UI element tree via JXA (`osascript -l JavaScript`)
//! - Native background semantic actions (`AXPress` / `AXSetValue`) without hijacking cursor
//! - Official window screenshot via `/usr/sbin/screencapture -x -o -l <windowID>`
//! - Password manager blocklist + macOS dangerous key-combo guardrails (`super::safety`).

use super::bridge_io::Helper;
use super::safety::{check_blocked_key_combo, is_blocked_password_manager};
use crate::{field, sensitive_field_label};
use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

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
  ObjC.import('Foundation');
  ObjC.import('CoreGraphics');
  const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const req = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)));
  if (req.op === 'probe') return JSON.stringify({echo:req.echo});
  function pinned() {
    const opts = $.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements;
    const list = ObjC.deepUnwrap($.CGWindowListCopyWindowInfo(opts, $.kCGNullWindowID)) || [];
    const matches = list.filter(w => Number(w.kCGWindowLayer || 0) === 0 &&
        Number(w.kCGWindowOwnerPID) === req.pid &&
        String(w.kCGWindowOwnerName || '').trim() === req.owner &&
        String(w.kCGWindowName || '').trim() === req.title);
    return matches.length === 1 && Number(matches[0].kCGWindowNumber) === req.windowId;
  }
  const changed = JSON.stringify({error:'Target window changed or ambiguous. Refresh the window list.'});
  if (!req.title || !pinned()) return changed;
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
      const name = String(wins[i].name() || '').trim();
      if (name === req.title) {
        if (win) return changed;
        win = wins[i];
      }
    } catch {}
  }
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
    if (visited >= 600 || items.length >= 160) { sensitive = true; return; }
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
    let subrole = '';
    try { subrole = String(el.subrole() || ''); } catch {}
    const isSecure = role === 'AXSecureTextField' || subrole === 'AXSecureTextField' ||
      /password|passwd|passcode|otp|verification code|pin code|security code|card number|credit card|cvv|cvc|api[ _]key|private key|银行卡|安全码|私钥|验证码|密码/i.test(label);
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
    for (let i = 0; i < children.length; i++) {
      if (visited >= 600 || items.length >= 160) { sensitive = true; return; }
      walk(children[i], path + '/' + i);
    }
  }
  walk(win, '0');
  if (sensitive) return JSON.stringify({sensitive:true});
  if (!pinned() || String(win.name() || '').trim() !== req.title) return changed;

  if (req.op === 'click') {
    if (sensitive) return JSON.stringify({ sensitive: true });
    if (!targetEl) return JSON.stringify({ error: 'Control unavailable. Refresh first' });
    try {
      targetEl.el.actions.byName('AXPress').perform();
    } catch (e) {
      return JSON.stringify({error:'AXPress not confirmed. Check the window before retrying.'});
    }
  } else if (req.op === 'fill') {
    if (sensitive) return JSON.stringify({ sensitive: true });
    if (!targetEl || !targetEl.isFill) return JSON.stringify({ error: 'Editable control unavailable' });
    try {
      targetEl.el.value = String(req.text || '');
    } catch (e) {
      return JSON.stringify({error:'AXSetValue not confirmed. Check the window before retrying.'});
    }
  }
  if (req.op === 'click' || req.op === 'fill') return JSON.stringify({performed:true, mode:'background'});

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
    let mut helper = Helper::start(&mut cmd, true)?;
    let out = helper.call(
        arg.unwrap_or_default().as_bytes().to_vec(),
        Duration::from_secs(8),
    )?;
    let raw = String::from_utf8_lossy(&out);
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
    let mut cmd = Command::new("/usr/sbin/screencapture");
    cmd.args(["-x", "-o", "-l", &window_id.to_string()])
        .arg(tmp.path());
    let mut capture = Helper::start(&mut cmd, true).ok()?;
    capture.call(Vec::new(), Duration::from_secs(4)).ok()?;
    if tmp.as_file().metadata().ok()?.len() > 10 * 1024 * 1024 {
        return None;
    }
    let mut bytes = Vec::new();
    use std::io::Read;
    fs::File::open(tmp.path())
        .ok()?
        .take(10 * 1024 * 1024 + 1)
        .read_to_end(&mut bytes)
        .ok()?;
    if !bytes.starts_with(b"\x89PNG\r\n\x1a\n") || bytes.len() > 10 * 1024 * 1024 {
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
        if title.is_empty()
            || pid <= 0
            || window_id == 0
            || title.to_ascii_lowercase().contains("prismrover")
            || owner.to_ascii_lowercase().contains("prismrover")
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
            pin.pid > 0
                && pin.window_id > 0
                && !pin.title.trim().is_empty()
                && !pin.owner.trim().is_empty()
                && !pin.owner.to_ascii_lowercase().contains("prismrover")
                && !pin.title.to_ascii_lowercase().contains("prismrover")
                && !is_blocked_password_manager(&pin.owner)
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
        let req = json!({
            "windowId": self.pin.window_id,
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
            bail!("Global keystrokes are unavailable in background mode. Use a specific control.");
        }

        let mut out = run_jxa(JXA_INSPECT_AND_ACT, Some(&req.to_string()))?;
        if let Some(err) = out.get("error").and_then(Value::as_str) {
            bail!("{err}");
        }
        if out["sensitive"] == true {
            return Ok(json!({"sensitive":true}));
        }
        if out["performed"] != true {
            if let Some(png_b64) = capture_window_png_base64(self.pin.window_id) {
                // A capture is asynchronous. Confirm the same owner and title
                // are still bound to this window number before releasing it.
                let expected = serde_json::to_value(&self.pin)?;
                ensure!(
                    run_jxa(JXA_LIST_WINDOWS, None)?
                        .as_array()
                        .is_some_and(|entries| entries.contains(&expected)),
                    "Target window changed"
                );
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

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn probe_reads_private_stdin_without_accessing_desktop() {
        let request = json!({"op":"probe","echo":"回归\"\n🪐"});
        let reply = run_jxa(JXA_INSPECT_AND_ACT, Some(&request.to_string())).unwrap();
        assert_eq!(reply["echo"], request["echo"]);
    }
}
