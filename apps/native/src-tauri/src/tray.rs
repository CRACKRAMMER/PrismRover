#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod desktop {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    use tauri::{AppHandle, Manager};
    use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

    pub const TRAY_ID: &str = "prismrover-tray";

    pub fn setup_tray_and_shortcuts(app: &AppHandle) -> Result<(), String> {
        let show = MenuItem::with_id(app, "show", "Show PrismRover", true, None::<&str>)
            .map_err(|e| e.to_string())?;
        let pending = MenuItem::with_id(app, "pending", "Pending Approvals: 0", false, None::<&str>)
            .map_err(|e| e.to_string())?;
        let quit = MenuItem::with_id(app, "quit", "Quit PrismRover", true, None::<&str>)
            .map_err(|e| e.to_string())?;
        let menu = Menu::with_items(app, &[&show, &pending, &quit]).map_err(|e| e.to_string())?;

        let mut builder = TrayIconBuilder::with_id(TRAY_ID)
            .menu(&menu)
            .tooltip("PrismRover — Zero-Relay Agent Workbench")
            .on_menu_event(|app, event| match event.id.as_ref() {
                "show" => toggle_main_window(app, true),
                "quit" => app.exit(0),
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    toggle_main_window(tray.app_handle(), true);
                }
            });

        if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
        builder.build(app).map_err(|e| e.to_string())?;

        // Global shortcut CmdOrControl+Shift+P toggles the PrismRover window.
        let shortcut = Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyP);
        let _ = app
            .global_shortcut()
            .on_shortcut(shortcut, |app, _sc, event| {
                if event.state() == ShortcutState::Pressed {
                    toggle_main_window(app, false);
                }
            });
        Ok(())
    }

    pub fn update_pending_count(app: &AppHandle, count: u32) -> Result<(), String> {
        if let Some(tray) = app.tray_by_id(TRAY_ID) {
            let tip = if count > 0 {
                format!("PrismRover — {count} pending approval(s)")
            } else {
                "PrismRover — Zero-Relay Agent Workbench".to_string()
            };
            let _ = tray.set_tooltip(Some(tip));
            let show = MenuItem::with_id(app, "show", "Show PrismRover", true, None::<&str>)
                .map_err(|e| e.to_string())?;
            let pending = MenuItem::with_id(
                app,
                "pending",
                format!("Pending Approvals: {count}"),
                false,
                None::<&str>,
            )
            .map_err(|e| e.to_string())?;
            let quit = MenuItem::with_id(app, "quit", "Quit PrismRover", true, None::<&str>)
                .map_err(|e| e.to_string())?;
            let menu =
                Menu::with_items(app, &[&show, &pending, &quit]).map_err(|e| e.to_string())?;
            let _ = tray.set_menu(Some(menu));
        }
        Ok(())
    }

    fn toggle_main_window(app: &AppHandle, force_show: bool) {
        if let Some(win) = app.get_webview_window("main") {
            let visible = win.is_visible().unwrap_or(false);
            if force_show || !visible {
                let _ = win.show();
                let _ = win.unminimize();
                let _ = win.set_focus();
            } else {
                let _ = win.hide();
            }
        }
    }
}
