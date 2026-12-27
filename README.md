# DCLScape

Fly a virtual drone over photoreal 3D cities and landscapes, and render the shot like a real camera.

**Website and downloads:** [matthewreichard.space/dclscape](https://matthewreichard.space/dclscape/)

![DCLScape: the Chicago Loop at blue hour from over Lake Michigan, windows lighting up](docs/images/workspace.png)

- Real places from Google Photorealistic 3D Tiles, Cesium ion or any 3D Tiles URL.
- Physical sky, sun, clouds, haze, rain, snow and lightning, set to any date and time.
- Search any place on Earth, with photos, or pick from hand-picked ones.
- Cameras and lenses modelled on real ones: exposure, depth of field, motion blur, lens flare, sensor noise.
- Keyframed camera moves, flight presets, birds, aircraft, road traffic and trains.
- Night cities: street lights, headlights on the road, lights behind each building's own windows, glass that reflects the city around it, and live water.
- Labels and building outlines (box or the building's own wireframe) pinned to the place, burned in or as a separate pass, with 2D track data for compositing.
- Export MP4, PNG or EXR, including camera log formats (S-Log3, LogC3, V-Log, Apple Log, ACEScct) for grading, rendered by a native GPU engine that ships with the app.

## Install

Download the latest release from the [Releases page](https://github.com/squidud/dclscape/releases/latest).

- **Windows:** run `DCLScape_<version>_x64-setup.exe`.
- **macOS:** open the `.dmg` and drag DCLScape to Applications. The first time, right-click the app and choose **Open**.

The app updates itself when a new version is out.

### Connecting a map

DCLScape streams its 3D map from the internet with your own free account. The first start walks you through it, and **Help → Connect a Map** brings it back any time.

- **Cesium ion** (recommended): its free plan is for personal projects, education and evaluation, and needs no credit card. Click **Open Cesium**, and Cesium's website opens in its own window. DCLScape points at each button to press there, from signing up to copying the token, and then connects the map by itself.
- **Google Maps key**: a key with the Map Tiles API turned on, from your own Google Cloud project with a billing account. The setup opens the right pages in your browser and shows what to press. Google doesn't offer this map to accounts billed in the European Economic Area; use Cesium ion there.
- **Use my own tiles**: the web address of any 3D Tiles set (`tileset.json`), without an account or key. You can fly, key and play back shots over it, but exporting needs Google's map.

The key or token stays on your computer and is never saved in project files. You can change it under **Source** (left panel) or in **Settings** (gear icon or Ctrl+,).

Each shot streams many tiles, so keep an eye on your monthly usage under **Usage** in Cesium ion.

<details>
<summary>Getting a Cesium ion token by hand</summary>

1. Sign up at [ion.cesium.com/signup](https://ion.cesium.com/signup).
2. Open **Asset Depot**, search for **Google Photorealistic 3D Tiles** (asset 2275207) and click **Add to my assets**.
3. Open **Access Tokens**. Use the **Default Token**, or click **Create token** and keep the default scopes (`assets:read`). Make sure the token can read all assets, or select the Google tiles asset.
4. Copy the token (a long string starting with `eyJ`) and paste it under **Source**.

</details>

## User guide

### Layout

| Area | What it's for |
| --- | --- |
| Left panel | **Presets** (camera moves), **Locations** (search and browse places), **Source** (map provider and key) |
| Viewport | The live camera view. Right-click for quick actions. |
| Right panel | **Camera**, **Lens** (each with its library), **Flight**, **Simulation** (time, weather, building glass, birds, traffic), **Output** |
| Timeline | Playhead, keyframes and the flight path. Ctrl+wheel zooms, Shift+wheel moves along |
| Top bar | Project & Shots, the place (click it to go somewhere else), Save, Undo/Redo, Settings, help, Report a bug, Render still, Export |

Right-click the view to place things, set focus or the subject, key the camera and more.

<img src="docs/images/context-menu.png" alt="Right-click menu over Lower Manhattan in the rain, seen from the Upper Bay" width="560">

### Make a shot

1. **Locations:** press Ctrl+F and search for a place, or click a photo to go there.
2. **Fly:** click the viewport to take control, then move with the keys below. Press Esc to let go.
3. **Key it:** move the playhead, frame the shot and press **K**. Repeat. Or pick a move from **Presets**. Drag a key's handles in **Curves** to shape how the camera eases through it.
4. **Look:** set time of day and weather in **Simulation**, and camera and lens in **Camera** and **Lens**.
5. **Render:** **Export** for the whole shot, or **Render still** for one frame.

### Finding places

- Type a landmark, a city, a street address or `lat, lon`. Use the arrow keys and Enter, or click.
- Point at a place to see a larger photo and a short description. From there you can also save it or open it in a new shot.
- **Save this view** keeps the exact camera position under **Saved**. Recent places and sights near the camera are listed too.
- **Surprise me** goes to a hand-picked place at random.
- A notice tells you when a place has no 3D buildings on the map.

What you type is sent to [Photon](https://photon.komoot.io), [Wikipedia](https://www.wikipedia.org) and, for street addresses, [Nominatim](https://nominatim.org). Sights near the camera and photos close to an address also come from Wikipedia, which gets the coordinates. Saved and recent places stay on your computer. Photos are from [Wikimedia Commons](https://commons.wikimedia.org); each one shows its photographer and licence.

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

**Simulation → Placed Birds & Aircraft:** click **Place flock** or **Place aircraft**, then click in the view. A live preview shows where it will go, its height and distance. You can also right-click the view and choose **Place here** or **Place at camera**, which puts it where the camera is, facing the same way.

<img src="docs/images/placing.png" alt="A light aircraft placed off Liberty Island at golden hour, marked with its type and height" width="720">

- Scroll to change height. Drag when placing an aircraft to aim it.
- Shift-click to place several. Esc to stop.
- Each item has a card for type, height, flock size, heading and when it passes overhead.
- Markers show where items are. A mountain icon means terrain hides it from the camera.

### Shortcuts

| Key | Action |
| --- | --- |
| Ctrl+F | Find a place |
| Space | Play / pause |
| K | Key the camera at the playhead |
| F | Focus tool: click to focus |
| , / . | Previous / next frame |
| ↑ / ↓ | Next / previous keyframe |
| Home / End | Start / end |
| Delete | Delete selected keyframes |
| Drag a selected key's dots (Curves, Flight Path) | Shape the curve through it; Alt turns one side alone |
| Ctrl+Z / Ctrl+Shift+Z | Undo / redo |
| Ctrl+S / Ctrl+Shift+S | Save / Save as |
| Ctrl+O / Ctrl+N | Open / new project |
| Ctrl+, | Settings |

### Easing

A new key uses **Aerial Flow**. Between keys the camera holds a steady speed; where the speed or direction changes, it passes smoothly from one to the other. A move is at full speed from its first key to its last. Most moves need nothing more than their keys.

For another feel, right-click a key (or a selection) and pick another one under **Interpolation**: Smooth, Linear, Ease In/Out, Ease In, Ease Out, Hold or Curve Handles. Keys in older projects keep the easing they had, and presets and recorded flights bring their own.

### Report a bug

Click the bug icon at the top right, or **Help → Report a Bug**. Say what happened and send it: you need no account. The report lists your DCLScape version, system, graphics card, shot settings and recent errors, and you see all of it first. An e-mail address is optional, for a reply. Map keys, file names and your project are left out.

### Labels and outlines

Right-click the view: **Add label here** or **Outline this building**. They stay pinned to the place as the camera moves, so they need no tracking in post. Edit them under **Output → Labels & Outlines**:

- Text, second line, style (callout, pin, title), size and colours; when they appear and disappear (type a time or use the playhead) and how long they fade.
- Outlines as a box or the building's own wireframe, with colour, width, dashes, glow, tinted faces and hiding behind nearer objects.
- **Apply style to all** gives every label one house style.
- Export burns them into MP4/PNG/JPEG, writes a transparent PNG pass, and can save **2D track data** (JSON/CSV: each label's position per frame) for Nuke or After Effects.

### Rendering

**Export** renders with the **native engine**: a separate GPU program that ships with the app, renders the map at full detail at any size and is much faster than the viewport after the first frame. The first frame downloads the map tiles it needs, so it takes longest. **Settings → Native render engine** sets how much memory and GPU memory a render may use. A map from your own **3D Tiles URL** can be viewed but not rendered.

You choose the file before the render starts, and the video is written as it goes. If you cancel, or the render crashes, you keep a playable video of the frames finished so far, named `.partial`. **Video quality** sets how much an MP4 is compressed: High files are clearly smaller than Best, with little visible loss.

The computer stays awake until a render is done (the screen may turn off). If the internet drops, the render waits and goes on by itself. Rendering into the same folder again keeps the earlier files: the new ones get a number.

**Fast** in the viewport toolbar is for smooth playback. It leaves out some effects, and cars and trains; renders always have them.

### Projects

**Project & Shots** holds several shots in one project and renders them as a batch, each with the settings saved in its Export window (**Save shot settings**). **Package Project** writes a single `.dclpack` file with the street map the shots use, to move a project to another computer.

## Building from source

Needs Node.js 24+, Rust 1.92+ and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/).

```
npm ci
npm start        # run the desktop app in development
npm run build    # build the installer for this platform
npm test         # check traffic, keyframes and project files
```

## Building windows

DCLScape finds the windows on buildings in the view with a small model that runs on your own graphics card, to give them reflections and night lights. Nothing it finds is saved or sent anywhere. Turn it off with **Simulation → Building Glass → Find real windows**.

The model was made from the City of Melbourne 3D Textured Mesh 2018 (City of Melbourne, [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) and the 3D Photo-realistic Model of Kowloon (Planning Department, Hong Kong SAR Government, through [DATA.GOV.HK](https://data.gov.hk/)), with [DINOv3](https://ai.meta.com/dinov3/) by Meta. The model files come under the [DINOv3 License](public/glass/LICENSE-DINOv3.md).

## Cameras and lenses

Cameras and lenses are modelled on real ones. Sizes, stops and focal lengths are published figures. Where the app says so, colour was measured by comparing a camera's raw file with the picture it saved itself, using public-domain samples from [raw.pixls.us](https://raw.pixls.us). The ARRI colour was measured the same way from the [reference picture](https://www.arri.com/samplefootage) ARRI publishes for look creation; none of ARRI's files are included. The RED colour is an estimate. Some lens distortion and colour fringing comes from [Lensfun](https://lensfun.github.io/) ([CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/)). Everything else, such as flare and bokeh character, is an estimate.

Product names are trademarks of their owners and only say what is simulated. DCLScape is not affiliated with or endorsed by any camera or lens maker, and contains none of their files.

## Using your images and videos

DCLScape is not affiliated with or endorsed by Google Maps, Cesium, or other tile providers. Your use of their content is subject to the [Google Maps terms](https://maps.google.com/help/terms_maps/), [Google Privacy Policy](https://policies.google.com/privacy), [Map Tiles policies](https://developers.google.com/maps/documentation/tile/policies) and, if you use ion, the [Cesium ion terms](https://cesium.com/legal/terms-of-service/).

- **Keep the map credit visible** in anything you publish.
- **Check the terms before commercial use.** Ads, promotional videos and paid client work may need permission from Google or a paid Cesium plan.

You are responsible for how you use what you export.
