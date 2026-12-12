- New native render engine: exports now render in a separate program that ships with the app instead of in the browser view. On a test 4K Ultra shot (348 frames) it took 33 minutes; an HD still with motion blur took 2.3 minutes instead of 9.4. Export > Renderer chooses Native engine (default) or Browser. It works for Google 3D Tiles (directly or through Cesium ion), in every export format including log and EXR.
- Outline look: line colour, width, opacity, solid/dashed/dotted, a dark under-line, glow and tinted box faces, per outline, with Make default for the whole project.
- Wireframe outlines load full map detail around the building when captured, wherever the view is, and warn when the result is coarse.

Installing: macOS, open the universal DMG (Apple Silicon and Intel; ad-hoc signed, so right-click > Open on first launch). Windows, run the setup .exe (installs per user). Installed copies from 0.5.2 on update themselves.
