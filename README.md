# No name editor

A video editor with keyframes and motion graphics, colour grading, one-tap short-form tools and a Simple / Pro switch.
Built with Tauri 2 (Rust shell) and a TypeScript web UI. One code base for Windows, Linux and Android.

## Run it in a browser first (fastest check)

    npm install
    npm run dev

Open http://127.0.0.1:1420/ in Chrome or Edge. Everything works there except saving straight to disk, which
falls back to a download.

## Quality enhancer

Select a video or photo clip, open Effects and add **Enhance** (under Quality). It runs on the GPU, before the
picture is scaled to the canvas:

- **Denoise**: edge-preserving noise removal in luma and colour, sized to the noise.
- **Temporal**: blends in earlier frames only where nothing moves, so grain drops without ghosting (playback and export).
- **Artifacts**: softens blocking and ringing left by heavy compression.
- **Upscale**: edge-directed scaling up to 4x. It never goes beyond the size the clip is shown at, so preview stays fast and export uses the full output size.
- **Sharpen** and **Deband**: contrast-adaptive sharpening with a halo limit, and smoothing of banding in gradients.

Presets (Clean up, Upscale 2x, Restore old footage, Sharpen only) set every slider at once.
Everything runs locally and needs WebGL 2, the same as the rest of the editor.

## Build the Windows app

You need these once:

