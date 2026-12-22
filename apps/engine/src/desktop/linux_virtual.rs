//! Isolated Virtual Display backend for Linux Computer Use v2.
//! Launches ONLY the target debug application inside an isolated virtual screen
//! (`Xvfb` or `kwin_wayland --virtual --xwayland`) and drives it via pure-Rust
//! `x11rb` XTEST + `GetImage` with an independent virtual cursor.
//!
//! Guarantees:
//! - 0% interference with the user's physical mouse, keyboard, or active desktop focus.
//! - Zero external screenshot/input CLI dependencies (no `xdotool`, no `scrot`).
//! - Process-group teardown (`SIGKILL` to `-pgid`) on `Drop` so no compositor/app leaks.

use anyhow::{bail, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env, fs,
    io::Cursor,
    os::unix::fs::PermissionsExt,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::atomic::{AtomicU64, Ordering},
    thread,
    time::{Duration, Instant},
};
use x11rb::{
    connection::Connection,
    protocol::{
        xproto::{self, ConnectionExt as _, ImageFormat, MapState},
        xtest::ConnectionExt as _,
    },
    rust_connection::{DefaultStream, RustConnection},
};
use std::os::unix::net::UnixStream;

static DISPLAY_SEQ: AtomicU64 = AtomicU64::new(1);

extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
}

fn kill_process_group(pid: u32) {
    if pid > 1 {
        unsafe {
            let _ = kill(-(pid as i32), 9);
        }
    }
}

fn find_executable(names: &[&str]) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .filter(|p| p.is_absolute())
        .collect();
    for extra in ["/usr/bin", "/usr/local/bin", "/bin"] {
        let p = PathBuf::from(extra);
        if !dirs.contains(&p) {
            dirs.push(p);
        }
    }
    for dir in dirs {
        for name in names {
            let candidate = dir.join(name);
            if candidate.is_file()
                && candidate
                    .metadata()
                    .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
            {
                return Some(candidate);
            }
        }
    }
    None
}

pub fn available_backend() -> Option<&'static str> {
    if find_executable(&["Xvfb"]).is_some() {
        Some("xvfb")
    } else if find_executable(&["kwin_wayland"]).is_some()
        && find_executable(&["Xwayland"]).is_some()
    {
        Some("kwin_wayland")
    } else {
        None
    }
}

/// Internal entrypoint invoked by `kwin_wayland --exit-with-session <rover-engine>`
/// when `ROVER_VIRTUAL_LAUNCH=1`. Writes the isolated Xwayland `DISPLAY` & `XAUTHORITY`
/// to `ROVER_VDISPLAY_OUT` and executes the requested debug application directly
/// (never via a shell, preventing command injection).
pub fn maybe_run_virtual_launch_helper() -> Option<Result<()>> {
    if env::var("ROVER_VIRTUAL_LAUNCH").ok().as_deref() != Some("1") {
        return None;
    }
    Some(run_virtual_launch_helper())
}

fn run_virtual_launch_helper() -> Result<()> {
    let out_path = env::var("ROVER_VDISPLAY_OUT").context("ROVER_VDISPLAY_OUT missing")?;
    let cmd_bin = env::var("ROVER_VAPP_CMD").context("ROVER_VAPP_CMD missing")?;
    let args_raw = env::var("ROVER_VAPP_ARGS_JSON").unwrap_or_else(|_| "[]".to_string());
    let args: Vec<String> = serde_json::from_str(&args_raw).unwrap_or_default();
    let cwd = env::var("ROVER_VAPP_CWD").unwrap_or_default();

    let display = env::var("DISPLAY").unwrap_or_default();
    let xauth = env::var("XAUTHORITY").unwrap_or_default();
    let wayland = env::var("WAYLAND_DISPLAY").unwrap_or_default();
    let info = json!({
        "display": display,
        "xauthority": xauth,
        "waylandDisplay": wayland,
    });
    let tmp = format!("{out_path}.tmp");
    fs::write(&tmp, info.to_string())?;
    fs::rename(&tmp, &out_path)?;

    let mut cmd = Command::new(&cmd_bin);
    cmd.args(&args)
        .env("GDK_BACKEND", "x11")
        .env("QT_QPA_PLATFORM", "xcb")
        .env("SDL_VIDEODRIVER", "x11")
        .env("ELECTRON_OZONE_PLATFORM_HINT", "x11")
        .env_remove("ROVER_VIRTUAL_LAUNCH")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if !cwd.is_empty() {
        cmd.current_dir(cwd);
    }
    let mut child = cmd.spawn().with_context(|| format!("spawn {cmd_bin}"))?;
    let _ = child.wait();
    Ok(())
}

