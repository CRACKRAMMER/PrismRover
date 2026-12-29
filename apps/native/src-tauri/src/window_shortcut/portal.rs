//! Wayland global shortcuts belong to the compositor. Use a dedicated
//! session bus connection per binding: closing it also cancels outstanding
//! portal requests and releases the session on disable, quit or rejection.
use futures_util::StreamExt;
use std::{collections::HashMap, time::Duration};
use tauri::AppHandle;
use tokio::{task::JoinHandle, time::timeout};
use zbus::{
    zvariant::{OwnedObjectPath, OwnedValue, Value},
    Connection, Proxy,
};

const DESKTOP: &str = "org.freedesktop.portal.Desktop";
const ROOT: &str = "/org/freedesktop/portal/desktop";
const ID: &str = "toggle-main-window";
const ERROR: &str = "shortcut portal unavailable";
type Properties = HashMap<String, OwnedValue>;
type Shortcuts = Vec<(String, Properties)>;
type Result<T> = std::result::Result<T, &'static str>;

fn matches_chord(shortcuts: &Shortcuts, letter: u8) -> bool {
    // preferred_trigger is a hint. Do not silently register a previously
    // saved or remapped system key that could conflict with in-app bindings.
    let [(name, props)] = &shortcuts[..] else {
        return false;
    };
    let Some(trigger) = props
        .get("trigger_description")
        .and_then(|v| <&str>::try_from(v).ok())
    else {
        return false;
    };
    if name != ID || trigger.len() > 80 {
        return false;
    }
    let mut found = 0_u8;
    for part in trigger.split('+') {
        let bit = match part.trim().to_ascii_uppercase().as_str() {
            "CTRL" | "CONTROL" => 1,
            "ALT" => 2,
            "SHIFT" => 4,
            key if key.as_bytes() == [letter] => 8,
            _ => return false,
        };
        if found & bit != 0 {
            return false;
        }
        found |= bit;
    }
    found == 15
}

async fn request(
    portal: &Proxy<'_>,
    sender: &str,
    token: &str,
    method: &str,
    args: &(impl serde::Serialize + zbus::zvariant::Type),
) -> Result<Properties> {
    let path = format!("{ROOT}/request/{sender}/{token}");
    let request = Proxy::new(
        portal.connection(),
        DESKTOP,
        path.as_str(),
        "org.freedesktop.portal.Request",
    )
    .await
    .map_err(|_| ERROR)?;
    // Subscribe before making the request: fast approvals need not wait
    // for the method return to deliver the signal.
    let mut responses = request
        .receive_signal("Response")
        .await
        .map_err(|_| ERROR)?;
    let id: OwnedObjectPath = portal.call(method, args).await.map_err(|_| ERROR)?;
    if id.as_str() != path {
        return Err(ERROR);
    }
    let reply = responses.next().await.ok_or(ERROR)?;
    let (status, props): (u32, Properties) = reply.body().deserialize().map_err(|_| ERROR)?;
    if status != 0 {
        return Err("shortcut request rejected");
    }
    Ok(props)
}

async fn bind(app: AppHandle, letter: u8) -> Result<JoinHandle<()>> {
    let bus = Connection::session().await.map_err(|_| ERROR)?;
    let sender = bus
        .unique_name()
        .ok_or(ERROR)?
        .as_str()
        .trim_start_matches(':')
        .replace('.', "_");
    let portal = Proxy::new_owned(
        bus.clone(),
        DESKTOP,
        ROOT,
        "org.freedesktop.portal.GlobalShortcuts",
    )
    .await
    .map_err(|_| ERROR)?;
    let mut changes = portal.receive_owner_changed().await.map_err(|_| ERROR)?;
    let options = HashMap::from([
        ("handle_token", Value::from("create")),
        ("session_handle_token", Value::from("window")),
    ]);
    let mut result = request(&portal, &sender, "create", "CreateSession", &options).await?;
    let path =
        String::try_from(result.remove("session_handle").ok_or(ERROR)?).map_err(|_| ERROR)?;
    if path != format!("{ROOT}/session/{sender}/window") {
        return Err(ERROR);
    }
    let session = OwnedObjectPath::try_from(path).map_err(|_| ERROR)?;
    let handle = Proxy::new_owned(
        bus,
        DESKTOP,
        session.clone(),
        "org.freedesktop.portal.Session",
    )
    .await
    .map_err(|_| ERROR)?;
    let mut closed = handle.receive_signal("Closed").await.map_err(|_| ERROR)?;
    let mut activated = portal
        .receive_signal("Activated")
        .await
        .map_err(|_| ERROR)?;
    let mut remapped = portal
        .receive_signal("ShortcutsChanged")
        .await
        .map_err(|_| ERROR)?;
    let trigger = format!("CTRL+ALT+SHIFT+{}", char::from(letter.to_ascii_lowercase()));
    let action = HashMap::from([
        (
            "description",
            Value::from(concat!("Show or hide ", env!("PRODUCT_NAME"))),
        ),
        ("preferred_trigger", Value::from(trigger.as_str())),
    ]);
    let args = (
        &session,
        vec![(ID, action)],
        "",
        HashMap::from([("handle_token", Value::from("bind"))]),
    );
    let mut reply = request(&portal, &sender, "bind", "BindShortcuts", &args).await?;
    let actual = Shortcuts::try_from(reply.remove("shortcuts").ok_or(ERROR)?).map_err(|_| ERROR)?;
    if !matches_chord(&actual, letter) {
        return Err("shortcut not assigned as requested");
    }
    Ok(tokio::spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = changes.next() => break,
                _ = closed.next() => break,
                event = remapped.next() => {
                    let Some(event) = event else {break};
                    let Ok((id, shortcuts)) = event.body().deserialize::<(OwnedObjectPath,Shortcuts)>() else {break};
                    if id == session && !matches_chord(&shortcuts,letter) {break;}
                }
                event = activated.next() => {
                    let Some(event) = event else {break};
                    let Ok((id, key, _, _)) = event.body().deserialize::<(OwnedObjectPath,String,u64,Properties)>() else {continue};
                    if id == session && key == ID { crate::tray::desktop::toggle_main_window(&app,false); }
                }
            }
        }
        super::lost(&app);
    }))
}

pub(super) async fn register(app: AppHandle, letter: u8) -> Result<JoinHandle<()>> {
    timeout(Duration::from_secs(90), bind(app, letter))
        .await
        .map_err(|_| ERROR)?
}
