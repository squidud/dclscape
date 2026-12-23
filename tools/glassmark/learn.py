"""Learns windows from the hints and from every picture marked on the page, then guesses the rest.

  python learn.py start         from scratch, on the hints (and marks, when there are any)
  python learn.py more          carry on from last time: what the page runs after new marks
  python learn.py guess [id]... only guess

<root>/guess/<id>.png white = window, <root>/model/latest.pt, <root>/model/state.json (scores)
One marked picture in five is never learned from: the scores come from those.
"""
import json, math, os, random, sys, time, zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import numpy as np, timm, torch, torch.nn as nn, torch.nn.functional as F
from PIL import Image
from safetensors.torch import load_file
ROOT = Path(os.environ.get('GLASSMARK_ROOT', 'F:/dclscape-glass')); D = 'cuda' if torch.cuda.is_available() else 'mps' if torch.backends.mps.is_available() else 'cpu'
MEAN = torch.tensor([.485, .456, .406])[:, None, None]; STD = torch.tensor([.229, .224, .225])[:, None, None]
held = lambda i: zlib.crc32(i.encode()) % 5 == 0


class Net(nn.Module):
    """DINOv3 ConvNeXt-Tiny and a small upward path"""
    def __init__(s, pretrained=True):
        super().__init__(); s.b = timm.create_model('convnext_tiny.dinov3_lvd1689m', pretrained=False, features_only=True)
        if pretrained:
            sd = load_file(str(next((ROOT / 'models/dinov3').rglob('model.safetensors')))); own = s.b.state_dict(); m = {}
            for k, v in sd.items():
                for c in (k, k.replace('stages.', 'stages_').replace('stem.', 'stem_')):
                    if c in own and own[c].shape == v.shape: m[c] = v
            assert len(m) > .9 * len(own), 'pretrained weights did not load'
            s.b.load_state_dict(m, strict=False)
        c = 128; s.l = nn.ModuleList(nn.Conv2d(x, c, 1) for x in s.b.feature_info.channels())
        blk = lambda i, o: nn.Sequential(nn.Conv2d(i, o, 3, padding=1), nn.GroupNorm(8, o), nn.GELU(), nn.Conv2d(o, o, 3, padding=1), nn.GroupNorm(8, o), nn.GELU())
        s.d = nn.ModuleList(blk(c, c) for _ in range(3)); s.fine = blk(3, 32); s.o = nn.Sequential(blk(c + 32, 64), nn.Conv2d(64, 1, 1))

    def forward(s, x):
        up = lambda a, z: F.interpolate(a, size=z, mode='bilinear', align_corners=False); f = [l(a) for l, a in zip(s.l, s.b(x))]; y = f[3]
        for i in (2, 1, 0): y = s.d[i](up(y, f[i].shape[-2:]) + f[i])
        return s.o(torch.cat([up(y, x.shape[-2:]), s.fine(x)], 1))


def box(x, r): return F.avg_pool2d(x, 2 * r + 1, 1, r, count_include_pad=False)
def grey(p): return np.asarray(Image.open(p).convert('L'))


def load(i):
    """picture, answer, how much each pixel counts, where to look"""
    rgb = np.asarray(Image.open(ROOT / f'pics/{i}.jpg').convert('RGB')); kind = grey(ROOT / f'pics/{i}_wall.png'); f = ROOT / f'marks/{i}.png'
    if f.exists(): y = grey(f) > 127; w = np.where(kind > 0, 1., 0.); known = True
    else:
        h = grey(ROOT / f'hints/{i}.png'); y = h == 255; w = np.where(h > 0, 1., 0.); known = False
        g = torch.from_numpy(rgb.astype(np.float32) / 255).mean(2)[None, None]; flat = ((box(g * g, 14) - box(g, 14) ** 2).clamp(min=0).sqrt()[0, 0].numpy() < .022) & (g[0, 0].numpy() > .3); near = F.max_pool2d(torch.from_numpy((h > 0).astype(np.float32))[None, None], 31, 1, 15)[0, 0].numpy() > 0
        w[flat & ~near & (kind == 255)] = .4  # bright, bare wall. Dark and bare could be glass: unknown
        w[(kind == 128) & (h == 0)] = .15  # roofs, streets and trees: mostly not glass, but there are skylights
    at = np.flatnonzero(y & (w > 0)); an = np.flatnonzero(w > 0); R = np.random.default_rng(0); cut = lambda a: a if len(a) < 60000 else R.choice(a, 60000, replace=False)
    return rgb, y, w.astype(np.float32), cut(at), cut(an), known


