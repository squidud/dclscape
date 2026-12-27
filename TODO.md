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

## Open

- [ ] Mac (built, not verified): shortcut labels with Mac signs (lib/keys.ts), Cmd+click to focus, and room for the graphics share before each frame (`make_room`, engine.rs). A 4K night skyline drew in up to 169 pieces, 30 s a frame, before.
- [ ] Website redesign: one fixed board of live tiles, no scrolling and no steps (source: `dcscape-site-preview`). Waits for the maintainer's word, then goes live; it describes 0.7.12's Aerial Flow (constant speed from the first key).
- [ ] 0.7.12 (built, not verified on a real mouse): the flown view is saved the moment first person is left, and only changes to the camera itself put it back to its stored pose (CameraRig.tsx); Aerial Flow no longer ramps at the ends of a move. Release on the maintainer's word.
- [ ] One native renderer for preview and export, embedded under the Tauri webview (decided 2026-12-09). On the local branch `live-viewport` the engine draws the viewport under the page on Windows (Settings, off by default): full loading, sky, clouds, water, windows, traffic, lightning, focus and exposure. It is as fast as the usual viewport in Final and Fast mode and ran 12 minutes without a fault. Left: a Mac, then merging it.
- [ ] Later: measured profiles of cameras the maintainer owns (Sony A7 III, Sony FS5, Insta360 GO 3S, GoPro HERO3 Silver) and lenses (Tamron 28-200 for E-mount, Sirui 35 mm f/1.8 1.33x anamorphic, Samyang 14 mm f/2.8 for E-mount, the Sony kit zoom, and an Asahi Super-Takumar 55 mm f/1.8 on an adapter, above all its flares), from test shots taken with them: colour chart, grey card at each ISO, dark frames, straight-line grid, fast pan for the rolling shutter, wide-open and stopped-down points of light, one bright lamp moved across the frame for flares.

## Known limits (no work planned; pick one up when it bothers someone)

- Window lights: an export uses every wall found anywhere in the shot in every frame that shows it (glass.rs TIERS, glassMarks.ts playFar); low walls with next to no glass found (glassRects.ts BARE) get drawn windows, narrow masts none (thin_here / thinHere). The first frame of a dense city view searches for about 20 s, later ones 1-3 s.
- First start after an update about 9 s, the second about 4 s (render/buildFirst.ts; Mac 2.9 and 1.7 s).
- Renders differ from the preview: lens blur, glare, water and rain run once on the averaged frame, not per sub-frame; exposure is recorded from the preview; no 1080i line combing for the ENG camera (the dialog says so); the city maps are captured once per shot; at night a few buildings light different floors, because the measured street height differs a little between runs.
- Bug reports arrive on the droplet as one file each in /var/lib/private/dclscape-reports (service dclscape-reports, source tools/reports; running since 2026-12-26). At most 6 an hour from one address, 300 a day, 5000 files. Nobody is told when one arrives.
- Auto exposure follows a time-lapse only as far as the time-of-day keys tell it (CameraRig.tsx `fast`); with the clock standing still it moves at most 2 stops a second.
- "Preparing frames" at 4K60 with 16 samples takes about 1.1 s a frame over downtown Chicago at night, 0.4 s with no streets loaded.
- A map tile that can't be read or unpacked is downloaded again; after 3 downloads the job stops with an error (`fetch_again`, engine.rs). No Google tile has needed it yet: if one never unpacks, its shot can't be rendered (engine.log: "could not be read").
- A crashed render job, or one whose graphics card is full, restarts at its last finished frame, up to 3 tries (`run_child`, main.rs); the reason is in engine.log. Seen once each, cause unknown: graphics device lost (nvlddmkm 153); a still from the wrong camera; a UHD Ultra job ending with exit code 1; a WebView2 renderer crash (0.4.8, msedge.dll, reloads by itself since). Logs of the last runs: dcl-engine-out-<port>-1/-2.
- wgpu 25 never frees render bundles, so none are used; look again on a wgpu upgrade.
- MP4s made on Windows are full range and say the sRGB curve, which is what they hold; Mac MP4s are limited range Rec.709, like all MOVs. Players show both right. (0.7.9 labels Windows MP4s as limited range: fixed after it.)
- MP4 quality: High is 28% smaller than Best on an HD night clip, Small 49%. macOS goes by bitrate (4K High: 79 Mbit/s over 10 s, the first second about twice that).
- Old reflection rule (only with Find real windows off): a grey glass tower west of the Loop takes no glass; blurry shaded stone and dark brick at a distance read as glass; blotches on dark towers in Mirror mode; glass stays on rock when the street map can't load.
- Ultra map detail over a dense city is slow: Shinjuku down to the horizon in 4K has 540,000 tiles, 24 min for the first frame (51 GB of map) and 140-160 s for each next one. The same view with 13,000 tiles takes 2.3 s.
- Window model: the small one in the app (S) takes 0-2% of the test pictures' bare wall for glass. Ten more dark walls and a retrain (round 9, 2026-12-25) made the big model better, not the small one, so the app kept S (tools/glassmark/NOTES.md).
- The photos in src/lib/locations.ts are links to Wikimedia Commons files: if one is replaced or deleted there, the tile goes blank. Wikipedia allows 200 requests a minute per address.
- Cameras and lenses (src/lib/bodies.ts, lenses.ts, looks.ts, src/ui/gear): names in plain text, no logos. Colour is measured for DJI, Sony FX, Canon EOS R and both ARRIs, partly for GoPro; RED and the Inspire 3 are estimates (no samples that may be used), and so are lens flare, bokeh and sharpness. Mavic 3 colour is weak on dark backlit scenes.
- Trains: metro and light rail run one schedule per line; European tagging (S-Bahn/RER) is unchecked. Crossover tracks as links were tried and dropped.
- Cars: a few overlap where Chicago's two-level streets meet on the map; motorways use the simple conveyor. In a fast time-lapse a jump of more than 300 s of traffic is worked out over several frames, without cars meanwhile (`KEEP`, `JUMP` in junctions.ts).
- Without any street map (offline, or an area never loaded) rivers and harbours past the detected blue water draw as plain dark ground.

