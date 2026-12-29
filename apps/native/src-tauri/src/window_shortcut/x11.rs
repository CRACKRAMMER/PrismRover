//! Hold a single passive press on its own X connection. Closing the
//! connection releases every lock-mask variant, including partial binds.
//! No polling thread or root event subscription is needed when idle.
use std::{error::Error, os::fd::AsFd, time::Duration};
use tauri::AppHandle;
use tokio::{io::unix::AsyncFd, task::JoinHandle, time::timeout};
use x11rb::{
    connection::Connection,
    protocol::{
        xkb::{self, ConnectionExt as _},
        xproto::{ConnectionExt as _, GrabMode, ModMask},
        Event,
    },
    rust_connection::RustConnection,
};

fn grab(letter: u8) -> Result<(RustConnection, u8), Box<dyn Error>> {
    let (conn, screen) = RustConnection::connect(None)?;
    let setup = conn.setup();
    let root = setup.roots.get(screen).ok_or("no root window")?.root;
    let start = setup.min_keycode;
    let count = setup
        .max_keycode
        .checked_sub(start)
        .and_then(|n| n.checked_add(1))
        .ok_or("invalid keyboard mapping")?;
    let map = conn.get_keyboard_mapping(start, count)?.reply()?;
    let width = usize::from(map.keysyms_per_keycode);
    if width == 0 {
        return Err("empty keyboard mapping".into());
    }
    let offset = map
        .keysyms
        .chunks_exact(width)
        .position(|symbols| symbols.contains(&u32::from(letter)))
        .ok_or("key unavailable")?;
    let code = start
        .checked_add(u8::try_from(offset)?)
        .ok_or("invalid key")?;
    conn.xkb_use_extension(1, 0)?.reply()?;
    let repeat = xkb::PerClientFlag::DETECTABLE_AUTO_REPEAT;
    conn.xkb_per_client_flags(
        xkb::ID::USE_CORE_KBD.into(),
        repeat,
        repeat,
        Default::default(),
        Default::default(),
        Default::default(),
    )?
    .reply()?;
    let mods = ModMask::CONTROL | ModMask::M1 | ModMask::SHIFT;
    for extra in [
        ModMask::default(),
        ModMask::LOCK,
        ModMask::M2,
        ModMask::LOCK | ModMask::M2,
    ] {
        conn.grab_key(
            false,
            root,
            mods | extra,
            code,
            GrabMode::ASYNC,
            GrabMode::ASYNC,
        )?
        .check()?;
    }
    Ok((conn, code))
}

pub(super) async fn register(app: AppHandle, letter: u8) -> Result<JoinHandle<()>, &'static str> {
    let (conn, code) = timeout(
        Duration::from_secs(5),
        tokio::task::spawn_blocking(move || grab(letter).map_err(|_| "shortcut unavailable")),
    )
    .await
    .map_err(|_| "shortcut timeout")?
    .map_err(|_| "shortcut unavailable")??;
    let fd = conn
        .stream()
        .as_fd()
        .try_clone_to_owned()
        .map_err(|_| "shortcut unavailable")?;
    // SAFETY: the reactor owns this private OwnedFd for its entire lifetime.
    // x11rb only reads its own descriptor and cannot close or replace this one.
    let socket = unsafe { AsyncFd::register(fd) }.map_err(|_| "shortcut unavailable")?;
    Ok(tokio::spawn(async move {
        let mut down = false;
        loop {
            loop {
                match conn.poll_for_event() {
                    Ok(Some(Event::KeyPress(event))) if event.detail == code && !down => {
                        down = true;
                        crate::tray::desktop::toggle_main_window(&app, false);
                    }
                    Ok(Some(Event::KeyRelease(event))) if event.detail == code => down = false,
                    Ok(Some(_)) => (),
                    Ok(None) => break,
                    Err(_) => return super::lost(&app),
                }
            }
            let Ok(mut ready) = socket.readable().await else {
                return super::lost(&app);
            };
            ready.clear_ready();
        }
    }))
}
