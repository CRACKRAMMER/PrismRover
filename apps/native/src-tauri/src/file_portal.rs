// WebKit's default HTML file chooser uses GTK even on Plasma. Route the main
// workbench's file inputs through the same desktop portal as Open Folder.
use tauri_plugin_dialog::DialogExt;
use webkit2gtk::{glib, FileChooserRequestExt, WebViewExt};

pub fn install(window: tauri::WebviewWindow) -> tauri::Result<()> {
    let owner = window.clone();
    window.with_webview(move |webview| {
        webview.inner().connect_run_file_chooser(move |_, request| {
            let multiple = request.selects_multiple();
            let filters = request.mime_types();
            let mut dialog = owner.dialog().file().set_parent(&owner);
            if filters.iter().any(|t| t == "application/json") {
                dialog = dialog.add_filter("JSON", &["json"]);
            } else if filters.iter().any(|t| t == "image/*") {
                dialog = dialog.add_filter(
                    "Images",
                    &["png", "jpg", "jpeg", "webp", "gif", "bmp", "avif"],
                );
            }
            let request = request.clone();
            glib::spawn_future_local(async move {
                let picked = tauri::async_runtime::spawn_blocking(move || {
                    if multiple {
                        dialog.blocking_pick_files()
                    } else {
                        dialog.blocking_pick_file().map(|file| vec![file])
                    }
                })
                .await;
                let paths: Option<Vec<_>> = picked.ok().flatten().and_then(|files| {
                    files
                        .into_iter()
                        .map(|file| file.into_path().ok()?.into_os_string().into_string().ok())
                        .collect()
                });
                match paths {
                    Some(paths) if !paths.is_empty() => {
                        request.select_files(&paths.iter().map(String::as_str).collect::<Vec<_>>())
                    }
                    _ => request.cancel(),
                }
            });
            true
        });
    })
}