/// Generates a `0600` Xauthority file containing a random 16-byte `MIT-MAGIC-COOKIE-1`
/// for `display_num` so the isolated Xvfb/Xwayland server never runs with `-ac`.
fn write_xauthority_file(path: &Path, display_num: &str) -> Result<()> {
    let mut cookie = [0u8; 16];
    {
        use std::io::Read;
        let mut f = fs::File::open("/dev/urandom").context("open /dev/urandom")?;
        f.read_exact(&mut cookie).context("read xauth cookie")?;
    }
    let write_counted = |out: &mut Vec<u8>, bytes: &[u8]| {
        out.extend_from_slice(&(bytes.len() as u16).to_be_bytes());
        out.extend_from_slice(bytes);
    };
    let mut buf = Vec::with_capacity(64);
    // FamilyWild (0xFFFF) allows matching local Unix socket connections regardless of hostname.
    buf.extend_from_slice(&0xFFFFu16.to_be_bytes());
    write_counted(&mut buf, b"");
    write_counted(&mut buf, display_num.as_bytes());
    write_counted(&mut buf, b"MIT-MAGIC-COOKIE-1");
    write_counted(&mut buf, &cookie);

    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let mut file = fs::OpenOptions::new()
        .create(true)
        .truncate(true)
        .write(true)
        .mode(0o600)
        .open(path)
        .context("create xauthority file")?;
    file.write_all(&buf).context("write xauthority file")?;
    file.sync_all().ok();
    Ok(())
}

/// Parses an Xauthority binary file and returns the first matching auth `(name, data)` pair.
fn parse_xauthority(path: &Path, display_num: &str) -> Option<(Vec<u8>, Vec<u8>)> {
    let bytes = fs::read(path).ok()?;
    let mut pos = 0usize;
    let read_u16 = |buf: &[u8], idx: &mut usize| -> Option<u16> {
        if *idx + 2 > buf.len() {
            return None;
        }
        let val = u16::from_be_bytes([buf[*idx], buf[*idx + 1]]);
        *idx += 2;
        Some(val)
    };
    let read_counted = |buf: &[u8], idx: &mut usize| -> Option<Vec<u8>> {
        let len = read_u16(buf, idx)? as usize;
        if *idx + len > buf.len() {
            return None;
        }
        let slice = buf[*idx..*idx + len].to_vec();
        *idx += len;
        Some(slice)
    };

    let mut fallback = None;
    while pos < bytes.len() {
        let _family = read_u16(&bytes, &mut pos)?;
        let _addr = read_counted(&bytes, &mut pos)?;
        let number = read_counted(&bytes, &mut pos)?;
        let name = read_counted(&bytes, &mut pos)?;
        let data = read_counted(&bytes, &mut pos)?;
        let num_str = String::from_utf8_lossy(&number);
        if num_str == display_num || num_str.is_empty() {
            return Some((name, data));
        }
        if fallback.is_none() {
            fallback = Some((name, data));
        }
    }
    fallback
}

fn connect_x11(display: &str, xauthority: Option<&Path>) -> Result<(RustConnection, usize)> {
    let trimmed = display.trim().trim_start_matches(':');
    let mut parts = trimmed.split('.');
    let display_num = parts
        .next()
        .filter(|s| !s.is_empty() && s.chars().all(|c| c.is_ascii_digit()))
        .with_context(|| format!("invalid local X11 display: {display}"))?;
    let screen: usize = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let sock_path = format!("/tmp/.X11-unix/X{display_num}");
    let unix = UnixStream::connect(&sock_path)
        .with_context(|| format!("connect X11 Unix socket {sock_path}"))?;
    let (stream, _) = DefaultStream::from_unix_stream(unix)
        .with_context(|| format!("wrap X11 Unix stream for {display}"))?;
    let auth = xauthority
        .and_then(|p| parse_xauthority(p, display_num))
        .unwrap_or_default();
    let conn = RustConnection::connect_to_stream_with_auth_info(stream, screen, auth.0, auth.1)
        .with_context(|| format!("X11 handshake failed on {display}"))?;
    Ok((conn, screen))
}

struct MappedWindow {
    id: u32,
    title: String,
    x: i16,
    y: i16,
    width: u16,
    height: u16,
}

struct VirtualKeymap {
    map: HashMap<u32, (u8, bool)>,
    shift: Option<u8>,
    ctrl: Option<u8>,
    alt: Option<u8>,
    super_k: Option<u8>,
}

struct ManagedGroup {
    child: Child,
}

