use base64::{engine::general_purpose::STANDARD, Engine};
#[cfg(mobile)]
use std::io::Write;
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;
#[cfg(mobile)]
use tauri_plugin_fs::{FsExt, OpenOptions};

// Only the system chooser can supply the destination, including content:// on Android.
#[tauri::command]
pub async fn save_download(app: AppHandle, name: String, content: String) -> Result<bool, String> {
    if name.is_empty()
        || name.contains(['/', '\\', '\0'])
        || name == "."
        || name == ".."
        || content.len() > 24 * 1024 * 1024
    {
        return Err("Invalid download".into());
    }
    let bytes = STANDARD.decode(content).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(dest) = app.dialog().file().set_file_name(name).blocking_save_file() else {
            return Ok(false);
        };
        #[cfg(desktop)]
        {
            let path = dest.into_path().map_err(|e| e.to_string())?;
            crate::atomic_file::replace(&path, &bytes).map_err(|e| e.to_string())?;
        }
        // The Android system file chooser returns a document URI. Only its
        // content provider can write it, and no sibling path is available.
        #[cfg(mobile)]
        {
            let mut opts = OpenOptions::new();
            opts.read(false).write(true).create(true).truncate(true);
            let mut out = app.fs().open(dest, opts).map_err(|e| e.to_string())?;
            out.write_all(&bytes)
                .and_then(|_| out.flush())
                .map_err(|e| e.to_string())?;
        }
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(desktop)]
fn allowed(url: &url::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    url.username().is_empty()
        && url.password().is_none()
        && !matches!(
            host,
            "tauri.localhost" | "asset.localhost" | "ipc.localhost"
        )
        && (url.scheme() == "https"
            || url.scheme() == "http" && matches!(host, "127.0.0.1" | "localhost"))
}

#[tauri::command]
pub async fn browse_window(app: AppHandle, url: String) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri::{webview::NewWindowResponse, WebviewUrl, WebviewWindowBuilder};
        let location = url.parse::<url::Url>().map_err(|e| e.to_string())?;
        if !allowed(&location) {
            return Err("Unsupported address".into());
        }
        let label = format!("reader-{}", rand::random::<u64>());
        WebviewWindowBuilder::new(&app, label, WebviewUrl::External(location.clone()))
            .title(format!(
                concat!("{} · ", env!("PRODUCT_NAME")),
                location.origin().ascii_serialization()
            ))
            .incognito(true)
            .inner_size(1100., 760.)
            .on_navigation(allowed)
            .on_new_window(|_, _| NewWindowResponse::Deny)
            .on_download(|_, _| false)
            .on_page_load(|window, payload| {
                let _ = window.set_title(&format!(
                    concat!("{} · ", env!("PRODUCT_NAME")),
                    payload.url().origin().ascii_serialization()
                ));
            })
            .build()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(mobile)]
    {
        let _ = (app, url);
        Err("Desktop only".into())
    }
}
#[cfg(all(test, desktop))]
mod tests {
    #[test]
    fn restrict_navigation() {
        for value in [
            "file:///tmp/f",
            "http://example.org",
            "https://tauri.localhost",
            "https://user@localhost",
        ] {
            assert!(!super::allowed(&value.parse().unwrap()));
        }
        for value in ["https://example.org", "http://127.0.0.1:5173"] {
            assert!(super::allowed(&value.parse().unwrap()));
        }
    }
}

/// A display receives no privileged IPC. Only the main window can open one.
#[tauri::command]
pub async fn present_document(app: AppHandle, key: String, title: String) -> Result<(), String> {
    #[cfg(desktop)]
    {
        use tauri::{WebviewUrl, WebviewWindowBuilder};
        if key.len() != 36 || !key.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-') {
            return Err("Invalid display key".into());
        }
        WebviewWindowBuilder::new(
            &app,
            format!("display-{key}"),
            WebviewUrl::App(format!("index.html?presentation={key}").into()),
        )
        .title(title)
        .inner_size(1200.0, 800.0)
        .on_navigation(|url| {
            matches!(
                url.host_str(),
                Some("tauri.localhost" | "localhost" | "127.0.0.1")
            )
        })
        .build()
        .map(|_| ())
        .map_err(|err| err.to_string())
    }
    #[cfg(mobile)]
    {
        let _ = (app, key, title);
        Err("Desktop only".into())
    }
}