## Engine and window model notes

- Runs with WebGPU, or WebGL 2 in a worker where there is none (`?glassgl` forces it on the dev server); both agree to 2/255. The user decided to ship it (2026-12-23), knowing Google's tile policy is a grey area for it. Never train, mark or score on Google tiles; never ship or commit final.pt or tools/glasslab. Credits: README and public/glass/README.txt (the DINOv3 licence must stay beside the model). History and scores: tools/glassmark/NOTES.md.
- Patterns shared by both renderers need a whole-number hash (`r_hash`, `s_hash`, `cell_hash`): `fract(sin(dot()))` of large numbers differs between WebGL and wgpu (rain curtains stood in different places until 2026-12-23).
- Lengths in the Bruneton shaders are kilometres (GLSL's constant `m` is 1 there): atmospherePatch.ts and atmosphere.wgsl had limits written in metres until 2026-12-23.
- Old render data in %TEMP%/dcl-engine-up-* and -out-* is cleared when the engine starts and after each finished or cancelled export (`sweep_old`, main.rs). After an error it stays until the next start. A job's downloaded map (dcl-engine-tiles-*) is its own file and goes with the job, killed or not; the folder all jobs shared up to 0.7.8 (dcl-engine-cache) goes a day after its last write.

## Notes
- Website (2026-12-13): source in ~/git/dcscape-site (plain HTML/CSS/JS; git initialised, nothing committed yet), served from /var/www/dclscape on the droplet by its own nginx block (since 2026-12-26; the old symlink inside the portfolio's dist was lost whenever the portfolio was published). A wrong path under the main domain still answers 200 with the portfolio's page, so check the title, not only the status. The droplet's cron /root/dclscape-refresh-071.py rewrites installers.json and the data-os hrefs in download/index.html every 5 min, so keep that markup. Cloudflare proxies the domain and caches CSS/JS for 4 h: bump the ?v= on site.css/site.js when they change. Deploy: tar the folder (minus installers.json), unpack to /var/www/dclscape.new, copy installers.json across, swap dirs.

- OSM (Overpass bans connections that ask too much; this IP has been banned twice, the second time from capture tooling re-downloading in fresh browser profiles): every answer is kept for good in lib/osmStore.ts (desktop: `%LOCALAPPDATA%\com.dclscape.app\osm\`; dev server: the repo's `.osm-cache/`, shared by every profile, the sandbox and tools/capture; elsewhere Cache Storage). Never expire, delete or re-key stored areas. A new kind of data is a new layer in ground.ts LAYERS: stored areas then fetch only that layer. Request budget in `overpass()`: one at a time, 10 s apart, 60 per 24 h (localStorage `dclscape-osm-log`); bans rest a server 7 days. tools/capture blocks Overpass outright: open new areas in the sandbox pane first.
- The Google/ion auth plugin leaves the preview at errorTarget 20, not World.tsx's 8. Kept on purpose: in downtown Chicago Fast mode ran at 26 fps with 20, 22 with 12 and 15 with 8 (2026-12-25). Exports set their own.
- Google tile URLs change every session: a disk cache keyed by URL gets 0 hits across runs.

## Decided against (don't re-propose)

- Lowering Ultra map detail (errorTarget 1.5) for speed: the user rejected it, "any loss in quality is noticeable".
- Hiding cars while their road height settles: keep the indicator only.
- FPV inertia/momentum.
- Sharing one cloud render across motion-blur sub-frames (declined for now).
- 3D scans and splats, of any source: taken out after 0.7.9 at the user's request. Old projects keep the data, unseen.
- A pass picker in the live render view, and a view during the map download (user, 2026-12-25).
- Cesium's logo in exports: the text credit is enough (user, 2026-12-23).
