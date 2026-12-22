//! Windows Computer Use v2 backend (UI Automation + desktop window enumeration).
//! Compiled exclusively on `target_os = "windows"`.

use anyhow::{bail, Result};
use serde_json::{json, Value};

pub fn capabilities() -> Value {
    json!({
        "available": false,
        "platform": "windows",
        "isolatedVirtualDisplay": false,
        "backgroundA11y": false,
        "foregroundTakeover": false,
        "note": "Use Browser Use v2 for isolated web automation; Windows UIA/WGC host control requires elevated Windows desktop harness.",
    })
}

pub fn windows() -> Result<Value> {
    Ok(json!({ "items": [] }))
}

pub struct WindowsSession;

impl WindowsSession {
    pub fn open(_a: &Value) -> Result<Self> {
        bail!("Windows desktop automation session is not yet enabled on this host")
    }

    pub fn perform(&mut self, _op: &str, _a: &Value) -> Result<Value> {
        bail!("Windows desktop automation session is not active")
    }
}
