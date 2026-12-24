- Real cameras and lenses: ten cameras (DJI Mavic 3 Pro, Inspire 3 and Mini 2, GoPro HERO11, DJI Osmo Action, Sony FX3, Canon R5, RED Komodo, ARRI Alexa 35 and Mini LF) and more than 30 lenses, with drawn 3D models. Open them with Camera Library in the Camera tab and the library in the Lens tab. Much of the colour is measured from real photos; RED's and parts of GoPro's are estimates. Older projects keep the camera they had until you pick a new one.
- Building glass: a small model finds the windows on buildings and gives them reflections of the real city and sky around the camera, in the editor and in renders. It runs on your own graphics card and sends nothing anywhere. Simulation > Building Glass has the controls, and a switch to turn it off.
- Night lights now sit in the real windows. They stay put as the camera moves, distant buildings no longer look far more lit than close ones, and antennas and spires stay dark. On walls where no windows can be made out they are drawn instead.
- Exports ask where to save first and write the video as they go. If a render is cancelled or crashes, you keep a playable video of the frames finished so far, named .partial.
- Curve handles: shape each keyframe's easing by dragging, in the curves, the flight map and the altitude profile.
- New loading animations and a start-up screen. The first start after this update takes longer (about 20 seconds on our test PC) and the animation can stutter, while the graphics card gets ready. After that it starts in a few seconds.
- Fast mode hides cars and trains, so it plays more smoothly. Renders still have them.
- Bounce light: light thrown back up by the ground and buildings fills shaded walls, which used to be far too blue. This changes older projects a little; Simulation > Bounce light at 0 brings the old look back.
- A notice when a place has no 3D buildings on the map, such as Dubai.
- Fixed: shadows moved when the camera turned.
- Fixed: stills from the native engine could miss vehicles.
- Fixed: lower floors could stay dark at night when traffic was off.
- Fixed: motion blur was slightly wrong in fast pans in browser renders.
- Fixed: clouds now sit above the local ground instead of sea level.
- Fixed: a hard colour line across near towers at dusk, black dots in the night sky, glowing squares around vehicles, and bridge lamps lighting the water below.
- Fixed: rain, snow and waves now match between the native engine and the browser renderer.

Installing: macOS, open the universal DMG (Apple Silicon and Intel; ad-hoc signed, so right-click > Open on first launch). Windows, run the setup .exe (installs per user). Installed copies from 0.5.2 on update themselves.
