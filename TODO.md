# DCLScape backlog

This is the one shared to-do list for every AI agent working on this repo. Read it before you start and update it before you stop.

**Rules**
- This list holds **open work only**. When an item is done and checked in the running app, delete it. Don't tick it, and don't keep a done section. If it's built but unchecked, keep it and add "(built, not verified)".
- Put new findings and anything you leave unfinished here, one line each, specific enough for a fresh agent to act on.
- Several agents edit this repo at once. It is a git repo (public: github.com/squidud/dclscape, branch master): commit your finished work with a clear message, and don't rewrite history. Put your current work under **In progress** with the date, and check `git status` and file times before editing something another agent may have touched.
- Test at `http://localhost:5178/?sandbox` (its own storage). Never change the user's live project, and never put API keys or tokens in files or chat.
- In the desktop app, localStorage is mirrored to `%LOCALAPPDATA%\com.dclscape.app\state.json` (src/lib/durableStorage.ts), because WebView2 lost unflushed localStorage on quit or reinstall. Keep it.
- Ship to the desktop: bump the version in package.json, src-tauri/tauri.conf.json and src-tauri/Cargo.toml. Then run `npx tauri build --bundles nsis` and run `src-tauri/target/release/bundle/nsis/*-setup.exe /S`, which installs to `%LOCALAPPDATA%\DCLScape`, where the desktop shortcut points. Close the app gracefully first, not with a force-kill. After bumping, run `cargo metadata --format-version 1 >/dev/null` in src-tauri so Cargo.lock picks up the new version, and commit the lock with the bump: the Release workflow builds with `--locked` and fails if the lock is stale (run 7, 0.6.4).
- Icon source: `src-tauri/app-icon.svg`. Regenerate the icons with `npx tauri icon src-tauri/app-icon.svg` and copy the SVG to `public/favicon.svg`.

## In progress

- [ ] (user) Replace the bland onboarding (src/ui/Onboarding.tsx). Two parts, in this order:
  1. Redo the current welcome walkthrough: same idea as now, but with better graphics (real screenshots or animated illustrations of each panel) and genuinely useful, specific information (what each area does, the key shortcuts, how to get a first shot out) instead of broad word salad.
  2. Then an interactive, animated tutorial for new users that guides them through creating a basic shot step by step: pick a location, frame the camera, set keyframes / a motion preset, preview, export. It highlights the real UI and waits for them to do each step. Skippable at any point and re-launchable from Help.
  - Done (0.6.8): the walkthrough is five cards, each with a miniature of the real workspace (the area it covers lit and labelled), what that area is for, and its keys (Onboarding.tsx). Its last card offers "Make my first shot", which starts the tutorial (Tutorial.tsx): six steps (pick a place, find your frame, key the camera, make it move, watch it, render it), each spotlighting the real control and advancing on its own when the step is done (live rig pose, camera keys, playing, export dialog). Every step has Skip and Back, X ends it, Help → First Shot Tutorial restarts it. Run through in the sandbox: all six steps advanced on their own. Not checked: small windows, whether the user likes the look.

- [ ] (user) Bridge masks in the building light layer: mask bridges out of (or separately into) the city/building lights layer, so bridge decks and towers aren't lit like buildings. Bridge decks are already cut out of the water map in StreetLightMap; reuse that geometry.
  - Built (0.6.8): StreetLightMap.bridgeMap marks bridges over water (elevated runs of road or rail at least 60 m long with a third or more of their length over mapped water; deck width + 20 m each side, extended past the ends for the towers). The window-light layer is switched off there. Viaducts and overpasses over land are left alone. Not verified: viewed at night only at a distance (Golden Gate); check a lit bridge close up.

- [ ] (user, 0.6.6 app) Export error "The tile cache cannot hold the smallest render region at the requested map detail" on Shot 2 (Mount Saint Elias, UHD, MP4, Ultra: map detail 1.5, 16 motion samples, Ultra clouds), twice. Cause NOT known yet; not reproduced.
  - The error means a piece kept reporting 'overflow' until it was under 2 px. settle() returns 'overflow' for two reasons: 3 tile updates in a row over 400 ms while tiles stream, or the cache refusing tiles while full (5 s busy / 2 s idle).
  - Sandbox, same pose and settings (frame 0): the whole frame overflowed on slow updates (~0.4 s, cache only 833 MB); pieces then shrank and converged (horizon piece 480x270 ~19k tiles hit the 3 GB cap; 240x135 finished at 11.7k). No error in ~7 minutes; stopped before the frame finished. At High (1.5 -> 3, 8 samples) frame 0 rendered fine in 10.5 min (13 pieces).
  - Measured constants: the sun-shadow camera (512x512 over a 2 km box) adds ~2,200-2,400 tiles to every piece whatever its size; a 12x12 px piece's tile update takes 15-23 ms. Neither explains a tiny piece overflowing.
  - 0.6.7: the error now says which trigger fired and the cache state (frame, piece, tiles in use/cached, MB, refused, cameras).
  - User's 0.6.7 run (Shot 3, Tokyo, 05:48 dawn, UHD Ultra, 16 samples): "frame 1, piece at 0,0: tile cache full; 14235 tiles in use, 11425 cached, 3073 of 3072 MB, 1091 refused, 4 cameras". Piece 0,0 is sky, so the tiles belonged to another camera.
  - CAUSE (measured in the sandbox, same pose and time, sun 7.2°, errorTarget 1.5): tiles in use with main + shadow cameras 21,923; main only 14,136; sun-shadow camera only 9,620 (~2.6 GB at ~270 KB/tile). At a low sun the shadow camera's 700 m box runs as a strip kilometres long, and at Ultra it wanted full detail over all of it, whatever the piece size, so splitting could never fit the cache.
  - FIX (SunShadows.track): the shadow camera's tile resolution scales with errorTarget (512 * errorTarget / 8), so it keeps the preview's tile detail at every export quality. Measured: 512 px 9,620 tiles, 96 px 1,082 (the same as the preview). Not yet verified with a full export on the user's machine. The other ~4,600 tiles in the user's count: measured after the fix at the same pose, Ultra 4K, sky pieces use 698 tiles in total (shadow camera included) and a heavy horizon piece hit the cap at ~21k tiles, so the user's 14,235 was the shadow camera's ~9,600 plus the piece's own; the piece and shutter cameras share one view and add nothing extra.
  - Also measured: one UHD Ultra frame of this shot takes over 7 minutes here (240 frames = 28+ hours).
  - SPEED (0.6.8, exporter.ts): an oversized view used to load until the cache filled and refused tiles (~3 GB, 40-90 s) before being quartered, and was often quartered two or three times in a row. Now the tile update's count of tiles the view wants, times the bytes per tile (at least 140 kB, measured on full-detail city views), splits the piece as soon as it can't fit, and into 3x3 or 4x4 at once when it needs several times the cache. Sandbox, frame 0 of Tokyo Shot 3 at Ultra 4K, same pieces reached: 4/7 at 60 s (was 150 s), 11-12 of 13 at ~205 s (was 305 s), 15/31 at 405 s (was 510 s). About 100 s saved per first frame; ground-level pieces still take ~25 s each (tile download and parse), so an Ultra 4K first frame is still ~10 minutes. Later frames reuse the piece layout.
