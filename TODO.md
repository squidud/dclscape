# DCLScape backlog

The one shared to-do list for every agent on this repo. Read it before you start, update it before you stop.

**Rules**
- Open work only, one or two lines per item, specific enough for a fresh agent. When an item is done and checked in the running app, delete it (no ticks, no done section, no measurement logs: put those in the commit message). Built but unchecked: keep it, marked "(built, not verified)".
- Several agents edit at once. Git repo github.com/squidud/dclscape (master; native engine work also on `native-engine`). Commit finished work, don't rewrite history, check `git status` before editing files another agent may touch. History of this file (old measurements, prototype results): `git log -p TODO.md`.
- Test at `http://localhost:5178/?sandbox` (own storage). Never change the user's live project; never put API keys or tokens in files, chat or commands.
- Desktop localStorage is mirrored to `%LOCALAPPDATA%\com.dclscape.app\state.json` (src/lib/durableStorage.ts): keep it.
- Ship: bump the version in package.json, src-tauri/tauri.conf.json, src-tauri/Cargo.toml; run `cargo metadata --format-version 1 >/dev/null` in src-tauri and commit Cargo.lock (Release builds with `--locked`). Rewrite RELEASE_NOTES.md, then `gh workflow run release.yml --ref master` (signs with the `TAURI_SIGNING_PRIVATE_KEY` secret; key at ~/.tauri/dclscape-updater.key on the user's Mac, never lose it). Local install: `npx tauri build --bundles nsis`, run the setup with `/S`; close the app gracefully first.
- Type-check with `npx tsc -b` (or `-p tsconfig.app.json`; plain `-p .` checks nothing). After changing atmospherePatch.ts, delete node_modules/.vite and restart the dev server.
- Icons: `npx tauri icon src-tauri/app-icon.svg`, copy the SVG to `public/favicon.svg`.

## In progress

- [ ] (2026-12-12, uncommitted, built and checked in sandbox + engine) Building lights and glass: window luminance up ~3× (homes 25, offices 70 cd/m², app and engine), City lights slider max 4; window colours from night reference photos (Wikimedia Commons: amber/curtained/neutral/cool/TV for homes, one lighting type per office building, tinted glass, ~5× brightness spread); windows found in the facade photos (src/render/facadeGlass.ts, engine facade_windows) light the windows where the texture resolves them; new keyframable "Building reflectivity" (glassReflect; WaterEffect glassFacade, engine water.wgsl glass_facade via view_z b/a, now Rgba32Float). Not checked: the user's elegy night shot (their ND1.2 = −4 stops is the main cause of the dim look); Mirror (2) shows blotches on dark towers from noisy photogrammetry normals.
- [ ] (2026-12-12, uncommitted) Label/outline persona pass (news, real estate, documentary, VFX): added per-label Fade (0–2 s, 0 cuts), collapsible items, "Apply style to all" (style, fade, outline look), and 2D track data export (name.track.json / .csv per frame: anchor + box corners in pixels with lens distortion). Still open from the personas: per-label text size/colour, label in/out animation types, duplicate label, numeric timing entry.

## Native engine (native/engine, Rust + wgpu; export renderer since 0.7.0)

- [ ] Not tested: the Export button in the installed desktop app (engine_start, tauri:// origin); a long multi-frame export with traffic.
- [ ] Traffic records are written once per frame; the engine falls back to sub-frame 0 (needs one record per sub-frame). Aircraft lights at night not checked.
- [ ] Gaps vs the browser export: DOF, glare, water and rain run on the averaged frame with the last sub-frame's depth (not per sub-frame); one vfov per shot (no focus breathing); sun visibility through clouds fixed at 1; auto exposure recorded from the preview (no metering in the engine); no codec sim, tape media or interlace; city maps captured once at export start.
- [ ] Cloud approximations to check: turbulence texture LOD (engine uses the ray origin's), BSM temporal resolve replaced by an 8-slice average, AP PCF radius estimate.
- [ ] (user) RAM limit setting: Auto / fixed GB (Job.ram_budget_mb caps decoded tiles; the tile index is not covered). Same Auto for the GPU budget. Must run on 16 GB PCs and 24 GB Macs: engine process RAM ran ~14 GB above its own counters (mimalloc slack; `Store::collect_if_due` added, not measured in a render).
- [ ] (user) Native render progress: one plain line plus bar, e.g. "Downloading tiles 62% · 9 min left" → "Preparing frame 1 (takes ~X× longer)" → "Rendering frame 37 / 240 · ~1 h 52 min left"; detail on hover. Check what the export dialog shows now before building.
- [ ] (user, 2026-12-12) Live render view, like Blender's render window: while the engine renders, show what it is doing in real time (tiles/geometry appearing, the G-buffer, lighting, each post pass, sub-frames accumulating, pieces filling in like render buckets). Must add no meaningful render time. Plan: after each stage the engine downsamples the current target on the GPU to ~640 px and keeps the latest copy (async readback, at most ~4/s, skipped while nobody is watching); new endpoint GET /preview?pass=… serves it as JPEG with the stage name; the app's render dialog shows it with a pass picker (Final / Albedo / Normals / Lighting / Clouds / Post) under the progress line. Measure the cost on a 4K Ultra frame (target <1%).
- [ ] Speed: Shinjuku 4K Ultra later frames ~64 s (target ~10 s for a 240-frame clip in 4 h): decode reuse, mip building (~14 s), upload (~13 s). 240-frame stability run not done.
- [ ] GPU device-lost (nvlddmkm event 153) seen once mid-run, cause unknown; the watchdog now ends the job. Earlier system crashes were Windows' dxgmms2 (GPU over budget) and tcpip via Intel SUR telemetry (esrv_svc). Stay under the GPU budget.
- [ ] wgpu 25 never frees render bundles (no Drop for CoreRenderBundle): bundles were removed; revisit on a wgpu upgrade.
- [ ] Long term (decided 2026-12-09): one native renderer for preview and export, embedded under the Tauri webview.
- Test tools: `dcl-engine --post-test`, `--glare-test`, `--vram-test`, `--alloc-test`; sandbox helpers `__cityOf()`, `__captureCity(name)`. Compare at the same errorTarget (sandbox tiles are at 20).

## App bugs found while porting

- [ ] Stars are drawn in daylight (Stars points are scene geometry at cameraFar, lit by the aerial perspective). The engine adds them physically.
- [ ] Lightning channels clip at half-float 65504 before cdUnits; fixing makes cores far brighter (a look change: ask the user first).
- [ ] Night sky bands in the app (half-float before pre-exposure).

## Features to finish or verify

- [ ] (user, 2026-12-12) Refresh README.md and its screenshots (current UI, 0.7 features: native engine export, outline look, wireframes, building lights/glass). Each screenshot shows a different scene (city, time of day, weather, location) to show the app's range.
- [ ] (user, 2026-12-12) Automated in-editor screen recordings for the trailer/demo video, at very high resolution (e.g. 4K–8K, so the user can punch in/zoom in post). Script them (sandbox project, never the user's live state): a scripted cursor + UI walkthroughs (fly the camera, scrub the timeline, keyframe, drag sliders like time of day / city lights / reflectivity, add a label and outline a building, open the export dialog, engine render progress). Capture the webview at a high device-pixel ratio (render the UI at 2–4× scale) losslessly or near-lossless; smooth, steady frame pacing. Each recording uses a different scene (e.g. a dense downtown at night, a coastline at sunset, a snowy or rainy town, clouds or fog over hills, water and bridges, a different continent) to show the app's range. Deliver the clips plus a shot list.
- [ ] (user) Onboarding: five-card walkthrough + six-step First Shot tutorial built (Onboarding.tsx, Tutorial.tsx). Not checked: small windows, whether the user likes the look.
- [ ] (user) Bridge masks in the window-light layer (StreetLightMap.bridgeMap). Check a lit bridge close up at night (built, not verified).
- [ ] (user, 0.6.6) Export error "tile cache cannot hold the smallest render region" (browser renderer). Fix: shadow camera tile resolution scales with errorTarget (SunShadows.track). Not verified with a full export on the user's machine.
- [ ] Project management (menu bar, .dclscape/.dclpack, file associations, single instance, timestamped auto-save): desktop parts not verified (save/open dialogs, overwrite, unsaved-changes close prompt, double-click open).
- [ ] Not judged by the user: Shift fly boost (15× / 100 m/s / 2× height per s), flight-path heading drag moving the playhead, lens dirt visibility pass, the 21 rewritten motion presets, UI theme (graphite / IBM Plex), outline look in an export.
- [ ] Outlines/labels not checked: MP4 burn-in, long moving shot, scope/vertical formats, strong lens distortion.
- [ ] Snowfall: not checked in motion (flutter, streaks), 4K export, straight up/down, sunlit flakes (no sun term).
- [ ] Rain volume shafts: judge on a low-angle real shot. Snow and rain on real tiles after the visibility-floor change.
- [ ] Waves: ocean swell not checked visually. Live water false positives (blue roofs, rivers between towers) and city-light reflections at night not checked on real tiles.
- [ ] Export: browser piece rendering — warm per-frame time on a moving shot not measured; the old mid-render crash never reproduced. Compare "Clouds: As preview" vs Ultra on a real cloudy shot.
- [ ] Context menus and Settings: not checked in the desktop app (UI scale via webview zoom, autosave, Check now). Imperial units only cover HUD/markers; sliders still show metres.
- [ ] Flight path editor: at 1600 px the timeline toolbar overflows; check at the user's window size. No per-key bezier handles (curves editor has none either): add to both if the user wants.
- [ ] Placed birds/aircraft: test a placed item that should be clearly visible in the user's real project; Move and the wheel at the user's window size.
- [ ] Main-line trains now run through junctions (ground.ts `linkRails`/`buildRoute`): they start on chains nothing feeds and carry on at each chain end (straightest), taking a branch at a switch 30% of the time. A direction pass flips untagged chains that would meet head-on. Freight runs mid-gap behind passenger trains on `traffic_mode=mixed` lines, at one common speed. Chicago sandbox: short throat chains carrying trains went from 0/53 to 34/53, with no main-line overlaps in 2 h × 3 areas; 0.14 ms/frame. A Metra push-pull runs cleanly through the throat south of Union Station. Built, not verified in the user's project.
  - Still idle: chains that only connect through `service=crossover` ways, which are filtered out, so they end about 4 m from the next track. Including crossovers as links would fill them.
  - Metro/light rail stay one schedule per chain. Their branches funnel onto one trunk (the Loop), and merged trains overlapped constantly. Through-running there needs a headway check at merges.
  - Check a European city's tagging (S-Bahn/RER traffic_mode, electrified).
- [ ] Aircraft models: not yet seen in a real shot.
- [ ] ENG HD 1080i body and tape camcorder look: judge on real footage. Historical looks (grain, B&W, dropouts, chroma bleed) in exports; exported 29.97 interlaced SD clip.
- [ ] Night/dusk on the user's shots (built, not verified): window sizes, window jumps (Miami dusk 14–16 s), DofPass seam fix, haze-ring patch, city lights in small towns, night metering, headlight veil in an export, anamorphic streak smear over water in 4K, stars in a dark-sky export.
- [ ] Sun shadows: fps cost on the user's RTX 3070. Full-res clouds (no temporal upscale): fps with heavy cloud. Tile cache 2–3 GB: memory on lower-end GPUs.
- [ ] Lens: dirt defocus vs real backlit dust; flare off-frame sun energy constant (57k) in a full-res export; focus peaking in delivery pixels; tilt-shift not exposed in the lens editor.
- [ ] Controls (built, not verified): A/D strafe, wheel zoom/fly speed, tilt/roll sensitivity, auto-key while playing, playhead offset after resize/scroll, Platform & Motion section placement. Location search: watch for address formats that still fail.
- [ ] Traffic speed (groundSpeed/airSpeed): check a timelapse export.
- [ ] Splats: install scan tools on Windows not run; first real scan from the user's photos (COLMAP use_gpu 0); phone/HEIC acceptance test with live tiles; seam review in an export.
- [ ] Updater: Windows NSIS update path not confirmed.
- [ ] WebView2 renderer crash (0.4.8, msedge.dll access violation): auto-reload added; cause unknown.
- [ ] Ask the user which other cameras or lenses they want.

## Ground traffic and trains

- [ ] Check the rebuilt vehicles and trains close up on real tiles, day and night.
- [ ] Vehicles floating: fix missing road-height samples in the Chicago Loop shot (Miami.json, 00:00:04:21): 38 in-frame cars >3 m above the tiles, only 35/244 points sampled on one trunk road. Inspect the sampling cursor reset and the forward-fill in filterHeights. Shadow decals should line up on the tiles.
- [ ] Performance with about 11k cars at maximum density.
- [ ] (user, 2026-12-12) More realistic traffic at intersections: cars must not drive through each other where roads cross. Signals at major junctions (green/yellow/red per approach, phases offset along a street), stop/yield at minor ones, queueing behind the car ahead with smooth braking/acceleration. Condition: no major performance or time cost (~11k cars). Deterministic from timeline time and trafficSeed so preview, export and the engine's traffic records match.

## Notes

- OSM: server order and rest times in src/sim/ground.ts (`overpass()`, localStorage `dclscape-osm-rest`); heavy testing got this IP banned once, so cache and go easy.
- The Google/ion auth plugin leaves the preview at errorTarget 20, not World.tsx's 8.
- Google tile URLs change every session: a disk cache keyed by URL gets 0 hits across runs.

## Decided against (don't re-propose)

- Lowering Ultra map detail (errorTarget 1.5) for speed: the user rejected it, "any loss in quality is noticeable".
- Hiding cars while their road height settles: keep the indicator only.
- FPV inertia/momentum.
- Sharing one cloud render across motion-blur sub-frames (declined for now).
- Splats generated from Google 3D Tiles (terms forbid it); splats from USGS lidar (top-down only).
