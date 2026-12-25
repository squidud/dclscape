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

## Window model (public/glass, src/glass; ships with the next release)

- Runs with WebGPU, or WebGL 2 in a worker where there is none (`?glassgl` forces it on the dev server); both agree to 2/255. The user decided to ship it (2026-12-23), knowing Google's tile policy is a grey area for it. Never train, mark or score on Google tiles; never ship or commit final.pt or tools/glasslab. Credits: README and public/glass/README.txt (the DINOv3 licence must stay beside the model). History and scores: tools/glassmark/NOTES.md.
- [ ] Not tested: Mac. A 30 s 4K night shot was rendered once (2026-12-24, before the fix below). An export first searches the shot for windows (about 20 s for the first frame of a dense city view, 1-3 s per later frame). Known limits: some netting and dark bare walls still read as glass; the balconies of melbourne-13x12-916582094 are marked as whole columns (agreed rule: doors only).
- [ ] Window lights (2026-12-24): an export now uses every wall found anywhere in the shot in every frame that shows it (glass.rs TIERS, glassMarks.ts playFar), so lights no longer change as the camera comes near; low walls with next to no glass found (glassRects.ts BARE) get drawn windows; narrow masts get none (thin_here / thinHere). Confirm on a full 30 s shot; the Willis Tower masts still glow faintly near the bottom.
- [ ] New in 0.7.8, check in a full render: far window lights are separate points, as many as up close (`farLight` in CityLights.ts, `far_light` in atmosphere.wgsl; only four frames were re-rendered). Loading states: Liquid.tsx, liquid.css, lib/boot.ts, index.html; not tried on a Mac yet.
- [ ] Start-up (render/buildFirst.ts): the first start after an update takes about 9 s with the animation moving (0.7.8: 20 s, frozen for 16 s), the second about 4 s; not tried in the installed app or on a Mac. Later starts are 0.4 s slower than in 0.7.8.

## Native engine (native/engine, Rust + wgpu; export renderer since 0.7.0)