- [x] Snowfall overhaul (user: make it realistic). Found in the sandbox: drawn flake density fell from 23/m³ (7 m) to 1.1 (17 m) to 0.065 (45 m) and nothing beyond (nested boxes, density cut per layer); no distant snow, only a uniform atmosphere haze (snow*10), which greyed Manhattan out from 550 m; flakes lit at max(surroundings, sky)*1.2, always brighter than the sky; every flake 6 mm, 1 m/s, one shared sway. Now (PrecipPass): snow amount maps to visibility (12 km * 30^-s: 0.7 = 1.1 km moderate, 1 = 400 m heavy, as weather reports grade it), extinction 3.912/V, flake count from that with an exponential size spectrum (mean 3-7 mm); flake layers are shells (each skips the box inside, cross-faded) at the real density where 60k particles allow, up to 4x represent beyond; a world-anchored snow volume from 12 m to 4 km (streamers drifting with the wind, fine falling texture where it resolves) lit at 0.9x the sky dome; flakes lit as matte spheres (0.85 x (half sky, half min(around, sky))) so they read grey against bright sky/veil and white against buildings; per-flake size, fall speed 0.65-1.35 m/s, spiral flutter 4-16 cm at 2-6 rad/s, motion blur follows it. Atmosphere haze from snow cut to snow*2. Sandbox: Thames 165 m AGL at 0.7 fades to white beyond ~1 km, flakes faint grey against the veil; street level at 0.4 shows mixed-size white flakes against facades and a soft veil; rain unchanged (no shader errors). 30 fps in the sandbox with snow on. Not checked: motion (flutter, streaks), export at 4K, looking straight up/down, sunlit snow (no sun term on flakes).
- [x] (user, for the next update, with the snow overhaul) Building outlines and 3D text labels in the render: a bounding box drawn around a big building (from the map's building footprint/height or picked on the tiles), and text labels / callouts / titles anchored to places in the 3D scene, so they track with the camera in the exported video and need no motion tracking in post.
  - Done (unreleased): right-click the view → "Add label here" / "Outline this building". Outlines take the OpenStreetMap footprint (Overpass, shared server rotation in ground.ts `overpass()`), fit the tightest rotated rectangle, and measure roof (max tile height inside) and ground (tiles just outside) by raycasting the 3D tiles; OSM height tags only as a fallback. Label text from the name tag or address.
  - Drawing (src/render/annotations.ts): projected through the camera and the inverse of CameraPass's lens distortion, Canvas2D, sizes relative to frame height. Viewport overlay (AnnotationLayer.tsx) uses the same code. Styles: callout, pin, title; optional second line; shown from/until playhead times with 0.25 s fades; hide; box height slider. Output tab → "Labels & Outlines".
  - Export: burned into MP4 / 8-bit PNG / JPEG (toggle "Burn into video"); EXR and log get a transparent `name.labels.#####.png` pass instead, and "Separate pass" adds it to 8-bit sequences. Drawn with the camera at the frame's own time (centre of the motion blur), not the last sub-frame.
  - Verified in the sandbox: Empire State Building box (374 m, top includes the mast) matches the tiles in the viewport, a 1080p JPEG still, and a 2-frame log PNG sequence with its label pass. Not checked: MP4 burn-in, a moving camera over a long shot, label/box on scope or vertical formats, strong lens distortion.
  - Overpass can be slow when servers are busy (the first outline took about 40 s); the panel shows "Finding the building…" meanwhile.

- [ ] (user, 2026-12-08, after 0.6.7; committed, not released) Adobe-style project management. Built in the browser sandbox, the desktop parts need a build to verify.
  - Menu bar File / Edit / Shot / View / Help (TopBar.tsx). Shortcuts: Ctrl+N/O/S/Shift+S, Ctrl+Alt+S Save a Copy, Ctrl+W Close Project, Ctrl+M Render, Ctrl+Shift+E Export Frame, Ctrl+A / Ctrl+Shift+A select / deselect all keyframes. Revert, Open Recent (+ Clear), Package Project (.dclpack).
  - Projects are `.dclscape` (packages `.dclpack`, sniffed by the DCLPACK1 header). Old `.json` projects open; Save on one asks once for a `.dclscape` path.
  - Desktop: file associations (tauri.conf.json), single-instance plugin hands a double-clicked file to the open window (`open-project` event; `take_pending_project` for a cold start; macOS RunEvent::Opened). Auto-save writes timestamped copies to "DCLScape Auto-Save" beside the project (appLocalData for untitled), keeps 10 (`prune_autosaves`), never touches the project file. Not verified: all desktop parts (needs a build).
- [ ] (user) Removed the toy, budget and compact drone bodies (and their shake rigs and looks); their lenses stay. Old projects fall back to the Pro Drone and mini-quad rig.
- [ ] (user) Shift fly boost: at least 15x the fast speed, 100 m/s, or 2x the height per second (cap 5 km/s), independent of the fly-speed slider (the user's 0.32 slider capped Shift at ~54 m/s). Not judged by the user.
- [ ] (user) Flight path editor: dragging a key's heading handle moves the playhead to that key so the view turns live. Sandbox: heading -25 -> 95 updated in the view during the drag.
- [ ] (user) Water Reflectivity (Environment, keyable, 0-2): 0 none, 1 physical Fresnel, 1-2 blends toward a mirror; glint scales with it. Golden Gate sandbox: 0 shows the bay's own teal, 2 mirrors the sky and the bridge.
- [ ] (user: "make all the other lens dirt overlays visible") Dust / smudged / fingerprint / light were invisible in daylight: measured under 0.5% of pixels changed by >4/255 at 100% (droplets 9%). Two causes: dirt only scattered bright highlights, and the defocus blur (up to 16% of frame) averaged marks into an even film. Now dirt also scatters ambient scene light (GlarePass ambient term) and the blur is capped at 1.2% of frame. Golden Gate sandbox at 100%: light 8%, dusty 22%, smudged 30%, fingerprint 34%, droplets 24% of pixels. Not judged by the user.
- [ ] (user: "audit all of the motion presets from the perspective of several potential users and redo all of them") Camera presets rewritten (presets.ts). Audit, measured at Golden Gate with a 10 s shot, camera 2 km out: old moves hit 1,072 m/s (Orbit 360), 792 (Dronie), 595 (Pull-Back); Pilot moves silently stretched 10 s to 34-89 s; top-down moves never framed the subject; FPV Dive went 29 m underground on a 48 mm lens; 6 near-duplicates; categories named by technique (Pilot / Motion / Aerial Classic).
  - Now 21 moves in Establish / Approach & Reveal / Pass & Track / Top-Down / Heli & FPV, all flown by flyMove with real limits (drone 15 m/s, climb 6 m/s, heli 55, FPV 32). They start at the camera's position and look (the aim eases in over ~1.5 s); only Tilt-Up Reveal and the top-down moves set their pitch at the start, as their descriptions say. Sizeable moves shrink to what the craft can fly in the shot; fixed-shape moves (Orbit 360, Flyover, Low Run) lengthen the shot up to 60 s, past that they fly faster than real. Each case prints a note in the status bar.
  - Merged: Operated Orbit -> Slow Arc, Reveal Over Obstacle + Rise Over Ridge -> Rise Over Obstacle, two FPV dives -> FPV Dive. Heli moves track tighter (the old laggy follow lost the subject at 170+ mm).
  - Measured at 60 m, 300 m, 2 km: every move starts 0 m from the camera; peak speeds within the craft limits (heli peaks 60-64 m/s from key smoothing); subject in frame 100% for subject-locked moves. Viewed: Flyover at 45% over the bridge deck, FPV at 62% plunging past the bridge.
  - Bug found and fixed (pilotMoves.ts): the baker could write two keys milliseconds apart at the end of a move; the smooth curves then swung the heading up to ~90° between samples (also in the old Pilot presets).
  - Not judged by the user. Note far-away full orbits: at 2 km Orbit 360 needs 262 m/s for 60 s, and the status says so.

_(nothing)_. Installed desktop build: 0.5.7. The repo is git (branch master) on GitHub at https://github.com/squidud/dclscape. Commit your work there.

## Export speed, rain, lightning reflection, mapped water (2026-12-08, built, not in a release)

- [ ] Export speed (user: a 10 s 4K clip took 2+ hours, then crashed). Measured in the sandbox (Chicago storm, UHD, 8 motion samples, RTX 3070):
  - Before: every frame took about 27 s, ending on the 25 s settle deadline. Two causes, both measured. (1) Traffic: `groundStatus.unplaced` counted every hidden car within 3.2 km, in frame or not (about 11,800), and heights were measured for only 10 ms per frame. Some cars can never be placed (no tile surface under the road), so every frame waited the full 25 s. (2) Tiles at the High preset (errorTarget 3) at 4K: the view needs 56k–87k tiles, the LRU holds 30k items / 3 GB (~6k loaded tiles at ~400 KB each), so the queue never drains (thrash).
  - Now: unplaced counts only cars in frame; the settle waits while placement makes progress. No fixed tile deadline any more (the old 120 s / 25 s limits cut every High render short: at detail 3 the tileset index alone streams for minutes); a minute with no tile arriving fails the export with a message.
  - Full detail in pieces (`src/render/pieceRender.ts`): when a view doesn't fit the 3 GB tile cache (cache full while refusing tiles) or one tile update takes >400 ms, the frame is drawn in pieces. A camera view offset per piece loads only that piece's tiles at the same detail per pixel (`setResolutionFromRenderer` uses the view size). Per piece only the scene, normal and lighting-mask passes run, at piece size, copied (blitFramebuffer) into full-frame storage per sub-frame; the composite copies storage into the composer instead of drawing, so all effects run once on the whole frame. Pieces quarter on overflow and persist across frames. Two extra tile cameras at the shutter's start/end poses cover motion blur. Focus moves once per frame (breathing changes the fov). Storage past ~2 GB splits sub-frames into batches.
  - Measured: HD whole vs 3×3 pieces differ less (mean 0.9/255) than two whole renders of the same frame (1.29); no error rise at piece borders. 4K detail 3 still (Chicago storm, 4 samples): 61 pieces, ~22 min, cold. Warm per-frame time on a moving shot not measured yet.
  - Also: tile update throttled to its cost (~10 µs per tile in view), downloads 128 at a time (75 → 220 tiles/s) but held to 8 while >400 tiles wait to parse, tile entry cap raised to 250k during export (the index alone passes 30k at detail 3), tile fade off. Tile queues and exporter waits run from a MessageChannel / worker timer during export: a hidden or minimised window gets no animation frames, which stalled tile loading completely.
  - The mid-render crash was not reproduced; cause unknown.
- [x] README screenshots retaken from the installed 0.6.6 build on the user's desktop, one scene each: workspace = London Shot 2 at dusk (2560×1368), right-click menu = elegy Chicago storm with Raindrops (900×710), aircraft placement = Golden Gate at golden hour (1412×798). Captured with GDI and mapped back to sRGB through a measured 17³ patch calibration (the monitor profile shifted saturated colours: pure red captured as 237,58,32; greys exact). The user's open project was changed for this (Raindrops on shot 1, Golden Gate + Golden Hour on Shot 2, unsaved); their saved elegy file is untouched.
- [x] Tile loading indicator (user: "there should be a loading indicator until it's loaded"). The old one was a 1–2 px line at the top of the view whose progress was 1 − (downloading + parsing)/40 (ignored queued tiles, sat at 0 on any big load). Now a "Loading 3D tiles · N left" pill in the HUD (stacked with the roads/traffic pill), bar against the peak pending count of the current load, hidden when nothing is downloading, parsing or queued. Checked in the sandbox: peak 648, counted down, gone the moment `tilesBusy()` went false.
- [x] Water looked smooth and mirror-like from altitude (user, Golden Gate at golden hour, 260 m up, vs an old aerial photo). Measured with debug shaders in the sandbox: 0% of the wind-wave energy was drawn anywhere in frame (a wave needed >= ~8 pixel footprints, the footprint stretched by 1/cos(incidence) in every direction; longest wind wave 13.5 m vs ~4 m footprint at the nearest water), and reflections of solid geometry were a perfect mirror (only the sky branch was roughened), so the bridge reflected as crisp hard-edged chunks. Fixed in WaterEffect: each wave is culled by the pixel footprint along its own direction of travel (ellipse support), at ~5 px per wavelength; 24 wave components (ratio 0.84) instead of 16 (0.74); longest waves spread ±46° instead of ±29°; the sky reflection's four jittered rays are rotated per pixel by an integer hash (interleaved gradient noise drew diagonal hatching once more rays were averaged, confirmed by freezing the rotation). Reflections of bridges, hills and buildings first averaged four rays spread by the unresolved slope; the user found them far too faded; one sharp ray along the drawn wave normal was not realistic either. Now a glossy reflection: four rays whose normals are tilted across the water surface by slopes drawn from the unresolved-slope Gaussian (per axis sigma = sqrt(unresolved/2)), stratified so some stay near the mirror direction. The faded version had put all four on a ring at ~2x the per-axis sigma, in an arbitrary tangent frame. Sandbox Golden Gate, reflection depth of the far hills ((open water - hill reflection)/(open water - hills), luminance): sharp 0.95, ring 0.63, Gaussian 0.71. The Wave height control scales the slope variance, so calmer water reflects more sharply. Not checked: whether the user finds 0.71 enough; the per-pixel speckle of four random rays in motion. Sandbox Golden Gate: wave texture to the far shore, soft broken bridge/hill reflections; Thames: no shimmer. Frame rate in the Thames view 27.7 (4 rays) / 29.6 (1 ray) / 31.7 (4 rays again) fps: within noise. Not checked: motion (whether the per-pixel speckle in the far glitter reads as fixed to the screen while the camera moves); the near ripples still look somewhat long-crested.
- [x] "Placing traffic on the roads 99%" pill never cleared: a road point with no tile surface under it (`hits.length === 0`) was skipped and never counted. Now, once tiles have all loaded, such a point counts as settled for the HUD (still retried; its car stays hidden). Sandbox London shot: 6065/6065, pill cleared (was stuck at 99%).
- [x] Lens dirt "Raindrops (animated)" (user): drops land on the front element, bead up for 3–10 s, big ones run down, then dry; three sizes on cell grids, drawn each frame from shot time into the same coverage/refraction texture as the still droplets (GlarePass `rainDropFrag`). Drop amount slider (shown for Raindrops) sets the share of drop cells in use, × rain (0.45 + 0.55·rain); dirt strength sets how strongly drops show. Checked at 15% (almost none) and 100% (glass covered). Seen in the sandbox on the elegy shot (drops change between frames 2 s apart). Running-down not checked frame by frame.
- [x] Lens dirt "Water droplets" invisible at max (user). Cause, from the shader: dirt only adds light scattered by bright highlights (`lit` in GlarePass), and the droplet preset was 70 faint discs (12% alpha) plus 30% of the dust. In a dim storm nothing lights it. Built: `dropletTexture()` (optics.ts) holds coverage + a refraction offset per pixel, and the glare composite shows a small flipped, softened view of the scene inside each drop. Seen in the sandbox at 200%: drops visible with flipped skyline inside. Not yet judged by the user.
- [x] Rain veil jumps/flickers as the camera moves, and haze vanishes near the end (user, elegy shot: Field Building, looking down from ~350 m, rain 1, fog 0.14). Measured in the sandbox with that shot, on unchanged code (shader patched in memory only for the tests):
  - Rain off: no wobble (mean frame-to-frame 2nd difference 0.23, 0 frames > 3 levels). Rain on: 1.32, veil alone 2.81 / 52 frames > 3.
  - Cause 1, veil position: PrecipPass `groundZ` = camera height − the raw AGL ray every frame. Over downtown the ray alternates between streets and roofs: groundZ jumped 113 ↔ 288 m (165→114, 143→196, 219→280…). Shafts are placed by height above that ground (wind lean `q = p.xy − windH·(time − (1200−h)/6.5)`, ~6.5 m/s wind), so each jump slides them sideways up to ~175 m. Ground held at 113: 52 → 27 frames > 3.
  - Cause 2, veil brightness: its light comes from ~7 single pixels at fixed screen spots, plus a sky/ground switch on 3 of them (`tap`, `skyDome`). Light from 5×5 patches without the switch: 2 frames > 3; with the ground also fixed: 0 (mean 0.35, near rain-off).
  - Cause 3, haze: the fog deck sits on `stableGround`, the FIRST AGL sample in each 700 m cell. In this shot the first cell's first sample was a roof (279 m): deck at 249 m for ~9 s, then the next cell's was a street and the deck glided down to 134 m over ~5 s.
  - Fixed: `stableGround` keeps each 700 m cell's LOWEST reading, and a reading that sets or lowers it by > 40 m counts only once 4 readings from camera positions ≥ 25 m apart agree (a tile-gap ray read −408 m here; single roofs rarely confirm, the street recurs). Fog and rain share one smoothed ground (Effects). Veil light = 16×9 frame average (sky pixels in the upper half, else 3× the frame mean, blended by sky fraction), eased over 0.2 s of scene time.
  - Measured after (same shot, lightning off): mean 0.27 (rain off 0.23, before 1.32), 0 frames > 3 levels (before 9), ground 113 m throughout on a second pass; cold start settles from 168 to 113 within ~6 s, gliding. No late haze drop.
- [ ] DOF (user: near and far equally sharp at T2.8). The CoC shader was checked against the thin-lens formula (focus 15 m, 25 mm, T3.5: 0.17 px measured, 0.16 px expected at 682 px). The user's shot was focused at 69 m, beyond the hyperfocal distance (~10–15 m for 32 mm), so everything from ~14 m was sharp: the HUD said DOF 14 m–∞. No bug found. In Auto exposure the T-stop is the program's, not the slider's.
- [ ] Rain (user: few drops at max rain, and gone at some angles). Each drawn drop now stands for up to 10 real ones (heavy rain ~600/m³; we draw ~40/m³ near the lens). Unresolved streaks keep 35% instead of fading to 0. Drops took their light from fixed top-of-frame taps, so looking down they took the ground's colour. Now real sky pixels are used when there are any, else the dome is estimated at 3× the surrounding ground. Checked in the sandbox: max rain level and straight down.
- [ ] Lightning reflection (user: looked wrong, then broken). The bolts were composited before the live water, whose sky lookup smeared the 4e5 cd/m² channel into a blob away from the strike. Now `LightningPass.boltsPass` composites after the water, and the channel draws its own reflection mirrored about the strike's ground plane. It shows only on water pixels, is hidden per vertex where the real channel is hidden (shore), and is broken into shimmering glints with Fresnel. The user approved the look.
- [ ] Double-click a slider resets it: keyframable params to `DEFAULT_VALUES` (not camera position or aim), look, shake and splat sliders, flock size. One undo step.
- [ ] Mapped water (user: no live water in London). The water mask was colour-only (dark blue/teal), and the Thames is brown. The OSM query now also fetches water areas (`natural=water` with a water=* kind list, riverbank, reservoir/basin ways; not lake relations: Lake Michigan's geometry is MBs) and whether a coastline is within ~6.6 km. They are even-odd filled into `StreetLightMap.waterMap` (r any, g river, b still, a harbour) with bridge decks cut out. The mask accepts mapped water that is flat and not bright. OSM cache key is now v3, so existing caches download again. Checked in the sandbox: the Thames at the London Eye gets live water.
- [ ] Waves per kind of water (user): fetch-limited peak wavelength and slope by kind. Pond/lake way ~1 m ripples, river ~3.5 m chop, harbour ~5 m, unmapped open water a 16 m wind sea, or ocean (coastline near) up to 60 m plus three long swell trains (140/95/65 m). River and pond looks checked in London. Ocean swell not checked visually (built, not verified).
- [ ] OSM servers today: overpass.private.coffee returns a "no database" HTML page, kumi likewise, mail.ru 504s; overpass-api.de works again (its ban lifted). overpass-api.de is first again, and a ban now rests a server 1 day instead of 30.

## Context menus and Settings (2026-12-08, branch feat/context-menus-settings)

- [ ] Right-click menus everywhere (user: professional desktop behaviour). One component, `src/ui/ContextMenu.tsx` (`openContextMenu(e, items)`): Lucide icons, separators, disabled items, shortcut hints, check marks, one level of submenus; arrows/Home/End/Enter/letter keys, Right/Left for submenus, Esc or a click elsewhere closes; clamped inside the window. The webview's own menu is suppressed app-wide except in text fields (they keep cut/copy/paste). Menu contents live in `src/ui/menus.tsx`.
  - Timeline keys and summary diamonds: go to, Interpolation ▸, copy / paste at playhead / duplicate at playhead, select track / column, show in curves, delete. Lanes: add key here, paste here, move playhead. Track names: select all, curves, interpolation, clear track. Curves view too. Ctrl+C / Ctrl+V copy and paste keys (paste lands at the playhead).
  - Viewport: place flock / aircraft here (one step, `placeLifeAt`), focus here, move AF point, set subject here, key camera, return to timeline camera, orbit/FPV, preview quality ▸, hide markers. A right-drag (orbit pan) or a locked pointer doesn't open it.
  - Placed-item cards: Move, Duplicate (offset beside the original), Overhead at playhead (aircraft), Remove. Preset tiles: Apply, Apply in a new shot. Location tiles: Go here, Go here in a new shot. Shot rows and Batch Render rows in Project & Shots. The flight path editor's own menu now uses the shared component.
  - Every project edit goes through the store (new `patchKeys`, `insertKeys`: one undo step each). Timeline's interpolation select is now one undo step for many keys (was one per key).
  - Sandbox: all of the above checked, incl. keyboard navigation, submenu, undo of each edit, confirm, and clamping. Not checked in the desktop app or with real tiles (Focus here / Set subject here need tiles under the cursor).
- [ ] App Settings (gear in the top bar, Ctrl+,): `src/state/settings.ts`, its own localStorage slot (`dclscape-settings`, sandbox `-sandbox`), never in a project. UI scale (desktop: webview zoom, needs the new `core:webview:allow-set-webview-zoom` capability, so a rebuild; browser: CSS zoom), units, preview quality on start, confirm before deleting (placed items, shots, whole tracks; themed confirm in `src/ui/confirm.tsx`), new-project fps / duration / resolution (via `defaultProject()`), autosave to the project file every N min (desktop, only once saved to a file; `src/state/autosave.ts`), check for updates on start + Check now. Map access: masked Google key / Cesium ion token fields that edit the project source (no undo step; Save still strips them).
  - Imperial units only cover the HUD AGL, focus/subject status and the placement markers. Sliders, the flight path readout and inspector still show metres.
  - Not checked in the desktop app: UI scale via webview zoom, autosave, Check now.

## Passenger trains on real lines (2026-12-08)

- [ ] Commuter rail (Metra, S-Bahn, RER, JR …) was already drawn by GroundTraffic (Transit slider, consists from `consist()` in src/sim/ground.ts), but a main line only counted as passenger if a station node lay within 40 m of that chain. Around the Chicago Loop that left 83 of 123 km of main line as freight, so Metra approach tracks ran 100-car freights. Now each rail chain takes length-weighted votes from its OSM ways:
  - `railway:traffic_mode` passenger/mixed (or `passenger=*`) means passenger; freight, `usage=industrial` or `passenger=no` means freight; untagged falls back to the station test. Chicago: 107 km passenger, 7 km freight, 71 km 'L'.
  - `railway:preferred_direction` sets the running direction where mapped (else the double-track side heuristic).
  - `maxspeed` caps the line speed (slow terminal approaches).
  - Electrified Americas lines (Metra Electric, South Shore) run as 4–8 car bilevel EMUs without a locomotive.
  - Sandbox (Chicago, cached OSM, real tiles): ME bilevels run, brake for stops and follow the curve with lit window bands. Not checked: the user's own Chicago project, or a European city's tagging.
  - Mixed lines carry no freight now. Running freight in the passenger headway gaps would bring it back without trains overlapping.
  - Many approach chains are short (<800 m, split at junctions) and get no trains. Joining across crossovers, or letting a train hand over to the next chain, would fill the throat tracks near Union Station and Ogilvie.

## 0.5.8 (2026-12-08)

- [ ] Snow cover (user request): new keyframable "Snow Cover" (Time & Weather; the falling-snow slider is now "Snowfall").
  - SnowEffect.ts whitens the tiles' albedo before the aerial perspective, so the snow is lit, shadowed and hazed like the rest of the scene.
  - It settles on upward-facing surfaces, holds on steeper slopes as the amount rises, and breaks up in world-anchored patches: about half coverage at 15%, complete from about 50%. A dusting is semi-transparent.
  - Excluded:
    - mapped roads, at street level: a new all-roads carriageway mask, `StreetLightMap.roadMask`, plowed and wet-darkened;
    - live water;
    - non-tile objects, via the takram lighting mask (tiles = 1).
  - Canopy holds about half.
  - Sandbox (test plane, no tiles or roads): coverage, dusting and bare walls look right.
  - Real tiles (Chicago Loop, 70%): roofs and sidewalks covered; streets stay clear and dark-wet with cars on them. Verified.
- [ ] Heavy rain looked flat / "two dimensional" (user). Particles covered only about 50 m around the camera, then a uniform haze.
  - PrecipPass now raymarches a world-anchored rain volume from 50 m to 4 km (14 steps): denser in shafts (700/260 m noise) that drift and lean with the wind, plus falling sheets resolved up close, fading above about 1 km.
  - Half of rain's uniform cloud-haze term moved into it.
  - Sandbox (boxes, no tiles): depth build-up works.
  - Real tiles (Chicago, 90% rain, 95% cover): the volume read as bright blue-white fog, like a blizzard. Its radiance (a tap of the frame's top, usually sky) is now desaturated 65% and dimmed to 0.6 (big drops scatter neutrally, lit by the grey cloud base). Now grey, with buildings fading by depth. Shafts aren't distinct at this angle; judge on a low-angle shot (built, not verified).
  - Pale paths and plazas in Grant Park read as white patches under heavy rain. That's the tile content once contrast flattens, not snow or a pass (checked by disabling passes).
  - Note: at very fast shutters (1/10000) the near drops are hidden as unresolved specks by design.
- [ ] Lightning (user): new keyframable "Lightning" rate (LightningPass, before the water and pre-exposure, in scene units).
  - Strikes are deterministic from timeline time and trafficSeed (1 s slots), up to ~30/min. 40% are cloud-to-ground: a branching channel fixed in the world, 1.5–11.5 km away, 60% of them toward the view, depth-tested. The rest flash inside the clouds.
  - 3–5 return strokes per flash.
  - Each flash lights the scene: about 4 lux at 5 km, using the unlit albedo that WaterMaskPass now stores in g,b,a (sqrt-encoded), weighted toward roofs. The cloud base glows about 60 cd/m² at 5 km.
  - Sandbox at night: bolt, branches, glow and flash verified. Real tiles (Chicago dusk storm, manual exposure): flashes light the whole city grey-white through the rain and a bolt shows behind a tower. Verified; brightness looks plausible.
  - Known: a strike is placed relative to the camera when it is first evaluated (scrubbing into the middle of a strike can place it slightly differently).
- [ ] Flight path editor (user: "should be a functional fully featured editor like curves and dopesheet"). FlightPath.tsx is now plan view + altitude profile + inspector column:
  - Camera keys (lon/lat/alt columns) are draggable points on the OSM map (Shift mid-drag locks an axis); click / Shift/Ctrl+click / marquee select; selection is `ui.selectedKeys`, shared with the dopesheet and curves. Every drag or field edit is one undo step.
  - Double-click the map (or right-click → Key camera here) keys the full camera pose at the playhead at that spot. Delete, Ctrl+Z and the transport's interp menu work as in the timeline.
  - Heading handle on selected keys (free aim; Shift = 15° steps); aim lines to the target in target mode; the Target marker is draggable (keys tLon/tLat at the playhead when they're animated).
  - Altitude profile (distance along path, or time for a pure vertical move): drag keys up/down (Shift = fine), ground profile from `groundAlt` when tiles are loaded, AGL readout.
  - Inspector: time (retime), lat, lon, alt, heading, tilt, ease; with nothing selected, path stats. Right-click menu: go to key, interpolation, frame, delete.
  - Wheel zoom at cursor, middle/Alt-drag pan, F frame selected, A frame all, L follow camera, Ctrl+A select all, Esc deselect (pane-local keys when the pane has focus). Click/drag on the path or camera marker scrubs. Second ticks along the path show speed; FOV wedge at the camera; OSM attribution shown.
  - Checked in the sandbox (no tiles): drag + undo, add, alt drag, inspector edit, delete/undo, heading, interp menu, scrub, selection sync. Real tiles: double-click keys, smooth path, ground profile and inspector work. Not checked on the user's own shots.
  - At 1600 px wide the timeline toolbar (Dopesheet / Curves / Flight Path) overflows to the right; clicking the tab scrolls the timeline sideways. Check at the user's window size.
  - No per-key tangent/bezier handles: the curves editor has none either (only interpolation modes). Add them to both if the user wants them.
- [ ] Hand-placed bird flocks and aircraft (user). Reworked after the user found it "so hard to tell where I'm placing things":
  - Simulation › "Placed Birds & Aircraft" section: Place flock / Place aircraft. Each item gets a card with a numbered badge, type, Move, Remove, Height; aircraft also get Heading and "Overhead at". Hovering a card highlights its marker. The eye button in the header shows or hides markers.
  - Live preview under the cursor (src/ui/lifePlacement.ts plus LifeMarkers.tsx, a DOM/SVG overlay, never rendered or exported): ground dot, dashed stem to flight height, the flock's circling ring or the aircraft's track with a direction chevron. Label: type, height above ground (notes rooftop clearance), distance and what a click does.
  - Birds: placed over the surface under the cursor at the species' height, lifted clear of the roofs within the 170 m they circle over.
  - Aircraft: placed on the clicked line of sight where it reaches the type's height, so the plane is exactly where you clicked. Looking down from below that height, it goes halfway to the clicked point and says "look higher to place it higher". Click and drag sets the direction of flight.
  - Scroll wheel while placing sets height. Shift-click places several. Move re-places an existing item. Esc cancels. The placement click never starts fly mode.
  - Markers hide during playback. Placed items persist in the project (`placedLife`).
  - 0.6.1, after the user's Grand Canyon shot ("placed a flock and a plane, neither visible; the plane isn't following the heading"):
    - Placed aircraft fly dead straight along their heading. The old meander drifted up to 120 m sideways with the nose ±7°, which looked off-heading.
    - Markers sit on where the item is now (flock centroid, aircraft along its track), not just where it was placed. The aircraft's overhead spot is a hollow ring; when the plane is out of frame the label says when it passes overhead.
    - A line-of-sight check against the tiles draws the marker faint with an amber mountain glyph when a ridge or building hides the item (the user found the text "behind terrain from here" too wordy). Items under 4 px say "tiny from here".
    - Placed flocks have a Flock size slider (1 to a per-species max, log scale; defaults to the species' typical size). Placed flocks circle a tighter loop (half the scattered radius).
    - Not yet tested: a placed item in a shot where it should be clearly visible, in the user's real project.
  - 0.6.2: changing a placed item's species or aircraft type keeps its height (the user found the reset annoying); flock size is kept, clamped to the new species' max.
- [ ] OpenStreetMap road data (0.6.5): overpass-api.de permanently banned this machine's IP (2026-12-08) and maps.mail.ru was timing out, so roads, traffic and city lights failed. src/sim/ground.ts now tries overpass.private.coffee first, then overpass-api.de, mail.ru and overpass.kumi.systems (kumi's database was broken on 2026-12-08). A JSON "banned" reply rests that server for 30 days, and rest times persist in localStorage (`dclscape-osm-rest`) so relaunches don't re-ask busy servers. Verified in the sandbox: Chicago loaded 59 km of road and 6,284 cars. The ban came from query volume during testing; watch for the same on private.coffee (data is ~5 months old there).
- [ ] Frame guides (0.6.4): the user said they were too thin to see. Thirds, centre cross and safe areas are now solid/dashed 2 px lines with a faint dark outline, readable on sky and ground.
- [ ] Undo (0.6.2). Ctrl+Z/Ctrl+Shift+Z/Ctrl+Y were ignored whenever a slider or dropdown had focus (i.e. right after using one). They now work everywhere except text fields. A slider drag is one undo step (`beginGesture` in store.ts), not one per tick.
- [ ] Aircraft models rebuilt (0.6.2, src/render/aircraftModels.ts; the user said they "look pretty bad"). Lofted fuselages, NACA-section wings and tails with taper/sweep/dihedral.
  - Airliner: narrow-body twinjet with nacelles on pylons, winglets, cabin window band and flight-deck windows. "Approach" is the same with gear down.
  - Light: high-wing single with struts, fixed gear, spinner and prop.
  - Helicopter: pod, cowling, tail boom, fins, skids and a three-blade rotor.
  - Checked close up in a lit test render. Not yet seen in a real shot.
  - Windows are vertex-painted, so they're soft-edged up close.
  - Real tiles (Chicago lakefront): preview, flock ring, aircraft track, drag-to-aim (heading follows the drag) and markers all work. Not checked: Move, and the wheel at the user's window size.
  - Earlier real-tile fixes still apply: rooftop clearance, ignoreClickUntil, stableGround plausibility.
- [ ] Explanatory hint paragraphs removed (user: "unnecessary"): sky life, road traffic, clouds, flare, fly controls, water, sources, splats, capture, export and presets text. Kept: live readouts (sensor, focus/DoF, sun elevation, AGL, road stats), errors, the LUT note, "Needs a Google Cloud API key with the Map Tiles API enabled", and the map-credit copy box. Row tooltips are unchanged.
- [ ] New logo and app icon (user: match the new look): a graphite tile with off-white viewfinder corners framing a ridge line and sun, plus a red tally dot (public/favicon.svg; `npx tauri icon public/favicon.svg` generated src-tauri/icons, with the android/ios outputs removed). Windows may show the old desktop shortcut icon until its icon cache refreshes.
- [ ] Type-checking: `npx tsc --noEmit -p .` checks nothing, because tsconfig.json only holds project references. Use `npx tsc --noEmit -p tsconfig.app.json`.

## 0.5.7 (2026-12-08)

- [x] The viewer opens in first-person (FPV) mode by default (user); Orbit set-up is one click away.
- [ ] Traffic placement indicator. In the user's Chicago shot (dusk, Lake Shore Drive), distant cars floated while settling and nothing on screen said so.
  - The HUD's progress now counts road points in frame within car range (3.2 km), not within 1.5 km, and shows until all are placed (no 97% cutoff): "Placing traffic on the roads".
  - A new "Settling traffic" note shows while re-measured road heights in view move by more than 2.5 m (finer tiles arrived), until 1.5 s after the last move (`groundStatus.refining`). Sampling runs at the fast budget meanwhile.
  - Exports also wait up to 4 s per frame for settling.
  - Real tiles (Chicago Loop): "Roads loaded · waiting for 3D tiles", then "Placing traffic on the roads" with a progress bar counting up. Verified. Sampling pauses while the window is hidden (no frames).
  - Decided (user, 2026-12-08): keep the indicator only. Don't hide cars while their road height settles.

## 0.5.6 (2026-12-08)

- [ ] ENG news camera is now a 2009 HD 1080i 2/3" 3-CCD body, not SD tape. The user said the SD version looked like VHS and asked for the combing back. Tape (medium 2) stays progressive SD; the user is happy with it.
  - Effects.tsx: fieldLines 1080 (480 for SD outputs).
  - CameraPass: 1440-wide luma, 4:2:0 chroma, +8% saturation, cored detail correction (edge outlines), fine per-field CCD noise, and CCD vertical smear from far-overexposed sources (a light streak, capped well below white).
  - bodies: sensor 9.6×5.4 mm (16:9). The lookEng preset is now "2009 HD News Helicopter" at HD.
  - Sandbox chart: moving edges comb, static ones stay whole, no shader errors.
  - Judge on real footage (built, not verified).
- [ ] Lit windows were too large (user). CityLights now uses real facade sizes:
  - Office: 1.2–1.8 m module, glass about 0.9–1.4 × 1.8 m.
  - Residential: about 0.8–1.3 × 1.4 m.
  - Distant facades average about 25% (office) / 40% (residential) dimmer, because less of each wall is glass.
  - Needs real tiles at night (built, not verified).
- [x] Top bar: removed the Splats button (the left panel's Splats tab stays); the version (from package.json via `__APP_VERSION__`) shows next to the name.
- [ ] Faster cloud renders (user picked options 1 and 2):
  - Render dialog "Clouds: As preview / Ultra", default As preview, saved with the shot settings. Ultra was always on before.
  - Tile-settling renders skip the cloud raymarch (Effects patches `clouds.update` while `runtime.exportSettling`). The warm-up renders that come after still re-converge the clouds' temporal history.
  - Sandbox UHD, 4 frames, overcast, no tiles: 6.9 s before → 4.8 s now (5.6 s with Ultra). Saves more when tiles are streaming, because settling then takes many renders.
  - Not yet compared: As preview vs Ultra quality on a real cloudy shot.
  - Still open (user declined for now): sharing one cloud render across motion-blur sub-frames.

## 0.5.5 fixes (2026-12-08, user's Chicago Loop shot)

- [ ] Floating traffic: 38 of 38 in-frame cars were >3 m above the tiles (only 284 of 4,060 nearby road heights measured; the rest used guessed heights).
  - GroundTraffic hides cars and trains whose road points aren't ray-measured yet (`pathPoint` returns whether both ends are sampled).
  - Height sampling now goes visible-first and re-sorts when the camera moves 350 m or turns.
  - The exporter waits ("Placing traffic") until `groundStatus.unplaced` is 0, so cars don't pop in mid-render.
  - Needs real tiles: check the user's shot at 00:00:04:21 (built, not verified).
- [ ] Render length follows the shot: the export dialog and render queue use the full duration unless the user trims the range (`customRange`). Sandbox: saved 0–6 s on a 14 s shot opened as 14.0 s.
- [ ] Live water false positives (WaterEffect.ts): stricter mask (relative blueness, flatter normals), and a pixel only counts as water if water at the same level extends about 48 m around it in several directions. Compiles; not checked on real tiles (rivers between towers, blue roofs) (built, not verified).
- [ ] Tape camcorder and ENG news camera looked noisy and unlike real tape:
  - The 60i field weave combed every moving frame. These bodies now render progressive, as footage looks transferred today (Effects.tsx `fieldLines = 0`).
  - CameraPass simulates SD video softness instead: about 340 effective lines, luma bandwidth 330 (composite) / 470 (component ENG) samples across, composite chroma smear with a slight offset, and a TBC-free line wobble on composite only.
  - Sensor grain is replaced by faint band-limited streak noise, mostly in shadows and rising with ISO.
  - Test chart, base ISO: noise SD 0.8 (tape) / 0.5 (ENG) vs 5.4 for the digital S35 body; edges softer in that order. Judge it on real footage (built, not verified).
- [x] Motion presets start at the live camera (superseded by the preset rewrite under In progress).

## 0.5.4: photorealism pass (2026-12-07)

- [ ] Cast sun shadows (src/render/SunShadows.ts + the aerial-perspective patch in atmospherePatch.ts): tiles drawn from the sun into two distance maps (near/wide, one 4096×2048 R32F atlas) centred on the ground under the line of sight; direct sun × visibility, sky light untouched; slope-scaled bias. Near shadow camera is registered with the tiles renderer (512²) so casters just off-frame load. City lights now run in their own EffectPass (the merged AP shader hit 16 texture units). Checked against the user's Chicago shot with real tiles (golden hour: diagonal tower shadows, street canyons). Costs two extra tile renders per frame (wide map every 3rd): check fps on the user's RTX 3070. Debug: `__dclShadows.uniforms.dclShadowDebug.value = 1` in dev.
- [ ] Live water (src/render/WaterEffect.ts): mask from unlit tile colours (flat, upward, dark blue/teal), then waves + Fresnel reflection (SSR for buildings, on-screen sky otherwise, rough-blurred) + GGX glint masked by the shadow maps. Simulation → Water: Live water, Wave height/direction/speed (keyframable; speed ramps are not integrated, only constant speeds stay smooth). Checked on Lake Michigan from 420 m (sky sheen, glitter path at sunrise). Not checked: rivers between buildings (SSR reflections of towers), night (city light reflections), blue roofs falsely detected, the Windows GPU.
- [ ] Not done yet: traffic model realism (Overpass was down all session, so no cars could be rendered), lens review found nothing major.
- Chase view and the procedural drone/heli models (RigModel.tsx, rigs' `model` field) were removed at the user's request.

## 0.5.3 fixes

- [ ] City lights looked far too dense (user's Chicago dusk shot, 2026-12-07: towers read as evenly speckled white blocks). CityLights.ts windows now: per-building activity r4²·2.2 (~20% of blocks near dark), lights by floor (a floor is in use, 80% of windows lit, or dark, 4%; distant clusters vary by floors spanned), evening occupancy 0.35 → 0.25, office windows smaller (0.4×0.3 half-size) and 20 instead of 25 cd/m², no extra boost on dark glass. Average office facade ~3.9 → ~1.1 cd/m². Shader compiles and runs in the sandbox at night; not seen on real tiles (built, not verified). Check the user's shot.
- [ ] HUD: the loading strip ("Fitting traffic to terrain") sat at the top centre and covered the lens readout; moved below the top row (index.css .hud-load top 42px) (built, not verified).

## 0.5.0 fixes

- [ ] Compare a representative live-tile shot with the 2026-12-07 Windows WebView2 sandbox baseline (RTX 3070/D3D11, UHD High, 24 fps MP4). Four frames took 10.0–10.6 s. The main cloud draw used 7.68 s of GPU time in a 10.23 s export. Each frame advanced the renderer 15 times even with no tiles: 3 settling, 4 warm-up/metering, 8 shutter samples. Profile any quality-preserving change against the same shot.

- [ ] Project files like a desktop app (src/state/projectFile.ts). The user's complaint: Save made a new JSON every time; Ctrl+S did nothing. Now:
  - Save (Ctrl+S) overwrites the project's file. Its path is persisted in the store (`filePath`), so this holds across restarts. Only the first save asks where to save.
  - Save As (Ctrl+Shift+S), Open (Ctrl+O, native dialog plus the Rust `read_file`), New (Ctrl+N).
  - Open, New, Recent and closing the window ask Save / Don't Save / Cancel when there are unsaved changes.
  - The window title shows the file name, with `*` when unsaved. The Recent list stores file paths; old text entries still open.
  - `write_file` now writes `.part` and then renames, so a failed save can't truncate the existing project.
  - Portable `.dclscape` archives open as a copy: Save asks for a new .json file.
  - New capabilities: dialog:allow-message, core:window:allow-set-title, core:window:allow-destroy.
  - Browser sandbox: shortcuts, title and the unsaved-changes prompt checked. In installed 0.5.0: the window title follows the project, and the window closes normally with nothing unsaved. The save and open dialogs, silent overwrite and the unsaved-changes close prompt are not yet checked (built, not verified).

- [ ] OpenStreetMap requests (2026-12-07). overpass-api.de was answering "at capacity" (HTTP 502) for everyone, and the app retried every 60 s forever, hitting both servers each time. Changes:
  - ground.ts `fetchNetwork` sorts errors into OsmError kinds (busy, rate, offline, other) and reads Retry-After.
  - A server that reports busy or rate-limited rests at least 2 minutes, and the other server is asked first.
  - The cache is keyed by area centre (v2), and any saved area within 1 km is reused; old v1 entries are still read.
  - GroundTraffic backs off 1, 2, 4… up to 15 minutes, or longer if a server asks.
  - The HUD chip says which kind of error it is and when it will retry.
  - Checked in the sandbox with a mocked fetch: busy servers skipped, nearby and old cache hits with zero requests, Retry-After honoured. The HUD wording hasn't been seen on screen (built, not verified).

## 0.4.9 fixes

- [ ] Renderer crash, 2026-12-07 09:03, STATUS_ACCESS_VIOLATION, in the installed 0.4.8 app.
  - The fault is inside WebView2's own msedge.dll (runtime 158.0.4370.61): a read from 0xffffffffffffffff on the renderer main thread.
  - The dump is at %LOCALAPPDATA%\com.dclscape.app\EBWebView\Crashpad
eports!e958ca-….dmp.
  - The app window survived, but the page died; nothing reloads it.
  - Added in lib.rs: `reload_on_renderer_crash` hooks ProcessFailed and reloads on RENDER_PROCESS_EXITED, at most 3 times a minute (webview2-com 0.39 / windows 0.62, Windows only). Verified in the installed 0.4.9: ending the renderer process brought a new one up and the window kept responding.
  - Still open: why it crashed (GPU or memory pressure?). The PC also logged GPU hang (LiveKernelEvent 141) and bugcheck 124 reports at 08:34–08:40.
- [ ] Building window lights jumped mid-shot (user's Miami dusk shot, 14–16 s). Two causes fixed in CityLights.ts:
  - The window pattern was anchored to the camera's ECEF position mod 65,536 m, so every window jumped when the camera crossed one of those boundaries. It is now anchored to map ENU plus `patOff`, an offset to a fixed 0.1° geographic cell. It stays put across network reloads too.
  - Window rows now count in absolute ellipsoidal height, not from the ground grid. Ground-grid refinements (more road heights sampled) ease in over about 1 s (`easeGround`) instead of snapping.
  - Shader compiles in the sandbox. Not visually checked: it needs real tiles. Check the user's shot at 14–16 s (built, not verified).
- [ ] Flight path pane (FlightPath.tsx):
  - camera marker with a time label; the flown part of the path drawn solid
  - OSM roads, rail and stations drawn behind the path (from `cityNet.net`, polled every 1 s); Target marker; scale bar; minimum 160 m span
  - The user didn't want a separate time bar there: the playhead is instead a marker on the timeline ruler above (`.ruler-head`, shown in every view). Seen in the sandbox with real roads loaded (built, not verified by the user).
- [ ] Dusk "staircase" lines over water/flat ground: the cause was DofPass, not the atmosphere. Where a 16 px tile's near-blur radius crossed 0.75 px, the near-field gather switched on (colour, α≈0.66) next to transparent black; the bilinear upsample of that non-premultiplied buffer darkened every such tile edge by ~15%. Unlit has no DoF, hence "absent in Unlit". Fixed in DofPass.ts: near field stored premultiplied (composite does `col*(1−a)+near`) and each source's coverage ramps in with its own CoC (smoothstep 0.75–2 px). Sandbox (dusk, flat test plane, 12.3 mm T2.8 focus 156 m): 280 seam pixels → 0; strong near blur (CoC −18 px) unchanged (0.04% mean diff). Check the user's Miami dusk shot in the desktop build (built, not verified).
- [ ] atmospherePatch.ts also patches the raw GetSkyRadianceToPoint (KEEP/OVERRIDE): for ground-hitting rays below 2–5 km camera altitude, in-scatter = S(camera)·(1−T(d))/(1−T(ground)) instead of S(cam)−T·S(point). Removes concentric haze rings on flat water at dusk (sandbox: ~10k ring-edge pixels without it, 0 with it). After changing atmospherePatch.ts, delete node_modules/.vite and restart the dev server. Check it in the desktop build (built, not verified).

## 0.4.8 fixes

- [ ] Splats from photos: the scan tools now install themselves (src-tauri/src/tool_install.rs, Splats → Create Splat → Install scan tools; Create scan also installs missing tools first). Windows: COLMAP 4.2.1 (CUDA build when nvidia-smi exists, else nocuda), Brush v0.3.0 and FFmpeg n8.1 (BtbN) zips, fetched with system curl, unpacked with system tar into the tools folder. macOS: COLMAP and FFmpeg via Homebrew (an Install Homebrew button opens Terminal with the official installer), Brush from its aarch64 release; Intel Macs have no Brush download. Checked on the Mac: Brush downloaded, unpacked and runs, panel shows all three. The Windows path compiles only in CI and hasn't been run (built, not verified). Still needed: a first real scan from the user's photos; COLMAP still runs with use_gpu 0.
- [ ] Batch Render labelled shots without saved export settings "PNG sequence" and rendered them as 8-bit PNG frames, unlike the Export dialog (MP4). Unsaved shots now render as MP4 (PNG if H.264 can't encode that size), labelled "MP4 · default" with a hint; saved ones show their format name.

## 0.4.7 fixes (verified in the sandbox, check in the user's shots)

- [ ] Staircase of dark dashes over water (worse in rain/overcast, seen everywhere at a low angle): Google tiles hang ~1 m vertical "skirts" from every tile and mesh edge, and water patches meet with plumb risers. Their normals are horizontal, so the atmosphere's sun lighting shaded them like walls. World.tsx `fixSkirtNormals` gives short plumb faces (free-hanging < 3 m, or any riser < 1.5 m) and UV-degenerate faces the surface normal. Port view: 468 dark-line pixels down to 5; ship hull and towers unchanged. Low garden walls (< 1.5 m) now shade like the ground beside them; watch for that.
- [ ] Skyline "ghosting" (dotted orange halo around towers at dusk): takram clouds' temporal upscale (1 of 16 pixels per frame, then reprojection). Clouds now render at full resolution without temporal upscaling (Effects.tsx). Check fps with heavy cloud on the user's GPU.
- [ ] Skyline and port unlit at night: the built-up factor was one number for the whole network, taken at its centre (0.05 at the port). CityLights now builds a local urban density grid (`urbanGrid`, 96 cells over ±3 km) and uses the 90th percentile beyond the map. Glass towers were also masked as water; the water mask now needs a near-flat surface. Distant windows are mottled per block instead of a flat glow; window luminance lowered (×8 / ×25). Port container yards stay dark (service roads aren't fetched).
- [ ] Floating cars and cars rising into the sky: road heights took the first ray hit (ships, cranes, canopy, overpasses). Now the last hit (photogrammetry is a shell), first hit only on bridges. Not checked against the original shot.
- [ ] HUD loading chip (top centre): "Loading roads & city lights" during the OSM fetch, "New area" while waiting, the error with retry, "Roads loaded · waiting for 3D tiles", then "Fitting traffic to terrain NN%" for road heights within 1.5 km. Height sampling runs at 8 ms/frame until the nearby roads are done, then 3 ms.

## 0.4.6 fixes (verified in the sandbox, check in the user's shots)

- [ ] Speckled "lights" on cloud edges and the horizon in daylight: takram's AerialPerspectiveEffect initialises cosSunAngularRadius to the radius (0.0047), not its cosine, so the sun-disc branch ran for half the sky and broke on screen derivatives. Effects.tsx re-sets `sunAngularRadius` to fix the uniform. Hot pixels went from ~1150 to 0. Check takram upgrades in case they fix it upstream.
- [ ] Night window lights slid and flickered: they were measured from the camera's live AGL ray. CityLights now uses a world-fixed ground grid built from the sampled road heights (`groundMap`). A 20 m AGL jump changed 80k lit pixels before, 0 after.
- [ ] Ground fog, birds, aircraft and unsampled road heights used the same live AGL: now `src/lib/stableGround.ts` (first sample per 700 m cell). The fog deck glides to a new cell's ground.
- [ ] Tile cache raised from 0.3–0.4 GB to 2–3 GB (World.tsx), so tiles behind the camera stay loaded. Check memory on lower-end GPUs (user has an 8 GB RTX 3070).
- [ ] Autofocus and click/F-key focus now read the rendered depth (`runtime.pickDistance`, DofPass.distanceAt), so birds, aircraft, cars and splats are focusable. Before, the ray only hit tiles and focused behind the bird.
- [ ] Tilt-shift lenses (17/24/45/90/135, "Tilt-Shift" filter in the library). Values lensTilt, lensShift, tsRotate are keyframable. Shift = off-axis projection, tilt = Scheimpflug focal plane per pixel in the DoF CoC. Not exposed in the lens editor yet; no lens-model graphic for the tilt.
- [ ] Traffic sim speed: groundSpeed and airSpeed (keyframable, integrated so ramps don't teleport) in the Simulation tab. Check a timelapse export.
- [ ] The road network now loads around the camera when the subject is more than 2 km away (it used to load midway, where neither could see it).

## Night, dusk and city lights (0.4.5)

- [ ] City lights now work anywhere (src/render/CityLights.ts). Street pools come from OSM roads (`lit` tag; untagged roads only lit in built-up areas), window lights only on walls in the 65 m built-up strip beside roads, water masked out. The OSM network loads at night even with traffic off. Verified in the sandbox: Miami, Paris, Yosemite (dark). Check on the user's real shots and in small towns and suburbs.
- [ ] Dusk artifacts (staircase over water, bars, blown frame): the root cause was the sun disc drawing below the horizon wherever tiles had gaps. AerialPerspective `sun` is now off below the horizon dip (Effects.tsx). Verified at the Miami port at -8.7°. Check in a Cinema S35 export.
- [ ] Night metering protects highlights (MeterPass: the 98th-percentile cell sits ≤ ~3 EV over grey below ~3 cd/m²), plus a night key bias in exposure.ts. Miami night went from ISO 25600 to ~3800. Judge it on more scenes.
- [ ] Grey half-frame veil with headlights: fixed by tent-filtering the glare halo's coarse mips (GlarePass) and a distance-based depth lift for vehicles, so the takram lighting mask doesn't leak tile albedo (GroundTraffic `depthLift`). Verified in the sandbox. Re-check the user's carstest-style shot in an export.
- [ ] Thin horizontal anamorphic streaks over the water at night (seen with ana-c40). Built (0.6.8, GlarePass): a source with bright neighbours above and below (a field of glitter or lights) spreads its streak over about two cell rows, so stacked rows merge into a soft smear instead of thin parallel lines; lone sources keep the thin line; energy unchanged. Looked at Golden Gate at night in the preview; check in a 4K export over water.
- [ ] Stars read as hot pixels at night. Cause: takram draws a magnitude -2 star at radiance `intensity` per pixel; at the default 1 that was ~227,000 cd/m², so every star clipped white. Now (Viewport.tsx) intensity comes from real star illuminance over the solid angle of the pixels it covers (2x2 px), per render target and view offset: ~2.7 cd/m² at preview size, more at 4K. Sandbox: invisible at auto exposure over a city (as in real night city shots), faint points at T2.3 1/24 ISO 12800. Check in a dark-sky export.
- [ ] Export speed: DoF sample count scales with supersampling, the sample pattern rotates per sub-frame, and DoF and glare are skipped while tiles settle (`runtime.exportWarm`). Run an export to confirm nothing changed visually (built, not verified).
- [ ] With "Burn map credit" off, the Output tab shows copy-and-paste credits (RightPanel `CreditCopy`). Verified in the sandbox.

## Cameras and lenses

- [ ] Historical looks: check film grain and B&W response, tape dropouts, chroma bleed and head-switching noise in exports. Period lenses (vintage-16-zoom, eng-servo-zoom, camcorder-zoom) and four Look presets exist (built, not verified).
- [ ] Interlacing: verified in the preview (combing only on motion, clean when static). Still check an exported 29.97 SD clip, where fields are rendered 1/59.94 s apart.
- [ ] Ask the user which other specific cameras or lenses they want. They said they'd asked for "additional cameras and lenses" beyond the historical ones, maybe in another session.
- [x] "Anamorphic" was shown on a camera body. It belongs to lenses only. Checked in code: the only place it is shown is the Lens tab's lens card (RightPanel LensTab).

## Optics realism

- [ ] Lens dirt: defocus now follows optics (radius ≈ f²/(2·N·x·H), iris-shaped, mip-sampled; GlarePass + Effects). Check its look against real backlit dust (built, not verified).
- [ ] Lens flares (GlarePass + Effects): ghosts now show dispersion fringes, cat's-eye clipping off-axis, and a mix of sharp, soft and ring ghosts. A sun just outside the frame (up to ~10° beyond it, falling off) still makes ghosts and veiling glare. Sun visibility through clouds comes from the clouds' shadow map at the camera (1x1 GPU probe). Checked at low res in the sandbox; judge it in a full-res export with real tiles, and tune the 57k sun-energy constant if off-frame ghosts look too strong or weak next to in-frame ones (built, not verified).
- [ ] Focus peaking now judges sharpness in delivery-resolution pixels, not preview pixels (built, not verified).
- [ ] Rain: the cause was the visibility floor turning distant drops into round specks. Unresolved drops now fade out (PrecipPass), so only real streaks show. Verified in the sandbox at 1/48 and 1/500. Check snow still looks right and rain on real tiles.

## Controls and workflow

- [ ] A/D should strafe, and Shift should fly much faster (built, not verified).
- [ ] FPV momentum removed: velocity turns with mouse look, and it stops in ~0.3 s at any boost (src/sim/flight.ts). The user found the old drift annoying; don't add inertia back (built, not verified).
- [ ] The scroll wheel zooms zoom lenses in FPV/chase; with a prime, or with Ctrl held, it sets fly speed (built, not verified).
- [ ] Tilt and roll sliders are far too sensitive (built, not verified).
- [ ] Platform, shake amount and shake fine-tuning are now one "Platform & Motion" section in the Flight tab (moved out of Camera). Check the user is happy with it.
- [ ] Timeline playhead vs keyframes: an 8 px row offset was fixed. Check after resizing and scrolling.
- [ ] Auto-key while playing, to record a flight (built, not verified).
- [ ] Location search: queries are normalised ("14e jackson" → "14 e jackson"), house-number matches rank first, and Enter falls back to Nominatim when Photon misses an address (src/ui/LeftPanel.tsx). Watch for other address formats that still fail.
- [ ] UI: keep polishing the edge-lit glass look and the motion-graphics onboarding.

## Ground traffic and trains

- [ ] Check the rebuilt vehicles and trains (src/render/vehicleModels.ts and GroundTraffic.tsx) close up on real Google tiles, day and night. Only the keyless sandbox has been tested.
- [ ] Vehicles should sit on the road surface (no floating), and the shadow decals should line up on the tiles.
- [ ] Fix missing road-height samples in the Chicago Loop shot in Miami.json at 00:00:04:21. Two isolated WebView2 replays with the shot's Google tiles and cached OSM roads found all 38 in-frame vehicle origins >3 m above the highest tile hit beneath them (worst 10.2 m). Eight checked trunk-road positions had neither endpoint sampled and both fitted to 154.04 m, versus tiles near 145.7 m. Only 35/244 points on that road had samples. Inspect the distance-sorted sampling cursor reset and the forward-fill in filterHeights, then remeasure this frame.
- [ ] Performance with about 11k cars at the maximum density setting.

## Splats

- [ ] Final phone-photo and HEIC acceptance test with live 3D tiles. Then review the seam in an exported shot from several angles.

## Releases

- [ ] Releases: run the **Release** workflow by hand. It builds the DMG and the Windows setup, signs the update bundles with the `TAURI_SIGNING_PRIVATE_KEY` secret (key kept at ~/.tauri/dclscape-updater.key on the user's Mac; losing it means installed copies can no longer verify updates), and publishes `latest.json`. Optional RELEASE_NOTES.md becomes the notes shown in the update notice; rewrite it for each release.
- [ ] Updater (src/ui/UpdateNotice.tsx): checked end to end on macOS with local test builds (0.5.1 debug app saw a local 0.5.2 manifest, showed Update / Skip this version / Not now, downloaded, verified the signature, replaced itself and relaunched; Skip survived a restart). Not yet tried: Windows NSIS update (installMode passive), and the real GitHub-hosted manifest (first real test is 0.5.3 updating a 0.5.2 install).
- [ ] UI theme 0.5.2 ("camera body": graphite, IBM Plex, paper-white accent, tally red, monitor corner marks; src/workspace.css is the top layer). All UI emoji/Unicode pictograms were replaced with Lucide icons (presets: src/ui/presetIcons.tsx). Checked in the browser sandbox; the user hasn't reviewed it yet.

## Decided against (don't re-propose)

- Splats generated from Google 3D Tiles: Google's terms forbid it, even with attribution.
- Splats from USGS lidar: legal, but top-down only, so they're worse than the tiles for drone shots.
