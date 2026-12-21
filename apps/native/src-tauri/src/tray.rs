#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod desktop {
    use tauri::menu::{IconMenuItem, Menu, PredefinedMenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    use tauri::{image::Image, Wry};
    use tauri::{AppHandle, Emitter, Manager};
    use tauri_plugin_global_shortcut::{
        Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState,
    };

    pub const TRAY_ID: &str = "prismrover-tray";

    // libayatana can create an indicator even when there is no panel to
    // display it. Check the current session on close, off the GTK thread.
    #[cfg(target_os = "linux")]
    async fn tray_host_registered() -> zbus::Result<bool> {
        let bus = zbus::Connection::session().await?;
        let watcher = zbus::Proxy::new(
            &bus,
            "org.kde.StatusNotifierWatcher",
            "/StatusNotifierWatcher",
            "org.kde.StatusNotifierWatcher",
        )
        .await?;
        watcher.get_property("IsStatusNotifierHostRegistered").await
    }

    pub fn close_main_window(win: tauri::WebviewWindow<Wry>) {
        let has_icon = win.app_handle().tray_by_id(TRAY_ID).is_some();
        tauri::async_runtime::spawn(async move {
            #[cfg(target_os = "linux")]
            let has_icon = has_icon
                && matches!(
                    tokio::time::timeout(
                        std::time::Duration::from_millis(500),
                        tray_host_registered()
                    )
                    .await,
                    Ok(Ok(true))
                );
            if !has_icon || win.hide().is_err() {
                // The webview checks for unsaved files, schedules and host work.
                let _ = win.emit("prover://request-quit", ());
            }
        });
    }

    // Keep the original menu mounted. Linux tray backends cannot replace a
    // menu after registration, but can update existing items in place.
    struct TrayItems {
        show: IconMenuItem<Wry>,
        running: IconMenuItem<Wry>,
        pending: IconMenuItem<Wry>,
        schedules: IconMenuItem<Wry>,
        host: IconMenuItem<Wry>,
        settings: IconMenuItem<Wry>,
        quit: IconMenuItem<Wry>,
    }

    pub fn setup_tray_and_shortcuts(app: &AppHandle) -> tauri::Result<()> {
        let item = |id: &str, title: &str, icon: &[u8]| {
            IconMenuItem::with_id(
                app,
                id,
                title,
                true,
                Some(Image::from_bytes(icon)?),
                None::<&str>,
            )
        };
        let items = TrayItems {
            show: item(
                "show",
                env!("PRODUCT_NAME"),
                include_bytes!("../icons/32x32.png"),
            )?,
            running: item(
                "running",
                "运行中的任务",
                include_bytes!("../icons/tray/running.png"),
            )?,
            pending: item(
                "pending",
                "等待处理",
                include_bytes!("../icons/tray/pending.png"),
            )?,
            schedules: item(
                "schedules",
                "定时任务…",
                include_bytes!("../icons/tray/schedules.png"),
            )?,
            host: item(
                "host",
                "主机管理…",
                include_bytes!("../icons/tray/host.png"),
            )?,
            settings: item(
                "settings",
                "设置…",
                include_bytes!("../icons/tray/settings.png"),
            )?,
            quit: item(
                "quit",
                concat!("退出 ", env!("PRODUCT_NAME")),
                include_bytes!("../icons/tray/quit.png"),
            )?,
        };
        items.running.set_enabled(false)?;
        items.pending.set_enabled(false)?;
        let sep = || PredefinedMenuItem::separator(app);
        let menu = Menu::with_items(
            app,
            &[
                &items.show,
                &sep()?,
                &items.running,
                &items.pending,
                &items.schedules,
                &sep()?,
                &items.host,
                &items.settings,
                &sep()?,
                &items.quit,
            ],
        )?;
        app.manage((menu.clone(), items));
        let mut builder = TrayIconBuilder::with_id(TRAY_ID)
            .menu(&menu)
            .tooltip(env!("PRODUCT_NAME"))
            .on_menu_event(|app, event| match event.id.as_ref() {
                "show" => toggle_main_window(app, true),
                action @ ("running" | "pending" | "settings" | "schedules" | "host") => {
                    toggle_main_window(app, true);
                    let _ = app.emit("prover://tray-action", action);
                }
                "quit" => {
                    toggle_main_window(app, true);
                    let _ = app.emit("prover://request-quit", ());
                }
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
        builder.build(app)?;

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

    pub fn update_status(
        app: &AppHandle,
        zh: bool,
        online: bool,
        running: u32,
        pending: u32,
    ) -> tauri::Result<()> {
        let Some(tray_state) = app.try_state::<(Menu<Wry>, TrayItems)>() else {
            return Ok(());
        };
        let (_menu, items) = tray_state.inner();
        let label = |item: &IconMenuItem<Wry>, text: &str| -> tauri::Result<()> {
            if item.text()? == text {
                return Ok(());
            }
            // On GTK the icon and label sit in a custom box. set_text alone
            // updates the model but the exported D-Bus menu retains the old
            // label. Reattach only the changed row in the registered menu.
            #[cfg(target_os = "linux")]
            {
                let rows = _menu.items()?;
                if let Some(index) = rows.iter().position(|row| row.id() == item.id()) {
                    _menu.remove(item)?;
                    item.set_text(text)?;
                    return _menu.insert(item, index);
                }
            }
            item.set_text(text)
        };
        let lang = |cn, en| if zh { cn } else { en };
        let state = if !online {
            lang("未连接", "Offline")
        } else if pending > 0 {
            lang("等待处理", "Needs attention")
        } else if running > 0 {
            lang("运行中", "Working")
        } else {
            lang("就绪", "Ready")
        };
        let title = format!("{}   ·   {state}", env!("PRODUCT_NAME"));
        label(&items.show, &title)?;
        label(
            &items.running,
            &if running > 0 {
                format!("{}   ·   {running}", lang("运行中的任务", "Active tasks"))
            } else {
                lang("暂无运行任务", "No active tasks").to_owned()
            },
        )?;
        label(
            &items.pending,
            &if pending > 0 {
                format!(
                    "{}   ·   {pending}",
                    lang("审批与提问", "Approvals and questions")
                )
            } else {
                lang("暂无待办", "Nothing pending").to_owned()
            },
        )?;
        items.running.set_enabled(online && running > 0)?;
        items.pending.set_enabled(online && pending > 0)?;
        label(&items.host, lang("主机管理…", "Host settings…"))?;
        label(&items.schedules, lang("定时任务…", "Schedules…"))?;
        label(&items.settings, lang("设置…", "Settings…"))?;
        label(
            &items.quit,
            lang(
                concat!("退出 ", env!("PRODUCT_NAME")),
                concat!("Quit ", env!("PRODUCT_NAME")),
            ),
        )?;
        if let Some(tray) = app.tray_by_id(TRAY_ID) {
            let _ = tray.set_tooltip(Some(title));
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