def crop(it, S=384):
    rgb, y, w, at, an, _ = it; H, W = y.shape; src = at if len(at) and random.random() < .6 else an
    if not len(src): src = np.array([H * W // 2])
    n = int(S * random.choice([random.uniform(.6, 1.), random.uniform(1, 1.7)])); n = min(n, H); cy, cx = divmod(int(src[random.randrange(len(src))]), W); y0 = max(0, min(cy - random.randrange(n), H - n)); x0 = max(0, min(cx - random.randrange(n), W - n)); q = (slice(y0, y0 + n), slice(x0, x0 + n))
    c = torch.from_numpy(rgb[q].astype(np.float32) / 255).permute(2, 0, 1)[None]; c = F.interpolate(c, size=(S, S), mode='bilinear', align_corners=False, antialias=True)[0]; m = F.interpolate(torch.from_numpy(np.stack([y[q].astype(np.float32), w[q]]))[None], size=(S, S))[0]
    if random.random() < .5: c, m = c.flip(2), m.flip(2)
    if random.random() < .3: k = random.choice([2, 3]); c = F.interpolate(F.avg_pool2d(c[None], k), size=(S, S), mode='bilinear', align_corners=False)[0]
    if random.random() < .2: c = c.lerp(c.mean(0, keepdim=True).expand(3, -1, -1), random.uniform(.4, 1))
    c = ((c - .5) * random.uniform(.65, 1.4) + .5 + random.uniform(-.2, .12)) * torch.empty(3, 1, 1).uniform_(.88, 1.12); return (c.clamp(0, 1) - MEAN) / STD, m


def train(net, hinted, marked, steps, lr=1., bs=6):
    o = torch.optim.AdamW([{'params': net.b.parameters(), 'lr': 5e-5 * lr}, {'params': [p for n, p in net.named_parameters() if not n.startswith('b.')], 'lr': 5e-4 * lr}], weight_decay=.02)
    sch = torch.optim.lr_scheduler.LambdaLR(o, lambda i: min(1, (i + 1) / 60) * .5 * (1 + math.cos(math.pi * min(1, i / steps))) + .01); net.train(); L = 0; mb = bs; share = 0 if not marked else 1 if not hinted else min(.7, .1 + len(marked) / 60)  # your marks count for more as there are more of them
    if D == 'cuda':  # other programs (Lightroom, the app) may hold most of the card: then in smaller bites, or it spills into slow memory
        torch.cuda.empty_cache(); free = torch.cuda.mem_get_info()[0] / 1e9; mb = bs if free > 6 else 3 if free > 3.2 else 1; print(f'{free:.1f} GB of the card free: {mb} at a time', flush=True)
    with ThreadPoolExecutor(6) as ex:
        job = lambda: [ex.submit(crop, random.choice(marked if random.random() < share else hinted)) for _ in range(bs)]; q = [job() for _ in range(4)]
        for i in range(steps):
            b = [j.result() for j in q.pop(0)]; q.append(job()); x, m = (torch.stack(t).to(D) for t in zip(*b)); y, w = m[:, :1], m[:, 1:]
            o.zero_grad()
            for k in range(0, bs, mb):
                yk, wk = y[k:k + mb], w[k:k + mb]
                with torch.autocast(D, torch.bfloat16, enabled=D == 'cuda'): r = net(x[k:k + mb])
                r = r.float(); p = torch.sigmoid(r); loss = (F.binary_cross_entropy_with_logits(r, yk, reduction='none') * wk).sum() / w.sum().clamp(min=1) + .5 * mb / bs * (1 - (2 * (p * yk * wk).sum() + 1) / ((p * wk).sum() + (yk * wk).sum() + 1)); loss.backward(); L += loss.item()
            nn.utils.clip_grad_norm_(net.parameters(), 1.); o.step(); sch.step()
            if (i + 1) % 100 == 0: print('step', i + 1, 'of', steps, 'loss', round(L / 100, 3), flush=True); L = 0
    return net.eval()


def follow(I, p, m, r=3, eps=1e-3):
    """smooths the guess but keeps to the edges in the photo (guided filter on brightness)"""
    I = I.mean(1, keepdim=True); n = box(m, r).clamp(min=1e-3); b = lambda x: box(x * m, r) / n; mi, mp = b(I), b(p); a = (b(I * p) - mi * mp) / (b(I * I) - mi * mi + eps); return (b(a) * I + b(mp - a * mi)).clamp(0, 1)


@torch.no_grad()
def guess(net, i):
    return look(net, Image.open(ROOT / f'pics/{i}.jpg').convert('RGB'), grey(ROOT / f'pics/{i}_wall.png'))


@torch.no_grad()
def look(net, im, kind):
    x = torch.from_numpy(np.array(im)).permute(2, 0, 1)[None].to(D).float() / 255; k = torch.from_numpy(np.array(kind))[None, None].to(D); p = 0
    for fl in (False, True):
        z = (x - MEAN.to(D)) / STD.to(D); z = z.flip(3) if fl else z
        with torch.autocast(D, torch.bfloat16, enabled=D == 'cuda'): r = net(z)
        r = torch.sigmoid(r.float()); p = p + (r.flip(3) if fl else r) / 2
    return (follow(x, p, (k > 0).float()) * (k > 0))[0, 0].cpu().numpy()


def marks_of(p, i): return firm(p, grey(ROOT / f'pics/{i}_wall.png'))


def firm(p, kind):
    """stricter on roofs, where most finds are clutter, and nothing thinner than 3 pixels (20 cm)"""
    m = torch.from_numpy(p > np.where(kind == 255, .5, .75)).float()[None, None]; e = 1 - F.max_pool2d(1 - m, 3, 1, 1); return (F.max_pool2d(e, 3, 1, 1)[0, 0].numpy() > 0)


def score(net, ids):
    T = np.zeros(3)
    for i in ids: m = marks_of(guess(net, i), i); y = grey(ROOT / f'marks/{i}.png') > 127; T += [(m & y).sum(), (m & ~y).sum(), (~m & y).sum()]
    return {'right': round(T[0] / max(1, T[0] + T[1]), 3), 'found': round(T[0] / max(1, T[0] + T[2]), 3), 'on': len(ids)} if len(ids) else None


def main():
    how = sys.argv[1] if len(sys.argv) > 1 else 'more'; (ROOT / 'model').mkdir(exist_ok=True); (ROOT / 'guess').mkdir(exist_ok=True); last = ROOT / 'model/latest.pt'
    if D == 'cuda': torch.cuda.set_per_process_memory_fraction(min(1, 5e9 / torch.cuda.get_device_properties(0).total_memory))
    skip = set(json.load(open(ROOT / 'skipped.json'))) if (ROOT / 'skipped.json').exists() else set(); pics = [f.stem for f in sorted((ROOT / 'pics').glob('*.jpg')) if f.stem not in skip]; done = [i for i in pics if (ROOT / f'marks/{i}.png').exists()]; test = [i for i in done if held(i)]; mk = [i for i in done if not held(i)]; hn = [i for i in pics if i not in done and (ROOT / f'hints/{i}.png').exists()]
    fresh = how == 'start' or not last.exists(); net = Net(fresh).to(D)
    if not fresh: net.load_state_dict(torch.load(last, map_location=D)); net.eval()
    sf = ROOT / 'model/state.json'; st = json.load(open(sf)) if sf.exists() and not fresh else {'history': []}; before = score(net, test) if not fresh else None
    if how != 'guess':
        rnd = len(st['history'])
        with ThreadPoolExecutor(8) as ex: H, M = list(ex.map(load, hn)), list(ex.map(load, mk))
        steps = int(os.environ.get('STEPS', 0)) or (1800 if fresh else 400); print(f'learning from {len(H)} pictures with hints and {len(M)} marked ones', flush=True); train(net, [h for h in H if len(h[3])] or H, M, steps, 1. if fresh else .4); after = score(net, test)
        # a round that made it worse is thrown away (only when there is enough to tell)
        f1 = lambda s: 2 * s['right'] * s['found'] / max(1e-6, s['right'] + s['found'])
        if before and after and before['on'] >= 4 and f1(after) < f1(before) - .02: print('worse than before: kept the old one', before, after); net.load_state_dict(torch.load(last, map_location=D)); net.eval(); after = before
        else: torch.save(net.state_dict(), last.with_suffix('.tmp')); last.with_suffix('.tmp').replace(last)
        st['history'].append({'time': time.strftime('%Y-%m-%d %H:%M'), 'marked': len(done), 'score': after, 'round': rnd}); print('score', after, flush=True)
    for i in (sys.argv[2:] if how == 'guess' and len(sys.argv) > 2 else [i for i in pics if i not in done]):
        p = guess(net, i); m = marks_of(p, i); Image.fromarray((m * 255).astype(np.uint8)).save(ROOT / f'guess/{i}.tmp.png'); os.replace(ROOT / f'guess/{i}.tmp.png', ROOT / f'guess/{i}.png'); st.setdefault('doubt', {})[i] = round(float(((p > .25) & (p < .75)).mean() / max(.02, (p > .25).mean())), 3)
    json.dump(st, open(sf.with_suffix('.tmp'), 'w')); os.replace(sf.with_suffix('.tmp'), sf)
    if how != 'guess':
        try: import scene; scene.draw(net, rnd, len(done))
        except Exception as e: import traceback; traceback.print_exc(); print('no Chicago pictures this time', e, flush=True)  # a round must not fail over its picture
    print('done', flush=True)


if __name__ == '__main__': main()
