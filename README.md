# DCLScape

DCLScape is a Tauri desktop app for planning and rendering aerial camera shots. The viewport uses WebGL 2. Choose a map provider in **Source** to load city geometry.

## Desktop development

Install the platform build tools for Tauri, Node.js 24 or newer, and Rust 1.92 or newer. Run `npm ci` in the project folder.

- `npm start` opens the local desktop app in development mode and starts its frontend on port 5178.
- `npm run build` compiles the frontend, embeds it in the desktop executable, and creates the installer for the current platform. Windows builds produce an NSIS installer.
- `npm run dev` and `npm run build:web` run or build the browser frontend on its own.

## Releases and updates

Releases are built by the **Release** GitHub Actions workflow (run it by hand from the Actions tab). It builds a universal macOS DMG and a Windows NSIS installer for the version in `package.json`, signs the update bundles, and publishes them with a `latest.json` manifest as release `v<version>`. Bump the version in `package.json`, `src-tauri/tauri.conf.json` and `src-tauri/Cargo.toml` first. An optional `RELEASE_NOTES.md` in the repository root becomes the release notes and the text shown in the in-app update notice.

Installed copies check that manifest at startup and offer **Update**, **Skip this version** or **Not now**. The workflow signs update bundles with the `TAURI_SIGNING_PRIVATE_KEY` repository secret, which must match the public key in `src-tauri/tauri.conf.json`; without it, updates can't be verified and the build fails. [Tauri updater](https://v2.tauri.app/plugin/updater/)

The macOS app is ad-hoc signed, so the first launch needs right-click > Open. A notarized build needs a Developer ID and Apple notarization credentials. [Tauri macOS code signing](https://v2.tauri.app/distribute/sign/macos/)

## Projects, shots, and captures

Open **Project & Shots** to assemble a multi-shot project. Existing DCLScape shot files open as one-shot projects. Use **Save shot settings** in the render dialog to configure a shot for **Batch Render**. The queue uses numbered filenames in the selected output folder.

Under **Source → Create Splat**, look up an address or enter latitude and longitude, confirm the map location, and choose overlapping photos or a video. For local reconstruction, make the COLMAP 4.2 executable and either OpenSplat or Brush available on the app’s PATH. Video and HEIC also use FFmpeg. Start with at least five overlapping views and include the sides of the building you want to see. [COLMAP commands](https://colmap.github.io/cli.html) · [OpenSplat installation](https://github.com/WebODM/OpenSplat) · [Brush releases](https://github.com/ArthurBrussee/brush/releases)

Created scans appear in the project’s capture library. **Align to map** refines an approximate placement where enough distinct surfaces match. Use position, heading, scale, or opacity to help line up a scan before retrying. **Match map colors** estimates RGB gains where the map supplies readable texture pixels. Feather the seam with **Feather edges** and orbit the view to check it before rendering.

Use **Save portable project** to write one `.dclscape` file containing the project and managed PLY scans. Open it from **Project & Shots** on another machine. Ordinary JSON remains available for lightweight project saves. **Save PLY** and **Relink** also work for individual scans.

