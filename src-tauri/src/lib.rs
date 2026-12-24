/// Driver problems on Linux show up as noise or a blank window in WebKitGTK, so the app starts it in the safer modes.
/// Anything already set in the environment is left alone, so each of these can be overridden from a terminal.
///
/// - Finished frames go from the web view to the screen through shared memory, not shared graphics buffers (DMA-BUF).
///   Drawing still uses the graphics card.
/// - Video is decoded and encoded in software: broken VA-API / NVDEC drivers return garbage frames without any error.
/// - With the proprietary NVIDIA driver the DMA-BUF renderer draws a blank window on some setups, so it is turned off.
#[cfg(target_os = "linux")]
fn prepare_webview() {
    use std::{env, path::Path};
    fn default_to(name: &str, value: &str) {
        if env::var_os(name).is_none() {
            env::set_var(name, value);
        }
    }
    default_to("WEBKIT_DMABUF_RENDERER_FORCE_SHM", "1");
    if Path::new("/proc/driver/nvidia").exists() {
        default_to("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }

    // GStreamer (which the web view decodes with) picks the highest ranked element: put the hardware ones last.
    const HARDWARE: &[&str] = &[
        "vah264dec", "vah265dec", "vavp8dec", "vavp9dec", "vaav1dec", "vampeg2dec", "vajpegdec",
        "vah264enc", "vah264lpenc", "vah265enc", "vah265lpenc", "vaav1enc", "vaav1lpenc",
        "nvh264dec", "nvh265dec", "nvvp8dec", "nvvp9dec", "nvav1dec", "nvmpeg2videodec", "nvmpeg4videodec", "nvjpegdec",
        "nvh264sldec", "nvh265sldec", "nvvp8sldec", "nvvp9sldec", "nvav1sldec", "nvh264enc", "nvh265enc",
        "v4l2slh264dec", "v4l2slh265dec", "v4l2slvp8dec", "v4l2slvp9dec", "v4l2slav1dec",
    ];
    // ("MARGINAL" rather than "NONE": still usable for a format that has no software decoder installed)
    let mut ranks: Vec<String> = HARDWARE.iter().map(|e| format!("{e}:MARGINAL")).collect();
    // what the person set themselves comes last, so it wins
    if let Ok(own) = env::var("GST_PLUGIN_FEATURE_RANK") {
        ranks.push(own);
    }
    env::set_var("GST_PLUGIN_FEATURE_RANK", ranks.join(","));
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
