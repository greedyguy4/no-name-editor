# No name editor

A video editor with keyframes and motion graphics, colour grading, one-tap short-form tools and a Simple / Pro switch.
Built with Tauri 2 (Rust shell) and a TypeScript web UI. One code base for Windows, Linux and Android.

## Run it in a browser first (fastest check)

    npm install
    npm run dev

Open http://127.0.0.1:1420/ in Chrome or Edge. Everything works there except saving straight to disk, which
falls back to a download.

## Quality enhancer

Open the **Quality** tab in the library (or the **Quality enhancer** section of the clip panel), select a video or photo
on the timeline and press **Auto Enhance**. It samples the clip, measures noise, softness, compression blocking, size,
exposure and colour, then sets everything for that footage. If the clip has no colour grade yet it also nudges exposure,
contrast, saturation and white balance. Every value stays adjustable afterwards, and "Show original" flips the effect off and on for comparing.

Presets: Texture boost, Clean up, Phone video, Upscale 2x, Restore old footage, Low light, Cinematic polish, Sharpen only.

Strength: **Strength** is a master slider (0 to 150%) that scales every cleaning and detail control at once, and each control goes up to 150%,
so footage that needs more than a preset gives can be pushed well past it. In **Pro** mode a second section, **Enhancer fine-tuning**, opens up the engines:

- Noise engine: noise level (0 = measured on every frame), colour blend, keep detail (how much fine texture the filter protects), search range (0 = automatic).
- Temporal engine: motion range (up to 3 px between frames) and ghost guard.
- Upscaler: edge focus. Detail engine: sharpen size, halo guard, deblur size, clarity size.
- Tone engine: black point, white point, midtones and skin guard (a final levels pass). Grain engine: grain size.

"Reset fine-tuning" puts those back to their defaults without touching the main sliders.

What it does, on the GPU, before the picture is scaled to the canvas. The rule throughout: only remove what can be shown
to be noise, and emphasise the rest.

- **Texture**: splits brightness into fine, medium and coarse detail and amplifies each. Faint texture (skin, fabric, hair,
  stone, foliage) gets the most, strong edges less so they don't grow halos, and differences within the noise level nothing.
- **Noise**: the noise level is measured from the picture itself (noise halves when pixels are averaged in 2x2 blocks,
  texture does not). Patch-based (non-local means) denoise then removes that much and no more, and hands back whatever varies
  more than noise can. Footage with no measurable noise is left alone.
- **Temporal noise**: areas that haven't moved are averaged over time, which cleans without softening texture; moving areas
  are tracked to a fraction of a pixel first (playback and export).
- **Blocking** and **Banding**: smooth the 8x8 block steps of compressed video and the bands in flat gradients, only where
  the picture is flat, never across texture.
- **Upscale**: up to 4x. From about 1.3x a small neural network, trained for this app on real photographs, doubles the
  picture (twice for large factors) and an edge-aware filter brings it to the exact size. **AI upscaling** sets how strongly
  the network acts; 0 uses the filter alone, which is also what happens on a GPU without float textures. It never
  goes past the size the clip is shown at, so the preview stays fast and export uses the full output size.
- **Sharpen**, **Deblur** and **Clarity**: contrast-adaptive sharpening with a halo limit, a stronger deblur for soft footage,
  and local contrast. The sharpeners skip differences that are only noise.
- **Lift shadows**, **Highlights** and **Vibrance**: light recovery against a smooth base layer, and saturation that protects
  skin tones.
- **Film grain**: optional fine grain for a film look.

Apart from the upscaling network it is classical image processing. Neither part makes up new content: very small or badly
damaged footage improves a lot without becoming native 4K. How the network was trained, and how to retrain it, is in
[tools/sr](tools/sr/README.md). The shaders are tested on Windows, Linux and Android by [tools/gputest](tools/gputest/README.md). The
noise measure is deliberately careful: grain as fine as the noise itself (sand, gravel) can read as either, and it errs towards
keeping it. If some noise is left over, raise **Noise level** in the Pro fine-tuning. Everything runs locally and needs WebGL 2,
the same as the rest of the editor.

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

## Install on Linux

The Linux packages are built on Ubuntu 22.04, so they run on that release and anything newer. The editor needs WebKitGTK 2.44 or
newer (`libwebkit2gtk-4.1`) for WebGL 2 and WebCodecs. These releases ship it through their normal updates:

| Distribution | Releases |
| --- | --- |
| Ubuntu and its flavours | 22.04, 24.04 and newer |
| Linux Mint | 21.x, 22.x and newer (LMDE 6 and newer too) |
| Debian | 12 (bookworm), 13 (trixie) and newer |
| Other Ubuntu or Debian based (Pop!_OS, elementary OS, Zorin, MX Linux, Kali) | releases based on the ones above |

Install the `.deb`, letting apt fetch the dependencies (WebKitGTK and the GStreamer plugins the video codecs need):

    sudo apt update
    sudo apt install ./No-name-editor_0.1.0_amd64.deb

If apt reports that `libwebkit2gtk-4.1-0` is too old, run `sudo apt full-upgrade` first (Ubuntu 22.04 and Debian 12 get the newer WebKitGTK as a security update).

The `.AppImage` needs no install: `chmod +x` it and run it (on Ubuntu 22.04 and newer install `libfuse2`, or `libfuse2t64` on 24.04, or run it with
`--appimage-extract-and-run`). It bundles the GStreamer media framework. The `.rpm` is for Fedora and openSUSE.

If a video will not import or export as H.264, the GStreamer plugins are missing: install `gstreamer1.0-plugins-good`,
`gstreamer1.0-plugins-bad` and `gstreamer1.0-libav`, restart, and check File > About and diagnostics, which lists what the system can
decode and encode and the last reason the rendered preview fell back to live playback, if it ever did. With the proprietary NVIDIA driver
the app starts WebKitGTK in its compatibility renderer automatically; set `WEBKIT_DISABLE_DMABUF_RENDERER=0` to override.

## Build the Linux app

Build on Ubuntu 22.04 (or a container of it) so the result runs on the widest range of systems: a program only runs on systems whose C
library is the same age as the build machine's or newer. Install these once:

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
- `deb/*.deb` for Debian, Ubuntu and Mint (depends on the GStreamer plugins, so apt installs them)
- `rpm/*.rpm` for Fedora and openSUSE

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
