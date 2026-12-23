# Glass lab

Teaches a small model where the windows are on photo-textured 3D buildings, using **open city models only**.
Google's map content must not be learned from here (their terms forbid using it to train or test models):
no tile textures as pictures, no marks made on them, no model that learned from them, no scores on them.
The one place the app's tiles appear is `scene.py`: after every round it draws the current model's windows on a
live view of downtown Chicago, just to look at (key C on the page). The tiles are loaded fresh, kept in memory
and dropped; learning, scores and which model is kept never depend on it.

```
npm run glasslab        # the marking page, http://127.0.0.1:5310 (also the "Glass lab" desktop shortcut)
```

Everything lives in `F:/dclscape-glass` (or `GLASSMARK_ROOT`), outside the repo and the app:

| step | command | what it does |
|---|---|---|
| 1 | `python pictures.py 40` | takes pictures of downtown walls from the city model (`pics/`) |
| 2 | `python automark.py` | Grounding DINO + SAM 2.1 outline the windows they find (`hints/`); precise, but misses many |
| 3 | `python learn.py start` | our model learns from the hints and marks every picture (`guess/`) |
| 4 | the page | approve or fix (`marks/`); after every 8 it learns from them and guesses the rest again |
| - | `python scene.py` | the current model on Chicago (`scene/`); runs by itself after every round, needs the sandbox project (tools/capture/session.mjs) and internet |

`pre/<id>.png` (optional): marks made by the assistant by eye. The page shows those pictures first, labelled, and they count only once a person approves or fixes them. Rules for them: fill whole glass walls, thin frames included; leave wide pale bands out; on balconies only the glass doors.

`again/<id>.png` (optional): a suggested correction of a finished picture. Shown before anything else. Space uses it (the old marks go to `before/`), Skip keeps the old marks.

Use the Python in `~/.dclscape/glasslab/venv`.

Hints only count where something was found: a window and the wall right around it. What was skipped is
"unknown", never "no window", or the model would learn to miss the same ones. One marked picture in five
(fixed by its id) is never learned from; the page's Right and Found come from those.

Sources: City of Melbourne 3D Textured Mesh (Photomesh) 2018, CC BY 4.0. 3D Photo-realistic Model (Kowloon),
Planning Department, HKSAR Government, via DATA.GOV.HK: free, also commercially, with this credit. Models: DINOv3 ConvNeXt-Tiny
(DINOv3 licence, copy must ship with the model), Grounding DINO base and SAM 2.1 large (Apache 2.0, only used here).