impl Drop for ManagedGroup {
    fn drop(&mut self) {
        let pid = self.child.id();
        kill_process_group(pid);
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct IsolatedVirtualSession {
    _runtime_dir: tempfile::TempDir,
    _compositor: ManagedGroup,
    _xserver: Option<ManagedGroup>,
    _app: Option<ManagedGroup>,
    conn: RustConnection,
    root: u32,
    backend: &'static str,
    display: String,
    command_label: String,
    width: u16,
    height: u16,
    cursor_x: i16,
    cursor_y: i16,
    last_click_ring: Option<(i16, i16)>,
    keymap: HashMap<u32, (u8, bool)>,
    shift_keycode: Option<u8>,
    ctrl_keycode: Option<u8>,
    alt_keycode: Option<u8>,
    super_keycode: Option<u8>,
}

impl IsolatedVirtualSession {
    pub fn launch(a: &Value) -> Result<Self> {
        let command = a
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.contains('\0'))
            .context("command required for isolated virtual display launch")?;
        let args: Vec<String> = a
            .get("args")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let cwd = a
            .get("cwd")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("");
        if !cwd.is_empty() {
            ensure!(Path::new(cwd).is_dir(), "working directory does not exist");
        }
        let width = a
            .get("width")
            .and_then(Value::as_u64)
            .unwrap_or(1280)
            .clamp(320, 2560) as u16;
        let height = a
            .get("height")
            .and_then(Value::as_u64)
            .unwrap_or(800)
            .clamp(240, 1600) as u16;

        let runtime_dir = tempfile::Builder::new()
            .prefix("prismrover-vdisp-")
            .tempdir()?;
        let _ = fs::set_permissions(runtime_dir.path(), fs::Permissions::from_mode(0o700));

        let (backend, display, xauth_path, compositor, xserver, app) =
            if let Some(xvfb) = find_executable(&["Xvfb"]) {
                let dnum = pick_free_x11_display()?;
                let display = format!(":{dnum}");
                let sock = PathBuf::from(format!("/tmp/.X11-unix/X{dnum}"));
                let xauth_file = runtime_dir.path().join("xauth");
                write_xauthority_file(&xauth_file, &dnum.to_string())?;
                let xauth_str = xauth_file.to_string_lossy().into_owned();
                let mut cmd = Command::new(xvfb);
                cmd.args([
                    &display,
                    "-screen",
                    "0",
                    &format!("{width}x{height}x24"),
                    "-auth",
                    &xauth_str,
                    "-nolisten",
                    "tcp",
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .process_group(0);
                let mut comp = ManagedGroup {
                    child: cmd.spawn().context("spawn Xvfb")?,
                };
                wait_for_path(&sock, &mut comp.child, Duration::from_secs(6))
                    .context("Xvfb socket did not become ready")?;

                let mut app_cmd = Command::new(command);
                app_cmd
                    .args(&args)
                    .env("DISPLAY", &display)
                    .env("XAUTHORITY", &xauth_file)
                    .env("GDK_BACKEND", "x11")
                    .env("QT_QPA_PLATFORM", "xcb")
                    .env("SDL_VIDEODRIVER", "x11")
                    .env("ELECTRON_OZONE_PLATFORM_HINT", "x11")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .process_group(0);
                if !cwd.is_empty() {
                    app_cmd.current_dir(cwd);
                }
                let app_child = ManagedGroup {
                    child: app_cmd
                        .spawn()
                        .with_context(|| format!("spawn isolated app {command}"))?,
                };
                ("xvfb", display, Some(xauth_file), comp, None, Some(app_child))
            } else if let Some(kwin) = find_executable(&["kwin_wayland"]) {
                let xwayland = find_executable(&["Xwayland"])
                    .context("Xwayland is required alongside kwin_wayland")?;
                let seq = DISPLAY_SEQ.fetch_add(1, Ordering::Relaxed);
                let wayland_sock = format!("wayland-rover-v{}-{seq}", std::process::id());
                let wayland_sock_path = runtime_dir.path().join(&wayland_sock);

                // 1. Start an isolated virtual KWin Wayland compositor (zero host interference).
                let mut comp_cmd = Command::new(kwin);
                comp_cmd
                    .args([
                        "--virtual",
                        "--no-lockscreen",
                        "--no-global-shortcuts",
                        "--no-kactivities",
                        "--width",
                        &width.to_string(),
                        "--height",
                        &height.to_string(),
                        "--socket",
                        &wayland_sock,
                    ])
                    .env("XDG_RUNTIME_DIR", runtime_dir.path())
                    .env("QT_QPA_PLATFORM", "wayland")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .process_group(0);
                let mut comp = ManagedGroup {
                    child: comp_cmd.spawn().context("spawn kwin_wayland --virtual")?,
                };
                wait_for_path(&wayland_sock_path, &mut comp.child, Duration::from_secs(8))
                    .context("kwin_wayland virtual Wayland socket did not become ready")?;

                // 2. Start a ROOTFUL Xwayland server on top of that isolated virtual Wayland
                // display with a private 0600 Xauthority cookie (never -ac).
                let dnum = pick_free_x11_display()?;
                let display = format!(":{dnum}");
                let x11_sock = PathBuf::from(format!("/tmp/.X11-unix/X{dnum}"));
                let xauth_file = runtime_dir.path().join("xauth");
                write_xauthority_file(&xauth_file, &dnum.to_string())?;
                let xauth_str = xauth_file.to_string_lossy().into_owned();
                let mut xw_cmd = Command::new(xwayland);
                xw_cmd
                    .args([
                        &display,
                        "-geometry",
                        &format!("{width}x{height}"),
                        "-auth",
                        &xauth_str,
                        "-nolisten",
                        "tcp",
                    ])
                    .env("XDG_RUNTIME_DIR", runtime_dir.path())
                    .env("WAYLAND_DISPLAY", &wayland_sock)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .process_group(0);
                let mut xw = ManagedGroup {
                    child: xw_cmd.spawn().context("spawn rootful Xwayland")?,
                };
                wait_for_path(&x11_sock, &mut xw.child, Duration::from_secs(8))
                    .context("rootful Xwayland socket did not become ready")?;

                // 3. Spawn ONLY the target debug application directly inside the isolated X11 display.
                let mut app_cmd = Command::new(command);
                app_cmd
                    .args(&args)
                    .env("DISPLAY", &display)
                    .env("XAUTHORITY", &xauth_file)
                    .env("GDK_BACKEND", "x11")
                    .env("QT_QPA_PLATFORM", "xcb")
                    .env("SDL_VIDEODRIVER", "x11")
                    .env("ELECTRON_OZONE_PLATFORM_HINT", "x11")
                    .env_remove("WAYLAND_DISPLAY")
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .process_group(0);
                if !cwd.is_empty() {
                    app_cmd.current_dir(cwd);
                }
                let app_child = ManagedGroup {
                    child: app_cmd
                        .spawn()
                        .with_context(|| format!("spawn isolated app {command}"))?,
                };
                ("kwin_wayland", display, Some(xauth_file), comp, Some(xw), Some(app_child))
            } else {
                bail!("Install Xvfb or kwin_wayland + Xwayland for Isolated Virtual Display mode");
            };

        // Retry X11 handshake briefly while the display server finishes initializing.
        let deadline = Instant::now() + Duration::from_secs(5);
        let (conn, screen_idx) = loop {
            match connect_x11(&display, xauth_path.as_deref()) {
                Ok(c) => break c,
                Err(e) if Instant::now() < deadline => {
                    let _ = e;
                    thread::sleep(Duration::from_millis(80));
                }
                Err(e) => return Err(e),
            }
        };

        let root = conn.setup().roots[screen_idx].root;
        // Verify XTEST extension is available inside the isolated server.
        let _ = conn
            .xtest_get_version(2, 2)?
            .reply()
            .context("XTEST extension unavailable in virtual display")?;

        let km = build_keymap(&conn)?;

        let mut session = Self {
            _runtime_dir: runtime_dir,
            _compositor: compositor,
            _xserver: xserver,
            _app: app,
            conn,
            root,
            backend,
            display,
            command_label: command.to_string(),
            width,
            height,
            cursor_x: (width / 2) as i16,
            cursor_y: (height / 2) as i16,
            last_click_ring: None,
            keymap: km.map,
            shift_keycode: km.shift,
            ctrl_keycode: km.ctrl,
            alt_keycode: km.alt,
            super_keycode: km.super_k,
        };

        // Give the target GUI app a short grace window to map its first window.
        let wait_win = Instant::now() + Duration::from_millis(1200);
        while Instant::now() < wait_win {
            if !session.list_mapped_windows().unwrap_or_default().is_empty() {
                break;
            }
            thread::sleep(Duration::from_millis(80));
        }
        let _ = session.move_cursor(session.cursor_x, session.cursor_y);
        Ok(session)
    }

    fn resolve_xy(&self, a: &Value) -> (i16, i16) {
        let rx = a.get("x").and_then(Value::as_f64);
        let ry = a.get("y").and_then(Value::as_f64);
        match (rx, ry) {
            (Some(x), Some(y)) => {
                let px = if (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y) {
                    (x * self.width as f64).round() as i16
                } else {
                    x.round() as i16
                };
                let py = if (0.0..=1.0).contains(&x) && (0.0..=1.0).contains(&y) {
                    (y * self.height as f64).round() as i16
                } else {
                    y.round() as i16
                };
                (
                    px.clamp(0, self.width.saturating_sub(1) as i16),
                    py.clamp(0, self.height.saturating_sub(1) as i16),
                )
            }
            _ => (self.cursor_x, self.cursor_y),
        }
    }

    fn move_cursor(&mut self, x: i16, y: i16) -> Result<()> {
        self.cursor_x = x.clamp(0, self.width.saturating_sub(1) as i16);
        self.cursor_y = y.clamp(0, self.height.saturating_sub(1) as i16);
        self.conn.xtest_fake_input(
            xproto::MOTION_NOTIFY_EVENT,
            0,
            x11rb::CURRENT_TIME,
            self.root,
            self.cursor_x,
            self.cursor_y,
            0,
        )?;
        self.conn.flush()?;
        Ok(())
    }

    fn click(&mut self, x: i16, y: i16, button: u8, count: u8) -> Result<()> {
        self.move_cursor(x, y)?;
        thread::sleep(Duration::from_millis(20));
        for _ in 0..count.clamp(1, 3) {
            self.conn.xtest_fake_input(
                xproto::BUTTON_PRESS_EVENT,
                button,
                x11rb::CURRENT_TIME,
                self.root,
                0,
                0,
                0,
            )?;
            self.conn.flush()?;
            thread::sleep(Duration::from_millis(25));
            self.conn.xtest_fake_input(
                xproto::BUTTON_RELEASE_EVENT,
                button,
                x11rb::CURRENT_TIME,
                self.root,
                0,
                0,
                0,
            )?;
            self.conn.flush()?;
            thread::sleep(Duration::from_millis(35));
        }
        self.last_click_ring = Some((self.cursor_x, self.cursor_y));
        Ok(())
    }

    fn scroll(&mut self, x: i16, y: i16, delta_y: f64) -> Result<()> {
        self.move_cursor(x, y)?;
        let button: u8 = if delta_y < 0.0 { 4 } else { 5 };
        let steps = ((delta_y.abs() / 120.0).ceil() as u8).clamp(1, 8);
        for _ in 0..steps {
            self.conn.xtest_fake_input(
                xproto::BUTTON_PRESS_EVENT,
                button,
                x11rb::CURRENT_TIME,
                self.root,
                self.cursor_x,
                self.cursor_y,
                0,
            )?;
            self.conn.xtest_fake_input(
                xproto::BUTTON_RELEASE_EVENT,
                button,
                x11rb::CURRENT_TIME,
                self.root,
                self.cursor_x,
                self.cursor_y,
                0,
            )?;
        }
        self.conn.flush()?;
        Ok(())
    }

    fn tap_keycode(&self, keycode: u8, mods: &[u8]) -> Result<()> {
        for &m in mods {
            self.conn.xtest_fake_input(
                xproto::KEY_PRESS_EVENT,
                m,
                x11rb::CURRENT_TIME,
                self.root,
                0,
                0,
                0,
            )?;
        }
        self.conn.xtest_fake_input(
            xproto::KEY_PRESS_EVENT,
            keycode,
            x11rb::CURRENT_TIME,
            self.root,
            0,
            0,
            0,
        )?;
        self.conn.xtest_fake_input(
            xproto::KEY_RELEASE_EVENT,
            keycode,
            x11rb::CURRENT_TIME,
            self.root,
            0,
            0,
            0,
        )?;
        for &m in mods.iter().rev() {
            self.conn.xtest_fake_input(
                xproto::KEY_RELEASE_EVENT,
                m,
                x11rb::CURRENT_TIME,
                self.root,
                0,
                0,
                0,
            )?;
        }
        self.conn.flush()?;
        Ok(())
    }

    fn type_text(&self, text: &str) -> Result<()> {
        for ch in text.chars() {
            let sym = char_to_keysym(ch);
            if let Some(&(kc, need_shift)) = self.keymap.get(&sym) {
                let mut mods = Vec::new();
                if need_shift {
                    if let Some(sk) = self.shift_keycode {
                        mods.push(sk);
                    }
                }
                self.tap_keycode(kc, &mods)?;
                thread::sleep(Duration::from_millis(8));
            }
        }
        Ok(())
    }

    fn press_key_combo(&self, combo: &str) -> Result<()> {
        if let Err(reason) = super::safety::check_blocked_key_combo("linux", combo) {
            bail!("{reason}");
        }
        let mut mods = Vec::new();
        let mut main_part = "";
        for part in combo.split('+') {
            let p = part.trim();
            match p.to_ascii_lowercase().as_str() {
                "ctrl" | "control" => {
                    if let Some(k) = self.ctrl_keycode {
                        mods.push(k);
                    }
                }
                "alt" | "option" => {
                    if let Some(k) = self.alt_keycode {
                        mods.push(k);
                    }
                }
                "shift" => {
                    if let Some(k) = self.shift_keycode {
                        mods.push(k);
                    }
                }
                "meta" | "super" | "cmd" | "command" => {
                    if let Some(k) = self.super_keycode {
                        mods.push(k);
                    }
                }
                _ => main_part = p,
            }
        }
        let sym = named_key_to_keysym(main_part)
            .with_context(|| format!("unsupported key name: {main_part}"))?;
        let &(kc, need_shift) = self
            .keymap
            .get(&sym)
            .with_context(|| format!("key not mapped in virtual X11 keymap: {main_part}"))?;
        if need_shift {
            if let Some(sk) = self.shift_keycode {
                if !mods.contains(&sk) {
                    mods.push(sk);
                }
            }
        }
        self.tap_keycode(kc, &mods)
    }

    fn window_title(&self, win: u32) -> String {
        if let Ok(atom) = self.conn.intern_atom(false, b"_NET_WM_NAME") {
            if let Ok(atom_reply) = atom.reply() {
                if let Ok(prop) = self.conn.get_property(
                    false,
                    win,
                    atom_reply.atom,
                    xproto::AtomEnum::ANY,
                    0,
                    256,
                ) {
                    if let Ok(r) = prop.reply() {
                        if !r.value.is_empty() {
                            return String::from_utf8_lossy(&r.value).trim().to_string();
                        }
                    }
                }
            }
        }
        if let Ok(prop) = self.conn.get_property(
            false,
            win,
            xproto::AtomEnum::WM_NAME,
            xproto::AtomEnum::STRING,
            0,
            256,
        ) {
            if let Ok(r) = prop.reply() {
                if !r.value.is_empty() {
                    return String::from_utf8_lossy(&r.value).trim().to_string();
                }
            }
        }
        String::new()
    }

    fn list_mapped_windows(&self) -> Result<Vec<MappedWindow>> {
        let tree = self.conn.query_tree(self.root)?.reply()?;
        let mut out = Vec::new();
        for win in tree.children {
            let Ok(attr_cookie) = self.conn.get_window_attributes(win) else {
                continue;
            };
            let Ok(attr) = attr_cookie.reply() else {
                continue;
            };
            if attr.map_state != MapState::VIEWABLE {
                continue;
            }
            let Ok(geom_cookie) = self.conn.get_geometry(win) else {
                continue;
            };
            let Ok(geom) = geom_cookie.reply() else {
                continue;
            };
            if geom.width < 16 || geom.height < 16 {
                continue;
            }
            let (abs_x, abs_y) = self
                .conn
                .translate_coordinates(win, self.root, 0, 0)
                .ok()
                .and_then(|c| c.reply().ok())
                .map(|r| (r.dst_x, r.dst_y))
                .unwrap_or((geom.x, geom.y));
            let title = self.window_title(win);
            out.push(MappedWindow {
                id: win,
                title,
                x: abs_x,
                y: abs_y,
                width: geom.width,
                height: geom.height,
            });
        }
        Ok(out)
    }

    fn capture_png_base64(&self, windows: &[MappedWindow]) -> Result<String> {
        let w = self.width as usize;
        let h = self.height as usize;
        // Dark PrismRover canvas (#09090B)
        let mut rgba = vec![0u8; w * h * 4];
        for px in rgba.as_chunks_mut::<4>().0 {
            px[0] = 0x09;
            px[1] = 0x09;
            px[2] = 0x0B;
            px[3] = 0xFF;
        }

        let mut captured_any = false;
        // Both Xvfb and rootful Xwayland provide a true composited root framebuffer.
        if let Ok(cookie) = self.conn.get_image(
            ImageFormat::Z_PIXMAP,
            self.root,
            0,
            0,
            self.width,
            self.height,
            u32::MAX,
        ) {
            if let Ok(img) = cookie.reply() {
                blit_bgrx(&mut rgba, (w, h), &img.data, (0, 0), (w, h));
                captured_any = true;
            }
        }

        if !captured_any {
            // Fallback: composite viewable top-level X11 windows individually.
            for win in windows {
                if let Ok(cookie) = self.conn.get_image(
                    ImageFormat::Z_PIXMAP,
                    win.id,
                    0,
                    0,
                    win.width,
                    win.height,
                    u32::MAX,
                ) {
                    if let Ok(img) = cookie.reply() {
                        blit_bgrx(
                            &mut rgba,
                            (w, h),
                            &img.data,
                            (win.x as i32, win.y as i32),
                            (win.width as usize, win.height as usize),
                        );
                    }
                }
            }
        }

        // Draw PrismRover virtual cursor pointer & click ripple directly onto the virtual display frame.
        if let Some((rx, ry)) = self.last_click_ring {
            draw_click_ring(&mut rgba, (w, h), rx as i32, ry as i32);
        }
        draw_virtual_cursor(&mut rgba, (w, h), self.cursor_x as i32, self.cursor_y as i32);

        let mut png_bytes = Cursor::new(Vec::new());
        {
            let mut encoder = png::Encoder::new(&mut png_bytes, self.width as u32, self.height as u32);
            encoder.set_color(png::ColorType::Rgba);
            encoder.set_depth(png::BitDepth::Eight);
            let mut writer = encoder.write_header()?;
            writer.write_image_data(&rgba)?;
        }
        Ok(BASE64.encode(png_bytes.into_inner()))
    }

    fn snapshot(&mut self) -> Result<Value> {
        let windows = self.list_mapped_windows().unwrap_or_default();
        let image = self.capture_png_base64(&windows)?;
        let items: Vec<Value> = windows
            .iter()
            .map(|win| {
                let cx = (win.x as f64 + win.width as f64 / 2.0).clamp(0.0, self.width as f64);
                let cy = (win.y as f64 + win.height as f64 / 2.0).clamp(0.0, self.height as f64);
                json!({
                    "id": format!("x11:{}", win.id),
                    "label": if win.title.is_empty() { format!("Window 0x{:x}", win.id) } else { win.title.clone() },
                    "fill": false,
                    "rect": [
                        (win.x as f64 / self.width as f64).clamp(0.0, 1.0),
                        (win.y as f64 / self.height as f64).clamp(0.0, 1.0),
                        (win.width as f64 / self.width as f64).clamp(0.0, 1.0),
                        (win.height as f64 / self.height as f64).clamp(0.0, 1.0),
                    ],
                    "cx": cx.round() as i32,
                    "cy": cy.round() as i32,
                })
            })
            .collect();
        let summary_lines: Vec<String> = windows
            .iter()
            .map(|win| {
                format!(
                    "window 0x{:x} · {} ({}x{} @ {},{})",
                    win.id,
                    if win.title.is_empty() { "untitled" } else { &win.title },
                    win.width,
                    win.height,
                    win.x,
                    win.y,
                )
            })
            .collect();
        let title = windows
            .last()
            .map(|w| w.title.clone())
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| format!("Isolated {} ({})", self.command_label, self.display));

        Ok(json!({
            "mode": "isolated",
            "backend": self.backend,
            "display": self.display,
            "title": title,
            "viewport": { "width": self.width, "height": self.height },
            "cursor": { "x": self.cursor_x, "y": self.cursor_y },
            "image": image,
            "imageFormat": "png",
            "items": items,
            "text": summary_lines.join("\n"),
            "sensitive": false,
        }))
    }

    pub fn perform(&mut self, op: &str, a: &Value) -> Result<Value> {
        self.last_click_ring = None;
        match op {
            "move" | "hover" => {
                let (x, y) = self.resolve_xy(a);
                self.move_cursor(x, y)?;
            }
            "click" => {
                let (x, y) = self.resolve_xy(a);
                let button = match a.get("button").and_then(Value::as_str).unwrap_or("left") {
                    "right" => 3,
                    "middle" => 2,
                    _ => 1,
                };
                let count = a.get("clickCount").and_then(Value::as_u64).unwrap_or(1) as u8;
                self.click(x, y, button, count)?;
                thread::sleep(Duration::from_millis(80));
            }
            "scroll" => {
                let (x, y) = self.resolve_xy(a);
                let delta_y = a
                    .get("deltaY")
                    .and_then(Value::as_f64)
                    .unwrap_or_else(|| if a["text"] == "up" { -360.0 } else { 360.0 });
                self.scroll(x, y, delta_y)?;
                thread::sleep(Duration::from_millis(60));
            }
            "fill" | "type" => {
                if a.get("x").is_some() && a.get("y").is_some() {
                    let (x, y) = self.resolve_xy(a);
                    self.click(x, y, 1, 1)?;
                }
                let text = crate::field(a, "text")?;
                self.type_text(text)?;
                thread::sleep(Duration::from_millis(60));
            }
            "press_key" => {
                let combo = a
                    .get("key")
                    .or_else(|| a.get("text"))
                    .and_then(Value::as_str)
                    .context("key combo required")?;
                self.press_key_combo(combo)?;
                thread::sleep(Duration::from_millis(60));
            }
            "visual_snapshot" => {
                let mut snap = self.snapshot()?;
                if let Some(img) = snap.get("image").cloned() {
                    snap["imageBase64"] = img;
                }
                snap["format"] = json!("png");
                return Ok(snap);
            }
            _ => {}
        }
        self.snapshot()
    }
}

fn pick_free_x11_display() -> Result<u32> {
    let base = 95 + (DISPLAY_SEQ.fetch_add(1, Ordering::Relaxed) % 80) as u32;
    for offset in 0..80 {
        let n = 95 + ((base - 95 + offset) % 80);
        if !Path::new(&format!("/tmp/.X11-unix/X{n}")).exists()
            && !Path::new(&format!("/tmp/.X{n}-lock")).exists()
        {
            return Ok(n);
        }
    }
    bail!("no free X11 display number available")
}

fn wait_for_path(path: &Path, child: &mut Child, timeout: Duration) -> Result<()> {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if path.exists() {
            return Ok(());
        }
        if let Some(status) = child.try_wait()? {
            bail!("virtual display process exited early ({status})");
        }
        thread::sleep(Duration::from_millis(50));
    }
    bail!("timed out waiting for {}", path.display())
}

fn build_keymap(conn: &RustConnection) -> Result<VirtualKeymap> {
    let min_kc = conn.setup().min_keycode;
    let max_kc = conn.setup().max_keycode;
    let count = max_kc.saturating_sub(min_kc).saturating_add(1);
    let reply = conn.get_keyboard_mapping(min_kc, count)?.reply()?;
    let per = reply.keysyms_per_keycode as usize;
    let mut map = HashMap::new();
    let mut shift = None;
    let mut ctrl = None;
    let mut alt = None;
    let mut super_k = None;
    if per == 0 {
        return Ok(VirtualKeymap {
            map,
            shift,
            ctrl,
            alt,
            super_k,
        });
    }
    for i in 0..count as usize {
        let kc = min_kc.wrapping_add(i as u8);
        let base = i * per;
        let sym0 = reply.keysyms.get(base).copied().unwrap_or(0);
        let sym1 = if per > 1 {
            reply.keysyms.get(base + 1).copied().unwrap_or(0)
        } else {
            0
        };
        if sym0 == 0xFFE1 && shift.is_none() {
            shift = Some(kc);
        }
        if sym0 == 0xFFE3 && ctrl.is_none() {
            ctrl = Some(kc);
        }
        if sym0 == 0xFFE9 && alt.is_none() {
            alt = Some(kc);
        }
        if sym0 == 0xFFEB && super_k.is_none() {
            super_k = Some(kc);
        }
        if sym0 != 0 {
            map.entry(sym0).or_insert((kc, false));
        }
        if sym1 != 0 && sym1 != sym0 {
            map.entry(sym1).or_insert((kc, true));
        }
    }
    Ok(VirtualKeymap {
        map,
        shift,
        ctrl,
        alt,
        super_k,
    })
}

fn char_to_keysym(ch: char) -> u32 {
    match ch {
        '\n' | '\r' => 0xFF0D,
        '\t' => 0xFF09,
        c if (0x20..=0x7E).contains(&(c as u32)) => c as u32,
        c => 0x0100_0000 | (c as u32),
    }
}

fn named_key_to_keysym(name: &str) -> Option<u32> {
    match name.to_ascii_lowercase().as_str() {
        "enter" | "return" => Some(0xFF0D),
        "escape" | "esc" => Some(0xFF1B),
        "tab" => Some(0xFF09),
        "backspace" => Some(0xFF08),
        "delete" | "del" => Some(0xFFFF),
        "space" | " " => Some(0x0020),
        "arrowleft" | "left" => Some(0xFF51),
        "arrowup" | "up" => Some(0xFF52),
        "arrowright" | "right" => Some(0xFF53),
        "arrowdown" | "down" => Some(0xFF54),
        "home" => Some(0xFF50),
        "end" => Some(0xFF57),
        "pageup" => Some(0xFF55),
        "pagedown" => Some(0xFF56),
        "f1" => Some(0xFFBE),
        "f2" => Some(0xFFBF),
        "f3" => Some(0xFFC0),
        "f4" => Some(0xFFC1),
        "f5" => Some(0xFFC2),
        "f6" => Some(0xFFC3),
        "f7" => Some(0xFFC4),
        "f8" => Some(0xFFC5),
        "f9" => Some(0xFFC6),
        "f10" => Some(0xFFC7),
        "f11" => Some(0xFFC8),
        "f12" => Some(0xFFC9),
        other => {
            let mut chars = other.chars();
            let c = chars.next()?;
            if chars.next().is_none() {
                Some(char_to_keysym(c))
            } else {
                None
            }
        }
    }
}

fn blit_bgrx(
    dst: &mut [u8],
    dst_size: (usize, usize),
    src: &[u8],
    dst_pos: (i32, i32),
    src_size: (usize, usize),
) {
    let (dst_w, dst_h) = dst_size;
    let (dx, dy) = dst_pos;
    let (src_w, src_h) = src_size;
    if src.len() < src_w.saturating_mul(src_h).saturating_mul(4) {
        return;
    }
    for sy in 0..src_h {
        let ty = dy + sy as i32;
        if ty < 0 || ty >= dst_h as i32 {
            continue;
        }
        for sx in 0..src_w {
            let tx = dx + sx as i32;
            if tx < 0 || tx >= dst_w as i32 {
                continue;
            }
            let si = (sy * src_w + sx) * 4;
            let di = (ty as usize * dst_w + tx as usize) * 4;
            // X11 ZPixmap 24/32-bit little-endian is BGRX
            dst[di] = src[si + 2];
            dst[di + 1] = src[si + 1];
            dst[di + 2] = src[si];
            dst[di + 3] = 0xFF;
        }
    }
}

fn set_pixel(buf: &mut [u8], size: (usize, usize), x: i32, y: i32, rgb: (u8, u8, u8)) {
    let (w, h) = size;
    if x < 0 || y < 0 || x >= w as i32 || y >= h as i32 {
        return;
    }
    let i = (y as usize * w + x as usize) * 4;
    buf[i] = rgb.0;
    buf[i + 1] = rgb.1;
    buf[i + 2] = rgb.2;
    buf[i + 3] = 0xFF;
}

fn draw_click_ring(buf: &mut [u8], size: (usize, usize), cx: i32, cy: i32) {
    for dy in -14..=14 {
        for dx in -14..=14 {
            let d2 = dx * dx + dy * dy;
            if (144..=196).contains(&d2) {
                set_pixel(buf, size, cx + dx, cy + dy, (0x38, 0xBD, 0xF8));
            }
        }
    }
}

fn draw_virtual_cursor(buf: &mut [u8], size: (usize, usize), cx: i32, cy: i32) {
    // Crisp 14px cyan (#38BDF8) pointer with #09090B dark border.
    for row in 0..14i32 {
        let span = if row < 10 { row + 1 } else { 14 - row };
        for col in 0..span {
            let border = col == 0 || col == span - 1 || row == 0 || row == 13;
            let rgb = if border {
                (0x09, 0x09, 0x0B)
            } else {
                (0x38, 0xBD, 0xF8)
            };
            set_pixel(buf, size, cx + col, cy + row, rgb);
        }
    }
}
