pub mod commands;
pub mod ssh_client;
pub mod storage;
pub mod tls_pin;
pub mod transport;
pub mod tray;

use crate::commands::AppState;
use crate::storage::NativeVault;
use crate::transport::NativeTransportManager;
use std::sync::Arc;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let vault = Arc::new(
        NativeVault::open(NativeVault::default_dir()).expect("initialize PrismRover native vault"),
    );
    let transport = Arc::new(NativeTransportManager::new());

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState { vault, transport })
        .invoke_handler(tauri::generate_handler![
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
        .run(tauri::generate_context!())
        .expect("error while running PrismRover native application");
}
