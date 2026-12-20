/// WebKitGTK's DMA-BUF renderer draws a blank window on some NVIDIA driver setups. When the proprietary
/// NVIDIA driver is loaded and nothing has been chosen explicitly, fall back to the compatible renderer.
/// Every other system keeps the faster default. Set WEBKIT_DISABLE_DMABUF_RENDERER yourself to override.
#[cfg(target_os = "linux")]
fn prepare_webview() {
    use std::{env, path::Path};
    if env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() && Path::new("/proc/driver/nvidia").exists() {
        env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
}

#[cfg(not(target_os = "linux"))]
fn prepare_webview() {}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    prepare_webview();
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .run(tauri::generate_context!())
        .expect("error while running No name editor");
}
