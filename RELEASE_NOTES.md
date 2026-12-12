- Building outlines can trace the building's own 3D model (Outline: Wireframe, with an Edges slider and a Recapture button for finer detail), and a Behind objects option hides outline lines wherever something in the scene is in front of them.
- City lights now work at full night: windows and street light were missing because they read the already-darkened image; they now use the buildings' daytime colours.
- Sun sparkle on water fades under cloud shadows instead of shining through them.
- Car shadows are drawn at their intended strength: lighter contact shadows, and sun shadows that fade inside building shadow and with distance (they were all near-black).
- New welcome walkthrough: what each part of the workspace does, with its keys, and a hands-on First Shot Tutorial (Help menu) that lights up the real controls and moves on as you pick a place, frame, key, play and export.
- Fixed exports failing at Ultra detail with "The tile cache cannot hold the smallest render region" (the sun-shadow camera asked for full map detail over kilometres at a low sun).
- Ultra exports split oversized views straight away instead of filling the tile cache first: about 100 s faster on a heavy 4K first frame.
- Camera move presets rewritten around real drone and helicopter flight limits; every move starts from where the camera is.
- Water Reflectivity control (none to mirror), and every lens dirt overlay is now visible.
- Bridges over water no longer get lit windows at night.
- Stars at their real brightness for the exposure instead of clipped white pixels.
- Anamorphic streaks over glittering night water blend into a soft smear instead of thin parallel lines.
- Labels, callouts, titles and building outlines in the render. Right-click the view and choose Add label here or Outline this building. Outlines use the OpenStreetMap footprint, with the height measured from the 3D map. Labels stay pinned to the place as the camera moves, so they need no motion tracking in post. Edit them under Output > Labels & Outlines (text, second line, style, when they appear). They are burned into MP4, 8-bit PNG and JPEG renders, and EXR and log renders get a separate transparent PNG pass.
- Water seen from altitude shows its wind waves, and reflections of bridges and hills are glossy, broken up by the waves instead of mirror-sharp.
- Snowfall rebuilt: density follows real visibility, flakes vary in size, speed and flutter, distant snow becomes a falling veil, and flakes are lit like the scene around them.
- When an export runs out of tile cache, the error now says why (slow tile updates or a full cache) and on which frame, to help track down failures at Ultra detail.

Installing: macOS, open the universal DMG (Apple Silicon and Intel; ad-hoc signed, so right-click > Open on first launch). Windows, run the setup .exe (installs per user). Installed copies from 0.5.2 on update themselves.
