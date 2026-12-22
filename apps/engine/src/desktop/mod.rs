//! Cross-platform Computer Use v2 abstraction:
//! - Linux Isolated Virtual Display (`Xvfb` / `kwin_wayland --virtual --xwayland` + pure-Rust `x11rb` XTEST + `GetImage`):
//!   launches the target debug app inside an isolated virtual screen with an independent virtual cursor,
//!   causing zero interference with the user's physical mouse, keyboard, or window focus.
//! - Linux Background A11y (`AT-SPI2` over D-Bus): silent background control of a pinned host window.
//! - Windows & macOS platform adapters (`windows.rs`, `macos.rs`).

pub mod safety;
#[cfg(target_os = "linux")]
pub mod linux_atspi;
#[cfg(target_os = "linux")]
pub mod linux_virtual;
#[cfg(target_os = "macos")]
pub mod macos;
#[cfg(target_os = "windows")]
pub mod windows;

use anyhow::{bail, Result};
use serde_json::{json, Value};

pub fn capabilities() -> Value {
    #[cfg(target_os = "linux")]
    {
        let virtual_backend = linux_virtual::available_backend();
        let a11y_available = linux_atspi::available();
        json!({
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
        json!({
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
        Ok(json!({ "items": [] }))
    }
}

pub enum DesktopSession {
    #[cfg(target_os = "linux")]
    IsolatedVirtual(Box<linux_virtual::IsolatedVirtualSession>),
    #[cfg(target_os = "linux")]
    BackgroundAtspi(linux_atspi::Window),
    #[cfg(target_os = "windows")]
    Windows(windows::WindowsSession),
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
        let mode = a
            .get("desktopMode")
            .or_else(|| a.get("mode"))
            .and_then(Value::as_str)
            .unwrap_or_else(|| {
                if a.get("command")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty())
                {
                    "isolated"
                } else {
                    "background"
                }
            });

        #[cfg(target_os = "linux")]
        {
            match mode {
                "isolated" | "virtual" => {
                    let session = linux_virtual::IsolatedVirtualSession::launch(a)?;
                    Ok(DesktopSession::IsolatedVirtual(Box::new(session)))
                }
                "background" | "a11y" | "" => {
                    let target = crate::field(a, "target")?;
                    Ok(DesktopSession::BackgroundAtspi(linux_atspi::Window::open(
                        target,
                    )?))
                }
                other => bail!("unsupported Linux computer mode: {other}"),
            }
        }
        #[cfg(target_os = "windows")]
        {
            let _ = mode;
            Ok(DesktopSession::Windows(windows::WindowsSession::open(a)?))
        }
        #[cfg(target_os = "macos")]
        {
            let _ = mode;
            Ok(DesktopSession::Macos(macos::MacosSession::open(a)?))
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
        {
            let _ = (a, mode);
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
