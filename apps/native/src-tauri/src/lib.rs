pub mod commands;
pub mod local_env;
pub mod ssh_client;
pub mod storage;
pub mod tls_pin;
pub mod transport;
pub mod tray;

use crate::commands::AppState;
use crate::local_env::LocalDaemonController;
use crate::storage::NativeVault;
use crate::transport::NativeTransportManager;
use std::sync::Arc;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let vault = Arc::new(
        NativeVault::open(NativeVault::default_dir()).expect("initialize PrismRover native vault"),
    );
    let transport = Arc::new(NativeTransportManager::new());
    let local_daemon = Arc::new(LocalDaemonController::new());
    let exit_daemon = Arc::clone(&local_daemon);

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState {
            vault,
            transport,
            local_daemon,
        })
        .invoke_handler(tauri::generate_handler![
            commands::prover_probe_local_env,
            commands::prover_local_engine_status,
            commands::prover_local_engine_start,
            commands::prover_local_engine_stop,
            commands::prover_pick_local_folder,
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
            commands::prover_update_tray_pending,
            commands::prover_send_approval_notification,
        ]);

    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        builder = builder
            .plugin(tauri_plugin_global_shortcut::Builder::new().build())
            .setup(|app| {
                let _ = tray::desktop::setup_tray_and_shortcuts(app.handle());
                Ok(())
            });
    }

    builder
        .build(tauri::generate_context!())
        .expect("error while building PrismRover native application")
        .run(move |_app, event| {
            if let tauri::RunEvent::Exit = event {
                exit_daemon.shutdown_if_local_only();
            }
        });
}