- [ ] Differences from the browser export that remain: lens blur, glare, water and rain run once on the averaged frame, not per sub-frame; exposure is recorded from the preview; no 1080i line combing for the ENG camera (the dialog says so); the city maps are captured once per shot.
- [ ] At night a few buildings light different floors than the browser: the measured street height under them differs a little between runs.
- Patterns shared by both renderers need a whole-number hash (`r_hash`, `s_hash`, `cell_hash`): `fract(sin(dot()))` of large numbers differs between WebGL and wgpu (rain curtains stood in different places until 2026-12-23).
- Lengths in the Bruneton shaders are kilometres (GLSL's constant `m` is 1 there): atmospherePatch.ts and atmosphere.wgsl had limits written in metres until 2026-12-23.
- [ ] Memory settings (Settings > Native render engine) not measured on a 16 GB PC or a 24 GB Mac; the engine's memory ran ~14 GB above its own counters.
- [ ] Speed: Shinjuku 4K Ultra later frames ~64 s (target ~10 s): decode reuse, mip building (~14 s), upload (~13 s). A 240-frame run has not been done.
- [ ] Timelapses with a low sun take 10-20 s per frame at HD: 30,000-50,000 shadow tiles are decoded again for every frame.
- [ ] A crashed render job restarts at its last finished frame, up to 3 tries (engine main.rs run_child; built, tested with forced crashes only). The reason now goes into engine.log.
- [ ] Vehicle lamps light the road and vehicle bodies get only the sky their street sees (HeadlightPass.ts, GroundTraffic.tsx skyShare, engine traffic.wgsl fs_beam): checked on Chicago stills in both renderers; a full-length export and a Mac are not.
- [ ] Old render data in %TEMP%/dcl-engine-up-* is never cleared (18 GB for a 1200-frame timelapse).
- [ ] Seen once each, cause unknown, wait for a new case and read the kept logs (dcl-engine-out-<port>-1/-2): graphics device lost (nvlddmkm 153); a still from the wrong camera; a UHD Ultra job ending with exit code 1.
- [ ] wgpu 25 never frees render bundles: bundles were removed; revisit on a wgpu upgrade.
- [ ] Not built: a pass picker in the live render view, a view during the map download.
- [ ] Long term (decided 2026-12-09): one native renderer for preview and export, embedded under the Tauri webview.


## To check in the installed app (needs the user or their machine)

- [ ] Export: live render view on a slow 4K frame, MOV on macOS (Homebrew).
- [ ] Export asks for the file first and writes as it goes (src/render/videoOut.ts, write_part in lib.rs): X.mp4.part plus a playable X.partial.mp4, kept after a cancel, error or crash. Before, a 1 GB MP4 sent in one piece killed the web view. Tested in the sandbox; confirm in the desktop app with a long 4K MP4. A 30 s 4K night MP4 is about 1 GB: consider a lower default quality.
- [ ] Projects: a .dclpack with map data; the desktop file store for street maps.
- [ ] Context menus, Settings (UI scale, autosave, Check now), small window sizes, onboarding, placed birds/aircraft at the user's window size, imperial readouts.
- [ ] Splats: scan tools on Windows, a first real scan from photos, phone/HEIC.
- [ ] WebView2 renderer crash (0.4.8, msedge.dll): auto-reload added; cause unknown.

## Look, for the user to judge

- [ ] Old reflection rule (released builds): a grey glass tower west of the Loop takes no glass; a shaded stone wall with a blurry photo and dark brick at a distance read as glass; blotches on dark towers in Mirror mode; glass stays on rock when the street map can't load.

## Features to finish

- [ ] Trailer clips (tools/capture/record.mjs, tools/capture/trailer): six recorded at 4K. Not recorded: Outline this building (needs one building lookup on Overpass, blocked in tools/capture: ask the user).
- [ ] Real cameras and lenses (src/lib/bodies.ts, lenses.ts, looks.ts, src/ui/gear): names in plain text, no logos. Colour measured for DJI, Sony FX, Canon EOS R and both ARRIs (samples in F:/dclscape-cam); GoPro is part measured; RED and the Inspire 3 are estimates, no usable samples found (RED's clips are licensed for internal testing only). Mavic 3 colour is weak on dark backlit scenes. Lens flare, bokeh and sharpness are estimates. The user finds the cameras good generally (2026-12-23).
- [ ] Camera and lens pictures are now line drawings with real coated-glass reflections: look them over in the app.
- [ ] Engine export "Preparing frames" took about 7 s a frame when more walls were in view than the window finder holds. Fixed (1.8 s in the same test): confirm on a long 4K shot.
- [ ] Website: the day pictures 0636 to 1650 are still 1080p (the slideshow is all 4K now).
- [ ] Switching between Fast and Final takes several seconds: probably because `<Clouds>` mounts and unmounts in src/render/Effects.tsx, so the composer rebuilds its passes and recompiles the shaders. Try keeping both versions compiled; not tried or timed yet.
- [ ] Trains: metro and light rail stay one schedule per line (running through merges needs a headway check); European tagging (S-Bahn/RER) not checked. Crossover tracks as links were tried and dropped 2026-12-23: +1 link in three areas; most of the track ends seen in the middle of the map go underground.
- [ ] Free-flowing roads (motorways) still use the simple conveyor; cars never turn at junctions.
- [ ] Without any street map (offline, or an area never loaded) rivers and harbours past the detected blue water draw as plain dark ground.
- [ ] Outlining a building with OpenStreetMap down waits ~30 s before it says so.

## Notes
- Website (2026-12-13): source in ~/git/dcscape-site (plain HTML/CSS/JS; git initialised, nothing committed yet), served from /var/www/dclscape on the droplet (symlinked at matthewreichard.space/dclscape/). The droplet's cron /root/dclscape-refresh-071.py rewrites installers.json and the data-os hrefs in download/index.html every 5 min, so keep that markup. Cloudflare proxies the domain and caches CSS/JS for 4 h: bump the ?v= on site.css/site.js when they change. Deploy: tar the folder (minus installers.json), unpack to /var/www/dclscape.new, copy installers.json across, swap dirs.

- OSM (Overpass bans connections that ask too much; this IP has been banned twice, the second time from capture tooling re-downloading in fresh browser profiles): every answer is kept for good in lib/osmStore.ts (desktop: `%LOCALAPPDATA%\com.dclscape.app\osm\`; dev server: the repo's `.osm-cache/`, shared by every profile, the sandbox and tools/capture; elsewhere Cache Storage). Never expire, delete or re-key stored areas. A new kind of data is a new layer in ground.ts LAYERS: stored areas then fetch only that layer. Request budget in `overpass()`: one at a time, 10 s apart, 60 per 24 h (localStorage `dclscape-osm-log`); bans rest a server 7 days. tools/capture blocks Overpass outright: open new areas in the sandbox pane first.
- The Google/ion auth plugin leaves the preview at errorTarget 20, not World.tsx's 8.
- Google tile URLs change every session: a disk cache keyed by URL gets 0 hits across runs.

## Decided against (don't re-propose)

- Lowering Ultra map detail (errorTarget 1.5) for speed: the user rejected it, "any loss in quality is noticeable".
- Hiding cars while their road height settles: keep the indicator only.
- FPV inertia/momentum.
- Sharing one cloud render across motion-blur sub-frames (declined for now).
- Splats generated from Google 3D Tiles (terms forbid it); splats from USGS lidar (top-down only).
- Cesium's logo in exports: the text credit is enough (user, 2026-12-23).
