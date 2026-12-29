//! Cross-platform Computer Use v2 abstraction:
//! - Linux Isolated Virtual Display (`Xvfb` / `kwin_wayland --virtual --xwayland` + pure-Rust `x11rb` XTEST + `GetImage`):
//!   launches the target debug app inside an isolated virtual screen with an independent virtual cursor,
//!   causing zero interference with the user's physical mouse, keyboard, or window focus.
//! - Linux Background A11y (`AT-SPI2` over D-Bus): silent background control of a pinned host window.
//! - Windows & macOS platform adapters (`windows.rs`, `macos.rs`).

#[cfg(any(target_os = "macos", target_os = "windows", all(test, unix)))]
mod bridge_io;
#[cfg(target_os = "linux")]
pub mod linux_atspi;
#[cfg(target_os = "linux")]
pub mod linux_virtual;
#[cfg(target_os = "macos")]
pub mod macos;
pub mod safety;
#[cfg(target_os = "windows")]
pub mod windows;

use anyhow::{bail, Result};
use serde_json::Value;

pub fn capabilities() -> Value {
    #[cfg(target_os = "linux")]
    {
        let virtual_backend = linux_virtual::available_backend();
        let a11y_available = linux_atspi::available();
        serde_json::json!({
            "available": virtual_backend.is_some() || a11y_available,
            "platform": "linux",
            "isolatedVirtualDisplay": virtual_backend.is_some(),
            "virtualDisplayBackend": virtual_backend,
            "backgroundA11y": a11y_available,
            "foregroundTakeover": false,
        })
    }
    #[cfg(target_os = "windows")]
    {
        windows::capabilities()
    }
    #[cfg(target_os = "macos")]
    {
        macos::capabilities()
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        serde_json::json!({
            "available": false,
            "platform": std::env::consts::OS,
            "isolatedVirtualDisplay": false,
            "backgroundA11y": false,
            "foregroundTakeover": false,
        })
    }
}

pub fn windows() -> Result<Value> {
    #[cfg(target_os = "linux")]
    {
        linux_atspi::windows()
    }
    #[cfg(target_os = "windows")]
    {
        windows::windows()
    }
    #[cfg(target_os = "macos")]
    {
        macos::windows()
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    {
        Ok(serde_json::json!({ "items": [] }))
    }
}

// A requested private display must never fall back to a real window.
fn wants_isolation(a: &Value, available: bool) -> Result<bool> {
    let nonempty = |name: &str| a.get(name).is_some_and(|x| !x.is_null() && x != "");
    let command = nonempty("command");
    let mut requested = None;
    for field in ["desktopMode", "mode"] {
        let Some(mode) = a.get(field) else { continue };
        let isolated = match mode.as_str() {
            Some("isolated" | "virtual") => true,
            Some("background" | "a11y" | "") => false,
            _ => bail!("unsupported computer mode"),
        };
        if requested
            .replace(isolated)
            .is_some_and(|prev| prev != isolated)
        {
            bail!("conflicting computer modes");
        }
    }
    let isolated = requested.unwrap_or(command);
    if isolated && !available {
        bail!("isolated display unavailable on this OS");
    }
    if (isolated && nonempty("target")) || (!isolated && command) {
        bail!("computer launch options conflict with display mode");
    }
    Ok(isolated)
}

pub enum DesktopSession {
    #[cfg(target_os = "linux")]
    IsolatedVirtual(Box<linux_virtual::IsolatedVirtualSession>),
    #[cfg(target_os = "linux")]
    BackgroundAtspi(linux_atspi::Window),
    #[cfg(target_os = "windows")]
    Windows(Box<windows::WindowsSession>),
    #[cfg(target_os = "macos")]
    Macos(macos::MacosSession),
}

impl DesktopSession {
    pub fn is_isolated(&self) -> bool {
        #[cfg(target_os = "linux")]
        {
            matches!(self, DesktopSession::IsolatedVirtual(_))
        }
        #[cfg(not(target_os = "linux"))]
        {
            false
        }
    }

    pub fn open(a: &Value) -> Result<Self> {
        let isolated = wants_isolation(a, cfg!(target_os = "linux"))?;

        #[cfg(target_os = "linux")]
        {
            if isolated {
                let session = linux_virtual::IsolatedVirtualSession::launch(a)?;
                Ok(DesktopSession::IsolatedVirtual(Box::new(session)))
            } else {
                let target = crate::field(a, "target")?;
                Ok(DesktopSession::BackgroundAtspi(linux_atspi::Window::open(
                    target,
                )?))
            }
        }
        #[cfg(target_os = "windows")]
        {
            let _ = isolated;
            Ok(DesktopSession::Windows(Box::new(
                windows::WindowsSession::open(a)?,
            )))
        }
        #[cfg(target_os = "macos")]
        {
            let _ = isolated;
            Ok(DesktopSession::Macos(macos::MacosSession::open(a)?))
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
        {
            let _ = (a, isolated);
            bail!("Computer Use is not supported on this OS")
        }
    }

    pub fn perform(&mut self, op: &str, a: &Value) -> Result<Value> {
        match self {
            #[cfg(target_os = "linux")]
            DesktopSession::IsolatedVirtual(s) => s.perform(op, a),
            #[cfg(target_os = "linux")]
            DesktopSession::BackgroundAtspi(w) => w.perform(op, a),
            #[cfg(target_os = "windows")]
            DesktopSession::Windows(s) => s.perform(op, a),
            #[cfg(target_os = "macos")]
            DesktopSession::Macos(s) => s.perform(op, a),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::wants_isolation;
    use serde_json::json;

    #[test]
    fn isolation_is_required_even_if_real_window_is_supplied() {
        for request in [
            json!({"desktopMode":"isolated"}),
            json!({"mode":"virtual"}),
            json!({"command":"demo"}),
        ] {
            assert!(wants_isolation(&request, false).is_err());
            assert!(wants_isolation(&request, true).expect("virtual mode"));
        }
        assert!(
            !wants_isolation(&json!({"target":"window","command":null}), false).expect("window")
        );
        for request in [
            json!({"mode":"virtual","target":"window"}),
            json!({"desktopMode":"background","mode":"isolated"}),
            json!({"mode":"background","command":"demo"}),
            json!({"mode":"unknown"}),
            json!({"mode":false}),
        ] {
            assert!(wants_isolation(&request, true).is_err());
        }
    }
}
