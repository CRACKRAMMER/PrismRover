//! Opt-in desktop toggle. Keep the system binding distinct from in-app
//! shortcuts (in particular Ctrl+Shift+P for pinning a conversation).
use tokio::sync::Mutex;

#[cfg(target_os = "linux")]
mod portal;
#[cfg(target_os = "linux")]
mod x11;

#[cfg(target_os = "linux")]
fn lost(app: &tauri::AppHandle) {
    use tauri::{Emitter, Manager};
    if let Some(win) = app.get_webview_window("main") {
        if !win.is_visible().unwrap_or(false) {
            let _ = win.show();
        }
        let _ = win.emit("prover://window-shortcut-lost", ());
    }
}

#[cfg(target_os = "linux")]
async fn register(app: AppHandle, letter: u8) -> Result<tokio::task::JoinHandle<()>, &'static str> {
    if std::env::var("XDG_SESSION_TYPE").is_ok_and(|s| s.eq_ignore_ascii_case("wayland"))
        || std::env::var_os("WAYLAND_DISPLAY").is_some_and(|s| !s.is_empty())
    {
        // XWayland cannot bind keys across native Wayland applications.
        return portal::register(app, letter).await;
    }
    x11::register(app, letter).await
}
use tauri::AppHandle;
use tauri_plugin_global_shortcut::Shortcut;
#[cfg(not(target_os = "linux"))]
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

#[derive(Default)]
pub(crate) struct WindowShortcut {
    binding: Mutex<Option<Binding>>,
    #[cfg(target_os = "linux")]
    cancel: tokio::sync::Notify,
}

struct Binding {
    key: Shortcut,
    #[cfg(target_os = "linux")]
    listener: tokio::task::JoinHandle<()>,
}

impl Binding {
    fn active(&self) -> bool {
        #[cfg(target_os = "linux")]
        return !self.listener.is_finished();
        #[cfg(not(target_os = "linux"))]
        true
    }
}

#[cfg(target_os = "linux")]
impl Drop for Binding {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

fn parse(binding: &str) -> Result<Option<Shortcut>, &'static str> {
    if binding.is_empty() {
        return Ok(None);
    }
    let letter = binding
        .strip_prefix("Mod+Alt+Shift+")
        .filter(|s| s.len() == 1 && s.as_bytes()[0].is_ascii_uppercase())
        .ok_or("unsupported shortcut")?;
    format!("CommandOrControl+Alt+Shift+{letter}")
        .parse()
        .map(Some)
        .map_err(|_| "unsupported shortcut")
}

impl WindowShortcut {
    pub(crate) fn active(&self) -> bool {
        self.binding
            .try_lock()
            .is_ok_and(|value| value.as_ref().is_some_and(Binding::active))
    }

    pub(crate) async fn apply(&self, app: &AppHandle, binding: &str) -> Result<(), &'static str> {
        let next = parse(binding)?;
        // A new choice (including disable or exit) takes precedence over
        // an unanswered desktop prompt. Never hold up quit on portal UI.
        #[cfg(target_os = "linux")]
        let cancelled = {
            self.cancel.notify_waiters();
            self.cancel.notified()
        };
        let mut current = self.binding.lock().await;
        if current
            .as_ref()
            .filter(|entry| entry.active())
            .map(|entry| entry.key)
            == next
            && current.is_some() == next.is_some()
        {
            return Ok(());
        }
        // Release before replacing. A failed registration must not leave a
        // hidden previous binding that keeps consuming the user's keystrokes.
        #[cfg(target_os = "linux")]
        if let Some(mut old) = current.take() {
            old.listener.abort();
            let _ = (&mut old.listener).await;
        }
        #[cfg(not(target_os = "linux"))]
        if let Some(old) = current.as_ref() {
            app.global_shortcut()
                .unregister(old.key)
                .map_err(|_| "failed to release shortcut")?;
            *current = None;
        }
        if let Some(key) = next {
            #[cfg(target_os = "linux")]
            let listener = tokio::select! {
                biased;
                _ = cancelled => return Err("shortcut superseded"),
                result = register(app.clone(), binding.as_bytes()[binding.len() - 1]) => result?,
            };
            #[cfg(not(target_os = "linux"))]
            app.global_shortcut()
                .on_shortcut(key, |app, _, event| {
                    if event.state() == ShortcutState::Pressed {
                        crate::tray::desktop::toggle_main_window(app, false);
                    }
                })
                .map_err(|_| "shortcut unavailable")?;
            *current = Some(Binding {
                key,
                #[cfg(target_os = "linux")]
                listener,
            });
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_explicit_window_chord_can_grab_a_system_key() {
        assert!(parse("").is_ok_and(|binding| binding.is_none()));
        for key in 'A'..='Z' {
            assert!(parse(&format!("Mod+Alt+Shift+{key}")).is_ok_and(|binding| binding.is_some()));
        }
        for binding in [
            "Mod+Shift+P",
            "Ctrl+Shift+P",
            "Mod+Alt+Shift+",
            "Mod+Alt+Shift+P+Q",
            "Mod+Alt+Shift+P\n",
            "Mod+Alt+Shift+0",
            "Mod+Alt+Shift+中",
        ] {
            assert!(parse(binding).is_err());
        }
    }
}
