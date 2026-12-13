use crate::local_env::{pick_local_folder, LocalDaemonController, LocalDaemonStatus, LocalEnvReport};
use crate::ssh_client::{parse_local_ssh_config, probe_ssh_host, ParsedSshHost, SshProbeResult};
use crate::storage::{DeviceIdentitySummary, NativeVault};
use crate::transport::{
    diagnose_network, probe_stun_udp, ConnectNodeParams, ConnectionSummary, NativeTransportManager,
    NetworkDiagnosis, StunProbeResult,
};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Arc;
use tauri::{AppHandle, State};
use tauri_plugin_notification::NotificationExt;

pub struct AppState {
    pub vault: Arc<NativeVault>,
    pub transport: Arc<NativeTransportManager>,
    pub local_daemon: Arc<LocalDaemonController>,
}

#[tauri::command]
pub fn prover_probe_local_env(state: State<'_, AppState>) -> LocalEnvReport {
    state.local_daemon.probe_env()
}

#[tauri::command]
pub fn prover_local_engine_status(state: State<'_, AppState>) -> LocalDaemonStatus {
    state.local_daemon.status()
}

#[tauri::command]
pub fn prover_local_engine_start(
    state: State<'_, AppState>,
    remote_enabled: bool,
    coord_url: Option<String>,
) -> Result<LocalDaemonStatus, String> {
    state.local_daemon.start_engine(remote_enabled, coord_url)
}

#[tauri::command]
pub fn prover_local_engine_stop(state: State<'_, AppState>) -> Result<(), String> {
    state.local_daemon.stop_engine()
}

#[tauri::command]
pub fn prover_pick_local_folder() -> Result<Option<String>, String> {
    pick_local_folder()
}

#[tauri::command]
pub fn prover_secure_get(state: State<'_, AppState>, key: String) -> Result<Option<String>, String> {
    state.vault.secret_get(&key)
}

#[tauri::command]
pub fn prover_secure_set(
    state: State<'_, AppState>,
    key: String,
    value: String,
) -> Result<(), String> {
    state.vault.secret_set(&key, &value)
}

#[tauri::command]
pub fn prover_secure_delete(state: State<'_, AppState>, key: String) -> Result<(), String> {
    state.vault.secret_delete(&key)
}

#[tauri::command]
pub fn prover_device_identity(
    state: State<'_, AppState>,
) -> Result<DeviceIdentitySummary, String> {
    state.vault.identity_summary()
}

#[tauri::command]
pub fn prover_rotate_dtls_cert(
    state: State<'_, AppState>,
) -> Result<DeviceIdentitySummary, String> {
    state.vault.rotate_dtls_cert()
}

#[tauri::command]
pub fn prover_pin_host_fingerprint(
    state: State<'_, AppState>,
    host_id: String,
    fingerprint: String,
) -> Result<String, String> {
    state.vault.pin_host(&host_id, &fingerprint)
}

#[tauri::command]
pub fn prover_list_pinned_hosts(
    state: State<'_, AppState>,
) -> Result<HashMap<String, String>, String> {
    state.vault.list_pinned_hosts()
}

#[tauri::command]
pub async fn prover_connect_node(
    app: AppHandle,
    state: State<'_, AppState>,
    params: ConnectNodeParams,
) -> Result<ConnectionSummary, String> {
    state.transport.connect_node(app, params).await
}

#[tauri::command]
pub async fn prover_disconnect_node(
    state: State<'_, AppState>,
    node_id: String,
) -> Result<(), String> {
    state.transport.disconnect_node(&node_id).await;
    Ok(())
}

#[tauri::command]
pub async fn prover_list_connections(
    state: State<'_, AppState>,
) -> Result<Vec<ConnectionSummary>, String> {
    Ok(state.transport.list_connections().await)
}

#[tauri::command]
pub async fn prover_rpc_call(
    state: State<'_, AppState>,
    node_id: String,
    method: String,
    params: Value,
    timeout_ms: Option<u64>,
) -> Result<Value, String> {
    state
        .transport
        .rpc_call(&node_id, &method, params, timeout_ms)
        .await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn prover_coord_request(
    state: State<'_, AppState>,
    coord_url: String,
    method: String,
    path: String,
    body: Option<Value>,
    bearer_token: Option<String>,
    device_id: Option<String>,
) -> Result<Value, String> {
    state
        .transport
        .coord_request(
            &state.vault,
            &coord_url,
            &method,
            &path,
            body,
            bearer_token,
            device_id,
        )
        .await
}

#[tauri::command]
pub async fn prover_probe_stun(stun_addr: String) -> Result<StunProbeResult, String> {
    Ok(probe_stun_udp(&stun_addr).await)
}

#[tauri::command]
pub async fn prover_diagnose_network(
    stun_addr: Option<String>,
) -> Result<NetworkDiagnosis, String> {
    Ok(diagnose_network(stun_addr).await)
}

#[tauri::command]
pub fn prover_ssh_parse_config() -> Vec<ParsedSshHost> {
    parse_local_ssh_config()
}

#[tauri::command]
pub async fn prover_ssh_probe_host(hostname: String, port: u16) -> Result<SshProbeResult, String> {
    Ok(probe_ssh_host(&hostname, port).await)
}

#[tauri::command]
pub fn prover_update_tray_pending(app: AppHandle, count: u32) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        crate::tray::desktop::update_pending_count(&app, count)?;
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (&app, count);
    }
    Ok(())
}

#[tauri::command]
pub fn prover_send_approval_notification(
    app: AppHandle,
    title: String,
    body: String,
) -> Result<(), String> {
    app.notification()
        .builder()
        .title(&title)
        .body(&body)
        .show()
        .map_err(|e| format!("send notification: {e}"))
}