1. Node.js 20 or newer: https://nodejs.org
2. Rust: https://rustup.rs (pick the default MSVC toolchain)
3. Visual Studio 2022 Build Tools with the "Desktop development with C++" workload
   (https://visualstudio.microsoft.com/visual-cpp-build-tools/)
4. WebView2 runtime. Windows 10 and 11 already have it.

Then, in this folder:

    npm install
    npm run tauri dev       # opens the app in a window for testing
    npm run tauri build     # makes the installers

The build takes a few minutes the first time. Results:

- `src-tauri/target/release/bundle/nsis/No name editor_0.1.0_x64-setup.exe` (installer)
- `src-tauri/target/release/bundle/msi/No name editor_0.1.0_x64_en-US.msi` (installer)
- `src-tauri/target/release/no-name-editor.exe` (the bare app, no installer)

## Build the Linux app

Tested with Debian and Ubuntu packages. Install these once (Ubuntu 22.04 or newer, or a distribution that ships
WebKitGTK 2.44+ as `webkit2gtk-4.1`; older versions lack WebCodecs, which the editor needs):

    sudo apt install libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev \
      patchelf xdg-utils file build-essential curl \
      libgstreamer1.0-dev libgstreamer-plugins-base1.0-dev gstreamer1.0-plugins-base \
      gstreamer1.0-plugins-good gstreamer1.0-plugins-bad gstreamer1.0-libav

You also need Node.js 20 or newer and Rust (https://rustup.rs). Then:

    npm install
    npm run tauri dev       # opens the app in a window for testing
    npm run tauri build     # makes the packages

Results are under `src-tauri/target/release/bundle/`:

- `appimage/*.AppImage` runs on most distributions and bundles the GStreamer media framework
- `deb/*.deb` for Debian and Ubuntu (depends on the GStreamer plugins, so apt installs them)
- `rpm/*.rpm` for Fedora and openSUSE

If a video will not import or export as H.264 on Linux, the GStreamer plugins are missing. Install
`gstreamer1.0-plugins-good`, `gstreamer1.0-plugins-bad` and `gstreamer1.0-libav` (or your distribution's equivalents)
and restart. File > About and diagnostics shows what the system can decode and encode. With the proprietary NVIDIA
driver the app starts WebKitGTK in its compatibility renderer automatically; set `WEBKIT_DISABLE_DMABUF_RENDERER=0`
to override.

### Build the APK without installing anything (easiest)

1. Make a free account at github.com and create a new empty repository (private is fine).
2. Upload the contents of this folder to it, including the hidden `.github` folder
   (on the repo page: Add file > Upload files, then drag everything in. Easier: install GitHub Desktop and publish the folder).
3. Open the repository's Actions tab, pick "Build installers" on the left and press Run workflow.
4. After 15 to 25 minutes open the finished run and download `no-name-editor-android-apk` (and
   `no-name-editor-linux` and `no-name-editor-windows`) from Artifacts. When running by hand you can untick Windows. Unzip, send the .apk to your phone and open it
   (allow "install unknown apps" when asked).

### Build without installing anything

Put this folder in a GitHub repository, open the Actions tab, choose "Build installers" and press Run workflow.
When it finishes, download the Windows installer (and the Android APK) from the run's Artifacts.

## Build the Android APK

You need these once (on Windows, macOS or Linux):

1. Android Studio: https://developer.android.com/studio
   In Settings > Languages & Frameworks > Android SDK > SDK Tools, tick "NDK (Side by side)" and
   "Android SDK Command-line Tools", then Apply.
2. JDK 17 (the one bundled with Android Studio is fine).
3. Environment variables:
   - `JAVA_HOME` = your JDK 17 folder
   - `ANDROID_HOME` = the Android SDK folder (Windows: `%LOCALAPPDATA%\Android\Sdk`)
   - `NDK_HOME` = `%ANDROID_HOME%\ndk\<the version folder inside it>`
4. Rust Android targets:

        rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android

5. Windows only: turn on Developer Mode (Settings > System > For developers) so the build can create symlinks.

Then:

    npm install
    # the Android project is already generated in src-tauri/gen/android, so no init step is needed
    npm run tauri android dev           # run on a connected phone (USB debugging on) or an emulator
    npm run tauri android build -- --apk --debug --target aarch64

That last command gives a debug-signed APK you can install straight away:

    src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk

Copy it to the phone and open it, or run `adb install <that file>`. `--target aarch64` covers almost every phone
made in the last several years; leave it out to build all four architectures.

### A release APK you can share

    npm run tauri android build -- --apk

This produces an unsigned APK that phones refuse to install. Sign it once with your own key:

    keytool -genkeypair -v -keystore my-release.jks -keyalg RSA -keysize 2048 -validity 10000 -alias nne
    zipalign -p -f 4 app-universal-release-unsigned.apk aligned.apk
    apksigner sign --ks my-release.jks --out No-name-editor.apk aligned.apk

`zipalign` and `apksigner` live in `%ANDROID_HOME%\build-tools\<version>\`. Keep `my-release.jks` safe: updates
must be signed with the same key. For the Play Store use `--aab` instead of `--apk`.

## How the preview stays smooth

Compositing an edit live (decode, effects, draw, all inside one frame) is more than many phones and laptops can do,
so the preview works the way After Effects and Premiere do. It always renders ahead and plays the result:

- The timeline is cut into 4 second parts. A **background worker** renders them with the same renderer as Export, at a
  small size, into the app's private storage, so the editor never freezes while it renders.
- Pressing play only ever plays finished video, which every device does smoothly. If you press play before the
  part under the playhead is ready, it shows the live picture and a "Rendering N%" chip, and starts by itself.
- **Every edit re-renders automatically.** Only the parts an edit touches are rendered again, the part under the
  playhead first, then the rest outward. A bar under the timeline ruler shows which parts are ready.
- Very long projects render a window around the playhead (a few minutes ahead) instead of everything.
- Big or high frame rate clips also get a small **preview copy** (540p, 30 fps) made in the background.
  Export always reads your original files, and pauses the background rendering while it runs.
- File > About and diagnostics shows the build number, graphics card, a speed test and the playback mode
  (Rendered / Live). If background workers don't work on a device, rendering happens in the editor instead.

## Use your own icon

`app-icon.png` is a plain placeholder. Replace it with your logo (a square PNG, 1024 x 1024) and run:

    npm run tauri icon app-icon.png

## Project layout

    src/core      project data model, undo, store, catalog of looks / effects / overlays / templates
    src/render    WebGL2 compositor (grading, blend modes, effects, generated overlays)
    src/media     import, thumbnails, waveforms, beat detection, synthesised sounds
    src/engine    playback, rendered-preview cache and player, performance governor, audio mixing, export
    src/ui        panels: library, preview, inspector, timeline, dialogs, files
    src-tauri     Tauri shell (Rust), permissions in capabilities/default.json
    dev           browser test harness (not part of the app build)

## Known limits

- Imported media is referenced, not copied. After reopening a project (or after the browser autosave restores one)
  use Relink media to point it at the files again.
- No reverse playback, masks, track mattes or curves yet. No HDR handling.
- Captions come from a script or SRT file you provide; there is no speech recognition.
- Video decoding and encoding use the system WebView's WebCodecs. Windows 10/11 and Android 10 or newer with an
  up-to-date Android System WebView are the targets. Export speed on phones depends on the hardware encoder.
- Not yet tested on a real Windows install or an Android phone: the Rust shell compiles and the web app was tested
  in headless Chromium, but the installers, the Android build and saving an exported video on Android still need a
  first run on real devices.
