"""Hints for every picture: Grounding DINO finds windows, SAM 2.1 outlines them.

  python automark.py          all pictures without hints
  python automark.py <id>...  these again

They outline well but miss many windows, and now and then take a whole block for one. So only finds of a
window's size count, and what they skipped is 'unknown', never 'no window': learn.py learns from
<root>/hints/<id>.png: 255 window, 128 the wall right around a window, 0 unknown
"""
import os, sys, time
from pathlib import Path
import numpy as np, torch
from PIL import Image
from torchvision.ops import nms
ROOT = Path(os.environ.get('GLASSMARK_ROOT', 'F:/dclscape-glass')); D = 'cuda' if torch.cuda.is_available() else 'mps' if torch.backends.mps.is_available() else 'cpu'; T = torch.float16 if D == 'cuda' else torch.float32
TEXT = 'a window. a glass pane.'
VIEWS = ((480, 360, 1120), (240, 180, 960), (160, 120, 800))  # crop size in pixels (30, 15 and 10 m wide), and how wide the finder sees it


class Marker:
    def __init__(s):
        if D == 'cuda': torch.cuda.set_per_process_memory_fraction(min(1, 4.2e9 / torch.cuda.get_device_properties(0).total_memory))  # leaves room for other programs
        from transformers import AutoProcessor, AutoModelForZeroShotObjectDetection, Sam2Model, Sam2Processor
        g, m = str(ROOT / 'models/gdino'), str(ROOT / 'models/sam2'); s.gp = AutoProcessor.from_pretrained(g); s.g = AutoModelForZeroShotObjectDetection.from_pretrained(g).to(D).eval()
        s.sp = Sam2Processor.from_pretrained(m); s.s = Sam2Model.from_pretrained(m, dtype=T).to(D).eval()

    @torch.no_grad()
    def boxes(s, im, kind, thr=.2):
        W, H = im.size; B, S = [], []
        for w, h, wide in VIEWS:
            for y in sorted({min(a, H - h) for a in range(0, H, h * 3 // 4)}):
                for x in sorted({min(a, W - w) for a in range(0, W, w * 3 // 4)}):
                    if (kind[y:y + h, x:x + w] == 255).mean() < .05: continue
                    c = im.crop((x, y, x + w, y + h)).resize((wide, wide * h // w), Image.LANCZOS); q = s.gp(images=c, text=TEXT, return_tensors='pt', size={'shortest_edge': c.size[1], 'longest_edge': wide}).to(D)
                    with torch.autocast(D, torch.float16, enabled=D == 'cuda'): o = s.g(**q)
                    r = s.gp.post_process_grounded_object_detection(o, q.input_ids, threshold=thr, text_threshold=.15, target_sizes=[(h, w)])[0]
                    for b, k in zip(r['boxes'].float().cpu().numpy(), r['scores'].float().cpu().numpy()):
                        bw, bh = b[2] - b[0], b[3] - b[1]
                        if bw < 6 or bh < 6 or bh > 72 or bw > 128 or (bw > 72 and bh > 40): continue  # over 4.5 m tall or 8 m wide: a block of windows. Under 40 cm: a speck
                        # cut off by the crop's own edge: the neighbouring crop has it whole
                        if (b[0] < 2 and x > 0) or (b[1] < 2 and y > 0) or (b[2] > w - 2 and x + w < W) or (b[3] > h - 2 and y + h < H): continue
                        B.append(b + [x, y, x, y]); S.append(k)
        if D == 'cuda': torch.cuda.empty_cache()
        if not B: return np.zeros((0, 4), np.float32), np.zeros(0, np.float32)
        B, S = torch.tensor(np.array(B), dtype=torch.float32), torch.tensor(np.array(S), dtype=torch.float32); a = (B[:, 2] - B[:, 0]) * (B[:, 3] - B[:, 1]); keep = nms(B, S, .6); B, S, a = B[keep], S[keep], a[keep]
        # a box that is mostly made of smaller ones is a group of windows, not a window
        lt = torch.maximum(B[:, None, :2], B[None, :, :2]); rb = torch.minimum(B[:, None, 2:], B[None, :, 2:]); i = (rb - lt).clamp(min=0).prod(2); inside = (i / a[None] > .85) & (a[None] < .5 * a[:, None]); ok = ~((inside.sum(1) >= 2) & ((i * inside).sum(1) > .35 * a)); return B[ok].numpy(), S[ok].numpy()

    @torch.no_grad()
    def outline(s, im, B):
        """SAM in quarters, twice as large: its own masks are only 256 wide"""
        W, H = im.size; m = np.zeros((H, W), bool); cw, ch = W // 2, H // 2; cx, cy = (B[:, 0] + B[:, 2]) / 2, (B[:, 1] + B[:, 3]) / 2; done = np.zeros(len(B), bool)
        for y in (0, ch // 2, ch):
            for x in (0, cw // 2, cw):
                j = np.flatnonzero(~done & (B[:, 0] >= x) & (B[:, 1] >= y) & (B[:, 2] <= x + cw) & (B[:, 3] <= y + ch))
                if not len(j): continue
                done[j] = True; e = None; c = im.crop((x, y, x + cw, y + ch))
                q = s.sp(images=c, return_tensors='pt').to(D); emb = s.s.get_image_embeddings(q['pixel_values'].to(T))
                for a in range(0, len(j), 24):
                    b = B[j[a:a + 24]] - [x, y, x, y]; k = s.sp(images=c, input_boxes=[b.tolist()], return_tensors='pt').to(D)
                    o = s.s(image_embeddings=emb, input_boxes=k['input_boxes'].to(T), multimask_output=False); p = s.sp.post_process_masks(o.pred_masks.float().cpu(), k['original_sizes'].cpu())[0][:, 0].numpy()
                    for M, bb in zip(p, b):
                        x0, y0, x1, y1 = np.round(bb).astype(int); M = M > 0; z = np.zeros_like(M); z[max(0, y0 - 2):y1 + 2, max(0, x0 - 2):x1 + 2] = 1; M &= z
                        if M.sum() < .3 * max(1, (x1 - x0) * (y1 - y0)): M = np.zeros_like(M); M[max(0, y0):y1, max(0, x0):x1] = 1  # lost it: take the box
                        m[y:y + ch, x:x + cw] |= M
        for b in B[~done].round().astype(int): m[max(0, b[1]):b[3], max(0, b[0]):b[2]] = 1
        return m

    def __call__(s, i):
        im = Image.open(ROOT / f'pics/{i}.jpg').convert('RGB'); kind = np.asarray(Image.open(ROOT / f'pics/{i}_wall.png')); B, S = s.boxes(im, kind); m = s.outline(im, B) & (kind == 255) if len(B) else np.zeros(kind.shape, bool)
        near = np.zeros_like(m)
        for b in B.round().astype(int): near[max(0, b[1] - 9):b[3] + 9, max(0, b[0] - 9):b[2] + 9] = 1
        h = np.where(m, 255, 0).astype(np.uint8); h[near & (kind == 255) & ~grow(m, 2)] = 128; Image.fromarray(h).save(ROOT / f'hints/{i}.png'); return m, B


def grow(m, r): return torch.nn.functional.max_pool2d(torch.from_numpy(m).float()[None, None], 2 * r + 1, 1, r)[0, 0].numpy() > 0


if __name__ == '__main__':
    (ROOT / 'hints').mkdir(exist_ok=True); ids = sys.argv[1:] or [f.stem for f in sorted((ROOT / 'pics').glob('*.jpg')) if not (ROOT / f'hints/{f.stem}.png').exists()]
    if ids:
        M = Marker(); np.random.default_rng(1).shuffle(ids)
        for n, i in enumerate(ids): t = time.time(); m, B = M(i); print(f'{n + 1}/{len(ids)}', i, len(B), 'windows', f'{time.time() - t:.0f}s', flush=True)
