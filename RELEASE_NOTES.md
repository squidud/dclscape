- MOV export: render as Apple ProRes 422 HQ (10-bit, Rec.709 or camera log) for Premiere, Resolve and Final Cut. With "Separate pass" on, the labels and outlines come as their own transparent ProRes 4444 MOV beside the render, ready to lay over it in your editor. MOV uses FFmpeg; if it isn't installed, the export dialog offers to install it.
- MP4 renders with "Separate pass" on now say that the pass needs MOV, a PNG sequence or EXR.
- Main edges outlines rebuilt: every real edge of the building (corners, roof edges, setbacks, the ground outline) and no lines across its faces. Inner corners and L-shaped buildings now come out right. Works on outlines you've already made, no recapture needed.

Installing: macOS, open the universal DMG (Apple Silicon and Intel; ad-hoc signed, so right-click > Open on first launch). Windows, run the setup .exe (installs per user). Installed copies from 0.5.2 on update themselves.
