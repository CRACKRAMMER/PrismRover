use crate::local_env::{LocalDaemonController, LocalDaemonStatus, LocalEnvReport};
use crate::ssh_client::{
    bootstrap_ssh_host, parse_local_ssh_config, probe_ssh_host, ParsedSshHost, SshBootstrapRequest,
    SshBootstrapResult, SshProbeResult,
};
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
pub async fn prover_probe_local_env(state: State<'_, AppState>) -> Result<LocalEnvReport, String> {
    let local = state.local_daemon.clone();
    tauri::async_runtime::spawn_blocking(move || local.probe_env())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn prover_local_engine_status(
    state: State<'_, AppState>,
) -> Result<LocalDaemonStatus, String> {
    let local = state.local_daemon.clone();
    tauri::async_runtime::spawn_blocking(move || local.status())
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn prover_stage_engine_upgrade(
    state: State<'_, AppState>,
    node_id: String,
) -> Result<(), String> {
    #[cfg(desktop)]
    {
        let local = state.local_daemon.clone();
        tauri::async_runtime::spawn_blocking(move || local.stage_upgrade(&node_id))
            .await
            .map_err(|e| e.to_string())?
    }
    #[cfg(not(desktop))]
    {
        let _ = (state, node_id);
        Ok(())
    }
}

#[tauri::command]
pub async fn prover_local_engine_start(
    state: State<'_, AppState>,
    remote_enabled: bool,
    coord_url: Option<String>,
) -> Result<LocalDaemonStatus, String> {
    let local = state.local_daemon.clone();
    tauri::async_runtime::spawn_blocking(move || local.start_engine(remote_enabled, coord_url))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn prover_local_engine_force_stop(
    state: State<'_, AppState>,
    instance: String,
) -> Result<(), String> {
    let local = state.local_daemon.clone();
    tauri::async_runtime::spawn_blocking(move || local.force_stop_engine(&instance))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn prover_pick_local_folder(app: AppHandle) -> Result<Option<String>, String> {
    #[cfg(desktop)]
    {
        use tauri_plugin_dialog::DialogExt;
        tauri::async_runtime::spawn_blocking(move || {
            let Some(folder) = app.dialog().file().blocking_pick_folder() else {
                return Ok(None);
            };
            let path = folder.into_path().map_err(|e| e.to_string())?;
            let name = path
                .into_os_string()
                .into_string()
                .map_err(|_| "Folder path is not UTF-8")?;
            Ok(Some(name))
        })
        .await
        .map_err(|e| e.to_string())?
    }
    #[cfg(mobile)]
    {
        let _ = app;
        Ok(None)
    }
}

#[tauri::command]
pub fn prover_secure_get(
    state: State<'_, AppState>,
    key: String,
) -> Result<Option<String>, String> {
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
pub fn prover_device_identity(state: State<'_, AppState>) -> Result<DeviceIdentitySummary, String> {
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
    expected_host: Option<String>,
    previous_fingerprint: Option<String>,
) -> Result<String, String> {
    state.vault.commit_host_pin(
        &host_id, expected_host.as_deref(), &fingerprint, previous_fingerprint.as_deref(),
    )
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
    state
        .transport
        .connect_node(app, params, &state.vault)
        .await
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
pub async fn prover_ssh_bootstrap_host(
    state: State<'_, AppState>,
    request: SshBootstrapRequest,
) -> Result<SshBootstrapResult, String> {
    bootstrap_ssh_host(state.vault.clone(), request, &state.transport.gateways).await
}

#[tauri::command]
pub async fn prover_ssh_close_gateway(state: State<'_, AppState>, gateway_id: String) -> Result<(), String> {
    state.transport.gateways.close(&gateway_id).await;
    Ok(())
}

#[tauri::command]
pub fn prover_update_tray_pending(
    app: AppHandle,
    count: u32,
    running: u32,
    online: bool,
    zh: bool,
) -> Result<(), String> {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        crate::tray::desktop::update_status(&app, zh, online, running, count)
            .map_err(|e| e.to_string())?;
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (&app, count, running, online, zh);
    }
    Ok(())
}

fn notice_fields(question:bool, zh:bool, route:&str) -> Result<(&'static str, i32),String> {
    if route.len()!=32 || !route.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("invalid notification handle".into());
    }
    let id = (u32::from_str_radix(&route[..8],16).map_err(|_|"invalid notification handle")? & 0x7fff_ffff) as i32;
    let body=match (question,zh) {
        (true,true)=>"有一个问题等待回答",
        (true,false)=>"A question needs your input",
        (false,true)=>"有一项操作等待审批",
        (false,false)=>"An action needs approval",
    };
    Ok((body,id))
}

#[tauri::command]
pub fn prover_send_approval_notification(
    app: AppHandle, question:bool,zh:bool,route:String,
) -> Result<(), String> {
    // Do not allow web content, commands or paths in OS notifications.
    let (body,id)=notice_fields(question,zh,&route)?;
    app.notification().builder()
        .id(id)
        .title("PrismRover")
        .body(body)
        .extra("route", route)
        .show()
        .map_err(|_| "notification unavailable".into())
}

pub fn install_notification_actions(app:&AppHandle) {
    use tauri::Emitter;
    let handle=app.clone();
    let _=app.notification().on_action(move |event|{
        if event.action_id()!="tap"{return}
        let Some(route)=event.notification().and_then(|n|n.extra().get("route")).and_then(|v|v.as_str()) else{return};
        if notice_fields(false,false,route).is_err(){return}
        #[cfg(desktop)]
        crate::tray::desktop::toggle_main_window(&handle, true);
        let _ = handle.emit_to("main","prover://notice-tap",route);
    });
}

#[cfg(test)]
mod notice_tests{
    use super::notice_fields;
    #[test]
    fn only_random_opaque_notice_handles_and_generic_text() {
        for invalid in ["", "path/to/a/private/thread", "0123456789012345678901234567890!", "secret"] {
            assert!(notice_fields(true,false,invalid).is_err());
        }
        let code="abcd0123".repeat(4);
        let (body,id)=notice_fields(true,false,&code).unwrap();
        assert_eq!(body,"A question needs your input");
        assert!(id>0);
        assert_eq!(notice_fields(false,true,&code).unwrap().0,"有一项操作等待审批");
    }
}

#[cfg(desktop)]
pub struct DesktopIntegrations {
    pub tray: bool,
    pub(crate) shortcut: crate::window_shortcut::WindowShortcut,
}

#[tauri::command]
pub async fn prover_set_window_shortcut(app: AppHandle, binding: String) -> Result<(), &'static str> {
    #[cfg(desktop)]
    {
        use tauri::Manager;
        app.state::<DesktopIntegrations>().shortcut.apply(&app, &binding).await
    }
    #[cfg(mobile)]
    {
        let _ = (app, binding);
        Err("requires desktop")
    }
}

#[tauri::command]
pub fn prover_native_status(state: State<'_, AppState>, app: AppHandle) -> serde_json::Value {
    #[cfg(desktop)]
    let integrations = {
        use tauri::Manager;
        let flags = app.state::<DesktopIntegrations>();
        serde_json::json!({"tray":flags.tray,"shortcut":flags.shortcut.active()})
    };
    #[cfg(mobile)]
    let _ = app;
    #[cfg(mobile)]
    let integrations = serde_json::Value::Null;
    serde_json::json!({"integrations":integrations,"storage":state.vault.security_backend()})
}

#[tauri::command]
pub fn prover_allow_file_storage(state: State<'_, AppState>) -> Result<(), String> {
    #[cfg(desktop)]
    return state.vault.allow_file_storage();
    #[cfg(mobile)]
    {
        let _ = state;
        Err("requires desktop".into())
    }
}
