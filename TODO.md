# DCLScape backlog

The one shared to-do list for every agent on this repo. Read it before you start, update it before you stop.

**Rules**
- Open work only, one or two lines per item, specific enough for a fresh agent. When an item is done and checked in the running app, delete it (no ticks, no done section, no measurement logs: put those in the commit message). Built but unchecked: keep it, marked "(built, not verified)".
- Several agents edit at once. Git repo github.com/squidud/dclscape (everything on `master`, the native engine too: the `native-engine` branch is gone, don't push it again). Commit finished work, don't rewrite history, check `git status` before editing files another agent may touch. History of this file (old measurements, prototype results): `git log -p TODO.md`.
- Test at `http://localhost:5178/?sandbox` (own storage). Never change the user's live project; never put API keys or tokens in files, chat or commands.
- Desktop localStorage is mirrored to `%LOCALAPPDATA%\com.dclscape.app\state.json` (src/lib/durableStorage.ts): keep it.
- Ship: bump the version in package.json, src-tauri/tauri.conf.json, src-tauri/Cargo.toml; run `cargo metadata --format-version 1 >/dev/null` in src-tauri and commit Cargo.lock (Release builds with `--locked`). Rewrite RELEASE_NOTES.md, then `gh workflow run release.yml --ref master` (signs with the `TAURI_SIGNING_PRIVATE_KEY` secret; key at ~/.tauri/dclscape-updater.key on the user's Mac, never lose it). Local install: `npx tauri build --bundles nsis`, run the setup with `/S`; close the app gracefully first.
- Type-check with `npx tsc -b` (or `-p tsconfig.app.json`; plain `-p .` checks nothing). After changing atmospherePatch.ts, delete node_modules/.vite and restart the dev server.
- Icons: `npx tauri icon src-tauri/app-icon.svg`, copy the SVG to `public/favicon.svg`.

## Window model (public/glass, src/glass; in releases since 0.7.8)

- Runs with WebGPU, or WebGL 2 in a worker where there is none (`?glassgl` forces it on the dev server); both agree to 2/255. The user decided to ship it (2026-12-23), knowing Google's tile policy is a grey area for it. Never train, mark or score on Google tiles; never ship or commit final.pt or tools/glasslab. Credits: README and public/glass/README.txt (the DINOv3 licence must stay beside the model). History and scores: tools/glassmark/NOTES.md.
- [ ] An export first searches the shot for windows (about 20 s for the first frame of a dense city view, 1-3 s per later frame). Known limits: some netting and dark bare walls still read as glass (measured 2026-12-25 on the open city pictures: 1-7% of bare wall at any brightness, so a stricter cutoff for dark walls loses more glass than it cleans; ten more pictures of dark walls are marked and wait in the lab (tools/glassmark) for approval, then retrain and compare per city); the balconies of melbourne-13x12-916582094 are marked as whole columns (agreed rule: doors only).
- [ ] Window lights (2026-12-24): an export now uses every wall found anywhere in the shot in every frame that shows it (glass.rs TIERS, glassMarks.ts playFar), so lights no longer change as the camera comes near; low walls with next to no glass found (glassRects.ts BARE) get drawn windows; narrow masts get none (thin_here / thinHere). The user found them good in a long night render (2026-12-24). The Willis Tower masts are dark to the foot now (checked 2026-12-25 in renders of the user's shot).
- [ ] New in 0.7.8, check in a full render: far window lights are separate points, as many as up close (`farLight` in CityLights.ts, `far_light` in atmosphere.wgsl; only four frames were re-rendered, and one HD night skyline on a Mac, which looked right).
- [ ] Start-up (render/buildFirst.ts): the first start after an update takes about 9 s with the animation moving (0.7.8: 20 s, frozen for 16 s), the second about 4 s; not tried in the installed app on Windows (a Mac: 2.9 s, then 1.7 s). Later starts are 0.4 s slower than in 0.7.8.

## Native engine (native/engine, Rust + wgpu; export renderer since 0.7.0)

- [ ] Differences from the browser export that remain: lens blur, glare, water and rain run once on the averaged frame, not per sub-frame; exposure is recorded from the preview; no 1080i line combing for the ENG camera (the dialog says so); the city maps are captured once per shot.
- [ ] At night a few buildings light different floors than the browser: the measured street height under them differs a little between runs.
- Patterns shared by both renderers need a whole-number hash (`r_hash`, `s_hash`, `cell_hash`): `fract(sin(dot()))` of large numbers differs between WebGL and wgpu (rain curtains stood in different places until 2026-12-23).
- Lengths in the Bruneton shaders are kilometres (GLSL's constant `m` is 1 there): atmospherePatch.ts and atmosphere.wgsl had limits written in metres until 2026-12-23.
- [ ] Memory settings (Settings > Native render engine) not measured on a 16 GB PC; there the engine's memory ran ~14 GB above its own counters (on a 24 GB Mac about 2 GB). That Mac's Automatic limit, 14.4 GB, held: a 4K night skyline peaked at 12.2 GB, a 4K Ultra close-up at 5.6 GB.
- [ ] On shared memory (Macs) a full map cache starves the graphics share: `Gpu::limit()` (gpu.rs) cuts it from 80% of the limit, the cache is only trimmed (`ease`, engine.rs) from 85%. At about 83% that 4K skyline drew its first frame in up to 169 pieces, later ones in 13 (30 s a frame).
- [ ] Speed (2026-12-25; checked in test renders, not in the desktop app): tiles stay loaded between frames, shadow tiles are kept as bare shapes, the map comes in over four connections (net.rs). Japan HD at low sun 11.4 -> 1.0 s a frame; a 4K Chicago night frame about 8 -> 5.5 s, the first one with its map 559 -> 242 s. A long run and dense 4K cities (Shinjuku, ~64 s a frame before) were not timed again.
- Old render data in %TEMP%/dcl-engine-up-* and -out-* is cleared when the engine starts and after each finished or cancelled export (`sweep_old`, main.rs). After an error it stays until the next start. A job's downloaded map (dcl-engine-tiles-*) is its own file and goes with the job, killed or not; the folder all jobs shared up to 0.7.8 (dcl-engine-cache) goes a day after its last write.
- [ ] A map tile that can't be read back or unpacked is downloaded again; after 3 downloads the job stops with an error (`fetch_again`, engine.rs; before, the frame was drawn without it). Tested on a made-up city only (no Google tile has needed it yet): if a real tile never unpacks, its shot can't be rendered, so watch engine.log for "could not be read".
- [ ] Found in the code, not seen happen: a tile the graphics card has no room for after 4 tries is left out of the frame with no error (`upload`, gpu.rs); a full disk while tile addresses are stored makes the job ask for those tiles forever (`flush_urls`, tileset.rs).
- [ ] A crashed render job restarts at its last finished frame, up to 3 tries (engine main.rs run_child; built, tested with forced crashes only). The reason now goes into engine.log.
- [ ] Vehicle lamps light the road and vehicle bodies get only the sky their street sees (HeadlightPass.ts, GroundTraffic.tsx skyShare, engine traffic.wgsl fs_beam): checked on Chicago stills in both renderers, and on a Mac; a full-length export is not.
- [ ] Seen once each, cause unknown, wait for a new case and read the kept logs (dcl-engine-out-<port>-1/-2): graphics device lost (nvlddmkm 153); a still from the wrong camera; a UHD Ultra job ending with exit code 1.
- [ ] wgpu 25 never frees render bundles: bundles were removed; revisit on a wgpu upgrade.
- [ ] Not built: a pass picker in the live render view, a view during the map download.
- [ ] Long term (decided 2026-12-09): one native renderer for preview and export, embedded under the Tauri webview.
- [ ] 0.7.9 labels MP4s made on Windows as limited range, though the video is full range (the Mac fix `fixColours` in exporter.ts ran there too; fixed after 0.7.9, not released). Chrome, FFmpeg and Media Foundation go by the video itself and show it right; editors were not tried. Left to decide: Windows MP4s say the sRGB curve, Mac MP4s and all MOVs Rec.709.

## To check in the installed app (needs the user or their machine)

- [ ] Export asks for the file first and writes as it goes (src/render/videoOut.ts, write_part in lib.rs): X.mp4.part plus a playable X.partial.mp4, kept after a cancel (checked by the user), error or crash. Still to confirm: a long 4K MP4 finishing in the desktop app. MP4s have a Video quality choice, High by default (exporter.ts VIDEO_QUALITY): on an HD night clip 28% smaller than Best (the old setting), Smaller file 49%; not measured at 4K on Windows; macOS goes by bitrate (4K High: 79 Mbit/s over 10 s, the first second about twice that).
- [ ] Projects: a .dclpack with map data; the desktop file store for street maps.
- [ ] Context menus, Settings (UI scale, autosave, Check now), small window sizes, onboarding, placed birds/aircraft at the user's window size, imperial readouts.
- [ ] Splats: scan tools on Windows, a first real scan from photos, phone/HEIC.
- [ ] WebView2 renderer crash (0.4.8, msedge.dll): auto-reload added; cause unknown.

## Look, for the user to judge

- [ ] Old reflection rule (only used with Find real windows off): a grey glass tower west of the Loop takes no glass; a shaded stone wall with a blurry photo and dark brick at a distance read as glass; blotches on dark towers in Mirror mode; glass stays on rock when the street map can't load.

## Features to finish

- [ ] Location search (src/lib/places.ts, src/ui/LocationsTab.tsx, goTo.ts, src-tauri/src/links.rs): photos and descriptions come from Wikipedia/Wikimedia Commons at run time (no key; 200 requests a minute per address; credits shown in the preview). The photos in src/lib/locations.ts are links to Commons files: if one is replaced or deleted there, the tile goes blank.
- [ ] Native renders over 4 h (built, not verified on a real one): when Google's map session ends, the job starts again at that frame with a new session (`MapLost`, exit code 4). Tested by ending the session by force. 0.7.8 lacks this and loses the nearest ground after 4 h.
- [ ] Saving while closing (built, not verified in the desktop app): the window waits for the auto-save, so the project doesn't reopen with a *.
- [ ] Website (dcscape-site): describes 0.7.8 only. Add the photo search, headlights and turning cars (text is drafted), and take new screenshots.
- [ ] Trailer clips (tools/capture/record.mjs, tools/capture/trailer): six recorded at 4K. Not recorded: Outline this building (needs one building lookup on Overpass, blocked in tools/capture: ask the user).
- [ ] Real cameras and lenses (src/lib/bodies.ts, lenses.ts, looks.ts, src/ui/gear): names in plain text, no logos. Colour measured for DJI, Sony FX, Canon EOS R and both ARRIs (samples in F:/dclscape-cam); GoPro is part measured; RED and the Inspire 3 are estimates, no usable samples found (RED's clips are licensed for internal testing only). Mavic 3 colour is weak on dark backlit scenes. Lens flare, bokeh and sharpness are estimates. The user finds the cameras good generally (2026-12-23).
- [ ] Shortcut labels say Ctrl on a Mac too (search box, menus, walkthrough); both Ctrl and ⌘ work there.
- [ ] Camera and lens pictures are now line drawings with real coated-glass reflections: look them over in the app.
- [ ] Trains: metro and light rail stay one schedule per line (running through merges needs a headway check); European tagging (S-Bahn/RER) not checked. Crossover tracks as links were tried and dropped 2026-12-23: +1 link in three areas; most of the track ends seen in the middle of the map go underground.
- [ ] Cars turn at junctions and wait at stop lines placed by the crossing road's real width (src/sim/junctions.ts; checked in Chicago and Manhattan renders, preview and export agree). Left: a few overlaps where Chicago's two-level streets meet on the map; free-flowing roads (motorways) still use the simple conveyor.
- [ ] Fast time-lapses (after 0.7.9, not released): cars gone for 300 s are dropped, so memory stays flat (a dense Chicago export peaked at 177 MB instead of 832), and a jump of more than 300 s of traffic is worked out over several frames, without cars meanwhile (`KEEP`, `JUMP` in junctions.ts). Tested outside the app only.
- [ ] Without any street map (offline, or an area never loaded) rivers and harbours past the detected blue water draw as plain dark ground.

## Notes
- Website (2026-12-13): source in ~/git/dcscape-site (plain HTML/CSS/JS; git initialised, nothing committed yet), served from /var/www/dclscape on the droplet (symlinked at matthewreichard.space/dclscape/). The droplet's cron /root/dclscape-refresh-071.py rewrites installers.json and the data-os hrefs in download/index.html every 5 min, so keep that markup. Cloudflare proxies the domain and caches CSS/JS for 4 h: bump the ?v= on site.css/site.js when they change. Deploy: tar the folder (minus installers.json), unpack to /var/www/dclscape.new, copy installers.json across, swap dirs.

- OSM (Overpass bans connections that ask too much; this IP has been banned twice, the second time from capture tooling re-downloading in fresh browser profiles): every answer is kept for good in lib/osmStore.ts (desktop: `%LOCALAPPDATA%\com.dclscape.app\osm\`; dev server: the repo's `.osm-cache/`, shared by every profile, the sandbox and tools/capture; elsewhere Cache Storage). Never expire, delete or re-key stored areas. A new kind of data is a new layer in ground.ts LAYERS: stored areas then fetch only that layer. Request budget in `overpass()`: one at a time, 10 s apart, 60 per 24 h (localStorage `dclscape-osm-log`); bans rest a server 7 days. tools/capture blocks Overpass outright: open new areas in the sandbox pane first.
- The Google/ion auth plugin leaves the preview at errorTarget 20, not World.tsx's 8. Kept on purpose: in downtown Chicago Fast mode ran at 26 fps with 20, 22 with 12 and 15 with 8 (2026-12-25). Exports set their own.
- Google tile URLs change every session: a disk cache keyed by URL gets 0 hits across runs.

## Decided against (don't re-propose)

- Lowering Ultra map detail (errorTarget 1.5) for speed: the user rejected it, "any loss in quality is noticeable".
- Hiding cars while their road height settles: keep the indicator only.
- FPV inertia/momentum.
- Sharing one cloud render across motion-blur sub-frames (declined for now).
- Splats generated from Google 3D Tiles (terms forbid it); splats from USGS lidar (top-down only).
- Cesium's logo in exports: the text credit is enough (user, 2026-12-23).
