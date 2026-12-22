//! macOS Computer Use v2 backend (Accessibility AXUIElement + ScreenCaptureKit).
//! Compiled exclusively on `target_os = "macos"`.

use anyhow::{bail, Result};
use serde_json::{json, Value};

pub fn capabilities() -> Value {
    json!({
        "available": false,
        "platform": "macos",
        "isolatedVirtualDisplay": false,
        "backgroundA11y": false,
        "foregroundTakeover": false,
        "note": "Use Browser Use v2 for isolated web automation; macOS Accessibility/ScreenCaptureKit requires TCC permission on macOS.",
    })
}

pub fn windows() -> Result<Value> {
    Ok(json!({ "items": [] }))
}

pub struct MacosSession;

impl MacosSession {
    pub fn open(_a: &Value) -> Result<Self> {
        bail!("macOS desktop automation session is not yet enabled on this host")
    }

    pub fn perform(&mut self, _op: &str, _a: &Value) -> Result<Value> {
        bail!("macOS desktop automation session is not active")
    }
}
