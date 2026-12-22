//! Cross-platform Computer Use safety boundaries:
//! - Password manager / credential vault application & window blocklist.
//! - Per-platform blocked system shortcut / key-combo guardrails (ported from
//!   Orca / agent-desktop security contracts).

use std::collections::BTreeSet;

const BLOCKED_PASSWORD_MANAGERS: &[&str] = &[
    "1password",
    "bitwarden",
    "keepass",
    "keepassxc",
    "dashlane",
    "lastpass",
    "nordpass",
    "proton pass",
    "protonpass",
    "keychain access",
    "credential manager",
    "enpass",
    "roboform",
    "passbolt",
    "gnome-keyring",
    "seahorse",
    "kwalletmanager",
    "vaultwarden",
];

/// Returns `true` if `app_or_window` appears to belong to a password manager or OS secret vault.
pub fn is_blocked_password_manager(app_or_window: &str) -> bool {
    let low = app_or_window.trim().to_ascii_lowercase();
    if low.is_empty() {
        return false;
    }
    BLOCKED_PASSWORD_MANAGERS
        .iter()
        .any(|frag| low.contains(frag))
}

/// Validates a key combo string (e.g. `"Ctrl+C"`, `"Cmd+Q"`, `"Alt+F4"`) against
/// per-platform dangerous OS shortcuts that could lock, log out, quit, or switch VTs.
pub fn check_blocked_key_combo(platform: &str, combo: &str) -> Result<(), String> {
    let parts: Vec<&str> = combo
        .split('+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        return Err("key combo required".into());
    }
    let raw_key = parts[parts.len() - 1].to_ascii_lowercase();
    let raw_mods = &parts[..parts.len().saturating_sub(1)];

    let mut mods = BTreeSet::<&'static str>::new();
    for m in raw_mods {
        let low = m.to_ascii_lowercase();
        let canonical = match (platform, low.as_str()) {
            ("macos", "cmd" | "command" | "meta" | "super" | "win" | "cmdorctrl" | "commandorcontrol") => "cmd",
            ("windows", "cmd" | "command" | "meta" | "super" | "win") => "win",
            ("windows", "ctrl" | "control" | "cmdorctrl" | "commandorcontrol") => "ctrl",
            ("linux", "cmd" | "command" | "super" | "win") => "super",
            ("linux", "meta" | "alt" | "option") => "alt",
            ("linux", "ctrl" | "control" | "cmdorctrl" | "commandorcontrol") => "ctrl",
            (_, "ctrl" | "control") => "ctrl",
            (_, "alt" | "option") => "alt",
            (_, "shift") => "shift",
            _ => continue,
        };
        mods.insert(canonical);
    }

    let key = match (platform, raw_key.as_str()) {
        (_, "esc") => "escape".to_string(),
        ("macos", "delete") => "backspace".to_string(),
        ("linux", "l1") => "f11".to_string(),
        ("linux", "l2") => "f12".to_string(),
        ("linux", k) => k
            .strip_prefix("xf86_")
            .or_else(|| k.strip_prefix("xf86"))
            .unwrap_or(k)
            .to_string(),
        (_, k) => k.to_string(),
    };

    let has = |m: &str| mods.contains(m);
    match platform {
        "macos" => {
            if has("cmd") && has("ctrl") && key == "q" {
                return Err("blocked dangerous macOS shortcut: lock screen (Cmd+Ctrl+Q)".into());
            }
            if has("cmd") && has("shift") && key == "q" {
                return Err("blocked dangerous macOS shortcut: log out (Cmd+Shift+Q)".into());
            }
            if has("cmd") && has("alt") && key == "escape" {
                return Err("blocked dangerous macOS shortcut: Force Quit (Cmd+Alt+Escape)".into());
            }
            if has("cmd") && has("shift") && key == "backspace" {
                return Err("blocked dangerous macOS shortcut: Empty Trash (Cmd+Shift+Backspace)".into());
            }
            if has("cmd") && key == "q" && mods.len() == 1 {
                return Err("blocked dangerous macOS shortcut: quit app (Cmd+Q)".into());
            }
        }
        "windows" => {
            if has("alt") && key == "f4" {
                return Err("blocked dangerous Windows shortcut: close window/app (Alt+F4)".into());
            }
            if has("win") && key == "l" {
                return Err("blocked dangerous Windows shortcut: lock Windows (Win+L)".into());
            }
            if has("ctrl") && has("shift") && key == "escape" {
                return Err("blocked dangerous Windows shortcut: Task Manager (Ctrl+Shift+Esc)".into());
            }
            if has("ctrl") && has("alt") && key == "delete" {
                return Err("blocked dangerous Windows shortcut: Secure Attention Sequence".into());
            }
        }
        _ => {
            // Linux / X11 / Wayland rules
            if key.starts_with("0x")
                || (key.len() > 1 && key.starts_with('u') && key[1..].chars().all(|c| c.is_ascii_hexdigit()))
                || (key.len() > 1 && key.chars().next().is_some_and(|c| c.is_ascii_digit()))
            {
                return Err(format!("blocked raw numeric/hex keysym: {combo}"));
            }
            if matches!(
                key.as_str(),
                "poweroff"
                    | "powerdown"
                    | "logoff"
                    | "sleep"
                    | "suspend"
                    | "hibernate"
                    | "standby"
                    | "screensaver"
                    | "terminate_server"
            ) || key.starts_with("switch_vt_")
            {
                return Err(format!("blocked dangerous Linux session/VT key: {combo}"));
            }
            if has("ctrl") && has("alt") && matches!(key.as_str(), "delete" | "backspace") {
                return Err(format!("blocked dangerous Linux session shortcut: {combo}"));
            }
            if has("ctrl") && has("alt") && key.starts_with('f') && key[1..].parse::<u8>().is_ok_and(|n| (1..=12).contains(&n)) {
                return Err(format!("blocked Linux VT switch shortcut: {combo}"));
            }
        }
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_password_managers_and_dangerous_shortcuts() {
        assert!(is_blocked_password_manager("1Password - Main Vault"));
        assert!(is_blocked_password_manager("Bitwarden"));
        assert!(is_blocked_password_manager("Keychain Access"));
        assert!(!is_blocked_password_manager("Visual Studio Code"));

        assert!(check_blocked_key_combo("macos", "Cmd+Q").is_err());
        assert!(check_blocked_key_combo("macos", "Cmd+Ctrl+Q").is_err());
        assert!(check_blocked_key_combo("macos", "Cmd+C").is_ok());

        assert!(check_blocked_key_combo("windows", "Alt+F4").is_err());
        assert!(check_blocked_key_combo("windows", "Win+L").is_err());
        assert!(check_blocked_key_combo("windows", "Ctrl+C").is_ok());

        assert!(check_blocked_key_combo("linux", "Ctrl+Alt+Delete").is_err());
        assert!(check_blocked_key_combo("linux", "Ctrl+Alt+F2").is_err());
        assert!(check_blocked_key_combo("linux", "XF86PowerOff").is_err());
        assert!(check_blocked_key_combo("linux", "Ctrl+Shift+P").is_ok());
    }
}
