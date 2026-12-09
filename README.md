# DCLScape

Fly a virtual drone over photoreal 3D cities and landscapes, and render the shot like a real camera.

![DCLScape: London at dusk: the London Eye and Westminster from over the Thames](docs/images/workspace.png)

- Real places from Google Photorealistic 3D Tiles, Cesium ion or any 3D Tiles URL.
- Physical sky, sun, clouds, haze, rain, snow and lightning, set to any date and time.
- Real camera bodies and lenses: exposure, depth of field, motion blur, lens flare, sensor noise.
- Keyframed camera moves, flight presets, birds, aircraft and road traffic.
- Export MP4, PNG or EXR, including camera log formats (S-Log3, LogC3, V-Log, Apple Log, ACEScct) for grading.

## Install

Download the latest release from the [Releases page](https://github.com/squidud/dclscape/releases/latest).

- **Windows:** run `DCLScape_<version>_x64-setup.exe`.
- **macOS:** open the `.dmg` and drag DCLScape to Applications. The first time, right-click the app and choose **Open**.

The app updates itself when a new version is out.

You also need a map key. Either:

- a **Google Maps API key** with the Map Tiles API enabled ([how to get one](https://developers.google.com/maps/documentation/tile/get-api-key)), or
- a **Cesium ion token** ([free account](https://ion.cesium.com/signup)).

Paste it under **Source** (left panel) or in **Settings** (gear icon or Ctrl+,). It stays on your computer and is never saved in project files.

## User guide

### Layout

| Area | What it's for |
| --- | --- |
| Left panel | **Presets** (camera moves), **Locations** (search any place), **Splats**, **Source** (map provider and key) |
| Viewport | The live camera view. Right-click for quick actions. |
| Right panel | **Camera**, **Lens**, **Flight**, **Simulation** (time, weather, birds, traffic), **Output** |
| Timeline | Playhead, keyframes and the flight path |
| Top bar | Project & Shots, Save, Undo/Redo, Settings, Render still, Export |

Right-click the view to place things, set focus or the subject, key the camera and more.

<img src="docs/images/context-menu.png" alt="Right-click menu over a rainstorm in the Chicago Loop, with raindrops on the lens" width="560">

### Make a shot

1. **Locations:** search for a place and jump there.
2. **Fly:** click the viewport to take control, then move with the keys below. Press Esc to let go.
3. **Key it:** move the playhead, frame the shot and press **K**. Repeat. Or pick a move from **Presets**.
4. **Look:** set time of day and weather in **Simulation**, and camera and lens in **Camera** and **Lens**.
5. **Render:** **Export** for the whole shot, or **Render still** for one frame.

### Flying

| Key | Action |
| --- | --- |
| W A S D | Forward, left, back, right |
| E / Q | Up / down |
| Mouse | Look |
| Shift | Faster |
| 1 2 3 | Speed range |
| [ ] | Fine speed |
| R | Record the flight as keyframes |
| Esc | Release the mouse |

Use **Orbit** in the viewport toolbar to look around a subject with the mouse instead.

### Birds and aircraft

**Simulation → Placed Birds & Aircraft:** click **Place flock** or **Place aircraft**, then click in the view. A live preview shows where it will go, its height and distance.

<img src="docs/images/placing.png" alt="Placing an aircraft over the Golden Gate Bridge at golden hour: preview with height and distance" width="720">

- Scroll to change height. Drag when placing an aircraft to aim it.
- Shift-click to place several. Esc to stop.
- Each item has a card for type, height, flock size, heading and when it passes overhead.
- Markers show where items are. A mountain icon means terrain hides it from the camera.

### Shortcuts

| Key | Action |
| --- | --- |
| Space | Play / pause |
| K | Key the camera at the playhead |
| F | Focus tool: click to focus |
| , / . | Previous / next frame |
| ↑ / ↓ | Next / previous keyframe |
| Home / End | Start / end |
| Delete | Delete selected keyframes |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo |
| Ctrl+S / Ctrl+Shift+S | Save / Save as |
| Ctrl+O / Ctrl+N | Open / new project |
| Ctrl+, | Settings |

### Projects

**Project & Shots** holds several shots in one project and renders them as a batch. **Save portable project** writes a single `.dclscape` file with any splat scans included, to move a project to another computer.

## Building from source

Needs Node.js 24+, Rust 1.92+ and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```
npm ci
npm start        # run the desktop app in development
npm run build    # build the installer for this platform
```
