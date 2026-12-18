- Snow controls: two new sliders under Snowfall (Simulation > Atmosphere & Precipitation). Snow visibility sets how far you can see through the falling snow, shown in km, without changing the flakes; Snow flakes sets how many flakes are drawn near the camera, without changing the haze. Both can be keyframed, and default to the same look as before.
- Snow haze is lit like rain's: a mostly grey veil, slightly dimmer than before, so snow washes the image out a little less.
- Fixed: rock faces such as Monument Valley's buttes, cliffs and canyon walls no longer show reflective glass. Glass now only appears where there are buildings (the same test the lit windows at night use).
- Fixed: on Windows, the checks that stop a single broken pixel from spreading through the rain, snow, depth of field, glare and lens effects could be removed by the graphics driver's compiler. They now use a form it can't remove.
- Fixed: the render engine could crash on an unusual file name in a request from the app.
- Fixed: floating cars. While finer map tiles were still arriving, cars could sit tens of metres above the street (or below it) for up to two minutes. Roads under newly arrived tiles are now re-measured within a few seconds, and renders wait for that.
- Fixed: native-engine renders after the first one in a session had no traffic.
- Fixed: Snow Cover (fallen snow, with plowed roads) never reached native-engine renders.
- Fixed: at night, native-engine renders lit different windows than the editor and browser renders, on some whole buildings, because the random pattern was computed differently on each graphics backend. They now use the same pattern. Which windows are lit changes once everywhere (the same amount of light overall).
- Fixed: the render time estimate could be wildly high (1 h 15 min for a 3 min video) after native-engine stills. A still's frame 1, mostly the map download, was being counted as the time for every frame.
- Fixed: the README beside image sequences said "Map data: Map data:".
- Snow visibility reads "No snowfall" while there is none, instead of a distance.

Installing: macOS, open the universal DMG (Apple Silicon and Intel; ad-hoc signed, so right-click > Open on first launch). Windows, run the setup .exe (installs per user). Installed copies from 0.5.2 on update themselves.
