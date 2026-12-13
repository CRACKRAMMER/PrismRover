#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Work around WebKitGTK 2.42+ DMABUF/Wayland compositor black-screen regressions on Linux
    // (especially inside AppImages on AMD Mesa / NVIDIA Wayland sessions) unless overridden.
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            // SAFETY: executed on the main thread before spawning any threads or initializing GTK.
            unsafe {
                std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
            }
        }
    }

    prism_rover_native_lib::run()
}
