#[cfg(target_os = "linux")]
mod appimage;
#[cfg(desktop)]
mod atomic_file;
pub mod commands;
mod documents;
#[cfg(target_os = "linux")]
mod file_portal;
pub mod local_env;
mod rtc;
pub mod ssh_client;
pub mod storage;
pub mod tls_pin;
pub mod transport;
pub mod tray;
#[cfg(desktop)]
mod window_shortcut;

use crate::commands::AppState;
use crate::local_env::LocalDaemonController;
use crate::storage::NativeVault;
use crate::transport::NativeTransportManager;
use std::sync::Arc;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    #[cfg(target_os = "linux")]
    if let Err(error) = appimage::register_icon() {
        eprintln!("PrismRover desktop icon unavailable: {error}");
    }
    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler({
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                documents::save_download,
                documents::browse_window,
                documents::present_document,
                commands::prover_probe_local_env,
                commands::prover_local_engine_status,
                commands::prover_local_engine_start,
                commands::prover_local_engine_force_stop,
                commands::prover_stage_engine_upgrade,
                prover_exit,
                prover_hide_to_tray,
                commands::prover_pick_local_folder,
                commands::prover_native_status,
                commands::prover_set_window_shortcut,
                commands::prover_allow_file_storage,
                commands::prover_secure_get,
                commands::prover_secure_set,
                commands::prover_secure_delete,
                commands::prover_device_identity,
                commands::prover_rotate_dtls_cert,
                commands::prover_pin_host_fingerprint,
                commands::prover_list_pinned_hosts,
                commands::prover_connect_node,
                commands::prover_disconnect_node,
                commands::prover_list_connections,
                commands::prover_rpc_call,
                commands::prover_coord_request,
                commands::prover_probe_stun,
                commands::prover_diagnose_network,
                commands::prover_ssh_parse_config,
                commands::prover_ssh_probe_host,
                commands::prover_ssh_bootstrap_host,
                commands::prover_ssh_close_gateway,
                commands::prover_update_tray_pending,
                commands::prover_send_approval_notification,
            ];
            move |invoke| invoke.message.webview_ref().label() == "main" && handler(invoke)
        });

    #[cfg(all(desktop, not(target_os = "linux")))]
    {
        builder = builder.plugin(tauri_plugin_global_shortcut::Builder::new().build());
    }

    builder
        .setup(|app| {
            use tauri::Manager;
            commands::install_notification_actions(app.handle());
            #[cfg(target_os = "linux")]
            if let Some(main) = app.get_webview_window("main") {
                file_portal::install(main)?;
            }
            // Mobile identities must survive cache eviction. Keep the existing
            // desktop location for upgrades and never fall back to a shared tmp.
            #[cfg(mobile)]
            let dir = app.path().app_local_data_dir()?.join("vault");
            #[cfg(desktop)]
            let dir = NativeVault::default_dir().ok_or("no local user data directory")?;
            app.manage(AppState {
                vault: Arc::new(NativeVault::open(dir)?),
                transport: Arc::new(NativeTransportManager::new()),
                local_daemon: Arc::new(LocalDaemonController::new()),
            });
            #[cfg(desktop)]
            {
                let tray = tray::desktop::setup_tray(app.handle()).is_ok();
                if !tray {
                    eprintln!("desktop integration: tray unavailable");
                }
                app.manage(commands::DesktopIntegrations {
                    tray,
                    shortcut: Default::default(),
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building PrismRover native application")
        .run(|_app, _event| {
            #[cfg(desktop)]
            {
                use tauri::{Emitter, Manager, RunEvent, WindowEvent};
                match _event {
                    RunEvent::WindowEvent {
                        label,
                        event: WindowEvent::CloseRequested { api, .. },
                        ..
                    } if label == "main" && !EXITING.load(std::sync::atomic::Ordering::Acquire) => {
                        if let Some(win) = _app.get_webview_window(&label) {
                            api.prevent_close();
                            tray::desktop::close_main_window(win);
                        }
                    }
                    RunEvent::ExitRequested { api, .. }
                        if !EXITING.load(std::sync::atomic::Ordering::Acquire) =>
                    {
                        if let Some(win) = _app.get_webview_window("main") {
                            if win.emit("prover://request-quit", ()).is_ok() {
                                api.prevent_exit();
                                let _ = win.show();
                                let _ = win.set_focus();
                            }
                        }
                    }
                    _ => {}
                }
            }
        });
}

static EXITING: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

#[cfg(target_os = "android")]
#[no_mangle]
pub extern "system" fn Java_com_crackrammer_prismrover_MainActivity_nativeSetVaultKek(
    env: jni::JNIEnv,
    _class: jni::objects::JObject,
    kek_bytes: jni::objects::JByteArray,
) {
    if let Ok(raw) = env.convert_byte_array(kek_bytes) {
        if raw.len() == 32 {
            let mut key = [0u8; 32];
            key.copy_from_slice(&raw);
            rover_crypto::set_process_external_kek(
                key,
                rover_crypto::VaultSecurityBackend::AndroidKeystore,
            );
        }
    }
}

#[tauri::command]
async fn prover_hide_to_tray(window: tauri::WebviewWindow) -> bool {
    #[cfg(desktop)]
    {
        tray::desktop::hide_if_restorable(window).await
    }
    #[cfg(mobile)]
    {
        let _ = window;
        false
    }
}

#[tauri::command]
async fn prover_exit(app: tauri::AppHandle) {
    #[cfg(desktop)]
    let _ = commands::prover_set_window_shortcut(app.clone(), String::new()).await;
    EXITING.store(true, std::sync::atomic::Ordering::Release);
    app.exit(0);
}
