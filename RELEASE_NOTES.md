- Snow controls: two new sliders under Snowfall (Simulation > Atmosphere & Precipitation). Snow visibility sets how far you can see through the falling snow, shown in km, without changing the flakes; Snow flakes sets how many flakes are drawn near the camera, without changing the haze. Both can be keyframed, and default to the same look as before.
- Snow haze is lit like rain's: a mostly grey veil, slightly dimmer than before, so snow washes the image out a little less.
- Fixed: rock faces such as Monument Valley's buttes, cliffs and canyon walls no longer show reflective glass. Glass now only appears where there are buildings (the same test the lit windows at night use).
- Fixed: on Windows, the checks that stop a single broken pixel from spreading through the rain, snow, depth of field, glare and lens effects could be removed by the graphics driver's compiler. They now use a form it can't remove.
- Fixed: the render engine could crash on an unusual file name in a request from the app.

Installing: macOS, open the universal DMG (Apple Silicon and Intel; ad-hoc signed, so right-click > Open on first launch). Windows, run the setup .exe (installs per user). Installed copies from 0.5.2 on update themselves.
