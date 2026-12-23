"""The small model for the app: learns to copy the big one (learn.py) at the detail the map tiles have.

  python small.py pictures melbourne 700 0/2    more pictures from the open city models (first half of the tiles)
  SEED=200 python small.py pictures around 200 0/3   from the older parts around downtown Melbourne: brick and stone
  python small.py teach [round8]                the big model marks them all
  python small.py train S 12000 [S2]            one size: S, M or L, under another name if given
  python small.py score S M L                   against the marks on the test pictures, next to the big model
  python small.py check S S2                    older buildings kept apart, in normal and hard light
  python small.py speed S M L

Everything is in <root>/small/. Only the open city models are used here, never map tiles.
Plain 3x3 and 1x1 convolutions, ReLU and bilinear steps up: easy to run in a shader on Windows and Mac.
"""
import json, math, os, random, sys, time, zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import numpy as np, torch, torch.nn as nn, torch.nn.functional as F
from PIL import Image
import learn, pictures as P
from learn import D, ROOT, grey, held
SM = ROOT / 'small'; PXM = 8  # pixels per metre the small model sees; the photo in it holds 5 to 8
SIZES = {'S': (12, 24, 48, 72, 96), 'M': (16, 32, 64, 112, 160), 'L': (24, 48, 96, 160, 224)}


def cb(i, o, s=1, d=1): return nn.Sequential(nn.Conv2d(i, o, 3, s, d, d, bias=False), nn.BatchNorm2d(o), nn.ReLU(inplace=True))


class Small(nn.Module):
    def __init__(s, w):
        super().__init__(); a, b, c, d, e = w
        s.d1 = cb(3, a, 2); s.d2 = nn.Sequential(cb(a, b, 2), cb(b, b)); s.d3 = nn.Sequential(cb(b, c, 2), cb(c, c), cb(c, c)); s.d4 = nn.Sequential(cb(c, d, 2), cb(d, d), cb(d, d))
        s.d5 = nn.Sequential(cb(d, e, 2), cb(e, e), cb(e, e, 1, 2), cb(e, e, 1, 4), cb(e, e))
        s.s4, s.s3, s.s2, s.s1 = (nn.Conv2d(x, y, 1) for x, y in ((d, d), (c, c), (b, b), (a, a)))
        s.t5, s.t4, s.t3, s.t2 = (nn.Conv2d(x, y, 1) for x, y in ((e, d), (d, c), (c, b), (b, a)))
        s.u4, s.u3, s.u2, s.u1 = cb(d, d), cb(c, c), cb(b, b), cb(a, a); s.f = cb(3, 8); s.o = nn.Sequential(cb(a + 8, a), nn.Conv2d(a, 1, 1))

    def forward(s, x):
        up = lambda v, z: F.interpolate(v, size=z.shape[-2:], mode='bilinear', align_corners=False)
        a = s.d1(x); b = s.d2(a); c = s.d3(b); d = s.d4(c); e = s.d5(d)
        d = s.u4(s.s4(d) + up(s.t5(e), d)); c = s.u3(s.s3(c) + up(s.t4(d), c)); b = s.u2(s.s2(b) + up(s.t3(c), b)); a = s.u1(s.s1(a) + up(s.t2(b), a)); return s.o(torch.cat([up(a, x), s.f(x)], 1))


def pics(city, count, part):
    """as pictures.py, into small/pics, read from the same tiles"""
    k, n = map(int, part.split('/')); src = ROOT; tiles = [f'{P.HK}{f.stem}' for f in sorted((src / 'hongkong').glob('*.zip'))] if city == 'hongkong' else list(P.CBD)
    if city == 'around':
        import zipfile; have = {n.split('/')[2] for n in zipfile.ZipFile(ROOT / 'melbourne/CoM_3D_Mesh_2018_OBJ.zip').namelist() if n.endswith('_L20.obj')}; P.LEAST, P.FULL = 1200, .3; tiles = [t for x in range(9, 20) for y in range(7, 19) if not (12 <= x <= 18 and 9 <= y <= 13) and (t := f'Tile_+{x:03d}_+{y:03d}') in have]  # brick and stone: the older, lower parts around downtown
    rd = P.read_tile
    def read(name):
        P.ROOT = src
        try: return rd(name)
        finally: P.ROOT = SM
    P.read_tile = read; P.ROOT = SM; got = P.make(count, tiles[k::n], int(os.environ.get('SEED', 100)) + k); print(len(got), 'made', flush=True)


def far():
    """extra pictures more than 60 m away from every test picture"""
    T = [json.load(open(ROOT / f'pics/{f.stem}.json')) for f in (ROOT / 'marks').glob('*.png') if held(f.stem)]; ok = []
    for f in sorted((SM / 'pics').glob('*.json')):
        d = json.load(open(f))
        if all(t['city'] != d['city'] or math.dist(t['at'][:2], d['at'][:2]) > 60 for t in T): ok.append(f.stem)
    return ok


def old(i):
    """from the older parts around downtown Melbourne: 'old' to learn from, 'check' (one tile in five) kept apart"""
    if not i.startswith('melbourne'): return None
    x, y = map(int, i.split('-')[1].split('x')); return None if 12 <= x <= 18 and 9 <= y <= 13 else 'check' if (x + 2 * y) % 5 == 0 else 'old'


def half(a, how=Image.BOX): im = Image.fromarray(a); return np.asarray(im.resize((im.width // 2, im.height // 2), how))


def teach(name='round8'):
    """<root>/small/set.npz: picture, answer (0-255) and what counts, at 8 px/m. Marked pictures keep the marks"""
    if D == 'cuda': torch.cuda.set_per_process_memory_fraction(min(1, 4e9 / torch.cuda.get_device_properties(0).total_memory))
    net = learn.Net(False).to(D); net.load_state_dict(torch.load(ROOT / f'model/{name}.pt', map_location=D)); net.eval(); lab = [f.stem for f in sorted((ROOT / 'pics').glob('*.jpg'))]; marked = {f.stem for f in (ROOT / 'marks').glob('*.png')}
    # unmarked lab pictures close to a test picture are left out as well
    T = [json.load(open(ROOT / f'pics/{i}.json')) for i in marked if held(i)]; near = lambda i: any(t['city'] == d['city'] and math.dist(t['at'][:2], d['at'][:2]) <= 60 for d in [json.load(open(ROOT / f'pics/{i}.json'))] for t in T)
    L = [(ROOT, i) for i in lab if not (i in marked and held(i)) and (i in marked or not near(i))] + [(SM, i) for i in far()]; X, Y, K, N, t = [], [], [], [], time.time(); was = {}; info = SM / 'set.txt'
    if (SM / 'set.npz').exists() and info.exists() and info.read_text() == name: Z = np.load(SM / 'set.npz'); was = dict(zip([n.split(' ')[1] for n in Z['n'] if not n.startswith('mark')], zip(Z['x'], Z['y'], Z['k'])))  # marked by this same model before
    for q, (r, i) in enumerate(L):
        if i in was and not (r == ROOT and i in marked): a = was[i]; X.append(a[0]); Y.append(a[1]); K.append(a[2]); N.append((f'{old(i)} ' if r == SM and old(i) else 'big ') + i); continue
        im = Image.open(r / f'pics/{i}.jpg').convert('RGB'); kind = np.array(grey(r / f'pics/{i}_wall.png'))
        if r == ROOT and i in marked: p = (grey(ROOT / f'marks/{i}.png') > 127) * 255.
        else: p = learn.look(net, im, kind); p = np.where(kind == 255, p, np.clip(p - .25, 0, 1)) * 255  # the big model is only trusted on roofs from .75
        X.append(half(np.asarray(im))); Y.append(half(p.astype(np.uint8))); K.append(kind[::2, ::2]); N.append(('mark ' if r == ROOT and i in marked else f'{old(i)} ' if r == SM and old(i) else 'big ') + i)
        if q % 200 == 0: print(q, 'of', len(L), round(time.time() - t), 's', flush=True)
    np.savez(SM / 'set.npz', x=np.stack(X), y=np.stack(Y), k=np.stack(K), n=np.array(N)); info.write_text(name); print(len(L), 'pictures,', sum(n[0] == 'm' for n in N), 'marked by hand', flush=True)


def soften(x, pxm):
    """x holds 8 px/m; lose what a photo of pxm pixels per metre would not have"""
    z = x.shape[-2:]; return F.interpolate(F.interpolate(x, scale_factor=pxm / PXM, mode='bilinear', align_corners=False, antialias=True), size=z, mode='bilinear', align_corners=False)


def batch(X, Y, K, own, brick, n, S):
    """random cuts, sizes, slants, sharpness and light, all on the graphics card"""
    m = X.shape[0]; u = torch.rand(n, device=D); any_ = lambda t: t[torch.randint(len(t), (n,), device=D)]; ix = torch.where(u < .25, any_(own), torch.where(u < .5, any_(brick), torch.randint(m, (n,), device=D))); r = lambda a, b: torch.empty(n, device=D).uniform_(a, b); H, W = X.shape[1:3]
    k = torch.exp(r(math.log(.6), math.log(1.5))); sx, sy = S / W * k, S / H * k; fl = (torch.rand(n, device=D) < .5) * 2. - 1; sl = r(-.25, .25) * (torch.rand(n, device=D) < .5); cx, cy = r(-1, 1) * (1 - sx).clamp(min=0), r(-1, 1) * (1 - sy).clamp(min=0)
    A = torch.zeros(n, 2, 3, device=D); A[:, 0, 0] = sx * fl; A[:, 0, 1] = sl * sx * .5; A[:, 0, 2] = cx; A[:, 1, 0] = sl * sy; A[:, 1, 1] = sy; A[:, 1, 2] = cy; g = F.affine_grid(A, (n, 1, S, S), align_corners=False)
    x = F.grid_sample(X[ix].permute(0, 3, 1, 2).float() / 255, g, mode='bilinear', align_corners=False); y = F.grid_sample(Y[ix][:, None].float() / 255, g, align_corners=False); w = (F.grid_sample((K[ix][:, None] > 0).float(), g, mode='nearest', align_corners=False) > .5).float()
    x = soften(x, random.uniform(4.5, 8)); g1 = x.mean(1, keepdim=True); q = lambda a, b: r(a, b)[:, None, None, None]
    x = torch.lerp(x, g1.expand_as(x), (torch.rand(n, 1, 1, 1, device=D) < .2) * q(.3, 1)); x = ((x - .5) * q(.65, 1.4) + .5 + q(-.2, .12)) * torch.empty(n, 3, 1, 1, device=D).uniform_(.88, 1.12); 
    # hard light: walls in deep shade, and photos that are nearly white
    v = torch.rand(n, 1, 1, 1, device=D); shade = x.clamp(0, 1) * q(.3, .75) * torch.cat([q(.85, 1), q(.92, 1), q(.95, 1.1)], 1); white = 1 - (1 - x.clamp(0, 1)) * q(.35, .8); x = torch.where(v < .2, shade, torch.where(v > .88, white, x)); x = x + torch.randn_like(x) * q(0, .02); return x.clamp(0, 1) * 2 - 1, y, w


WRONG = ('09x10-991482571', '12x14-991316653', '17x15-991386897')  # seen by eye: the big model marks a bridge, brick piers and a smeared brick wall


def sure(X, Y, K, N):
    """brick coloured spots the big model calls glass do not count: it is often wrong there"""
    n = 0
    for i in range(len(X)):
        if N[i].startswith('mark'): continue
        x = X[i].permute(2, 0, 1)[None].float(); d = F.avg_pool2d(x[:, 0:1] - x[:, 2:3], 5, 1, 2)[0, 0]; m = (d > 30) & (Y[i] >= 64); n += int(m.sum()); K[i][m] = 0
    print(f'{n / K.numel():.2%} left out as unsure', flush=True)


def train(size, steps, bs=16, S=256, out=None):
    out = out or size; Z = np.load(SM / 'set.npz'); use = np.array([not n.startswith('check') and not n.endswith(WRONG) for n in Z['n']]); N = Z['n'][use]; X, Y, K = (torch.from_numpy(Z[k][use]).to(D) for k in 'xyk'); own, brick = (torch.tensor([i for i, n in enumerate(N) if n.startswith(w)], device=D) for w in ('mark', 'old')); sure(X, Y, K, N); torch.manual_seed(zlib.crc32(out.encode())); net = Small(SIZES[size]).to(D).to(memory_format=torch.channels_last); ema = Small(SIZES[size]).to(D).eval(); ema.load_state_dict(net.state_dict())
    o = torch.optim.AdamW(net.parameters(), lr=2e-3, weight_decay=.01); sch = torch.optim.lr_scheduler.LambdaLR(o, lambda i: min(1, (i + 1) / 300) * .5 * (1 + math.cos(math.pi * i / steps)) + .003); L = 0; t = time.time(); print(size, sum(p.numel() for p in net.parameters()), 'numbers,', len(X), 'pictures', flush=True)
    for i in range(steps):
        with torch.no_grad(): x, y, w = batch(X, Y, K, own, brick, bs, S)
        with torch.autocast(D, torch.bfloat16, enabled=D == 'cuda'): r = net(x.to(memory_format=torch.channels_last))
        r = r.float(); p = torch.sigmoid(r); loss = (F.binary_cross_entropy_with_logits(r, y, reduction='none') * w).sum() / w.sum().clamp(min=1) + .5 * (1 - (2 * (p * y * w).sum() + 1) / ((p * p * w).sum() + (y * y * w).sum() + 1)); o.zero_grad(); loss.backward(); nn.utils.clip_grad_norm_(net.parameters(), 1.); o.step(); sch.step(); L += loss.detach()
        with torch.no_grad():
            f = min(.999, (i + 1) / (i + 20))
            for a, b in zip(ema.state_dict().values(), net.state_dict().values()): a.lerp_(b, 1 - f) if a.dtype.is_floating_point else a.copy_(b)
        if (i + 1) % 1000 == 0: print(size, 'step', i + 1, 'loss', round(float(L) / 1000, 4), round(time.time() - t), 's', flush=True); L = 0
    torch.save(ema.state_dict(), SM / f'{out}.pt'); print(out, 'done', flush=True)


def small(size): n = Small(SIZES[size[0]]).to(D); n.load_state_dict(torch.load(SM / f'{size}.pt', map_location=D)); return n.eval()


@torch.no_grad()
def look(net, x):
    """x: 1x3xHxW, 0-1, at 8 px/m. Once, not mirrored as well: as the app would"""
    return torch.sigmoid(net(x * 2 - 1).float())


def groups():
    """the test pictures. A building site in Melbourne where nobody can tell glass from netting is left out"""
    T = [f.stem for f in sorted((ROOT / 'marks').glob('*.png')) if held(f.stem) and f.stem != 'melbourne-15x13-916657288']; bare = [i for i in T if i.startswith('hongkong') and (grey(ROOT / f'marks/{i}.png') > 127).mean() < .06]
    return {'Melbourne': [i for i in T if i[0] == 'm'], 'Hong Kong': [i for i in T if i[0] == 'h' and i not in bare]}, bare


@torch.no_grad()
def score(sizes, pxm=6.7, big='round8', sheet=None):
    """right / found against the marks, and how much bare wall is called glass. pxm: how sharp the photo is"""
    if D == 'cuda': torch.cuda.set_per_process_memory_fraction(min(1, 4e9 / torch.cuda.get_device_properties(0).total_memory))
    G, bare = groups(); use = [i for g in G.values() for i in g] + bare; net = learn.Net(False).to(D); net.load_state_dict(torch.load(ROOT / f'model/{big}.pt', map_location=D)); net.eval(); R = {'big, sharp photo': {}, 'big': {}, **{k: {} for k in sizes}}; S = {k: small(k) for k in sizes}; Y = {i: grey(ROOT / f'marks/{i}.png') > 127 for i in use}
    for i in use:
        im = Image.open(ROOT / f'pics/{i}.jpg').convert('RGB'); kind = grey(ROOT / f'pics/{i}_wall.png'); x = torch.from_numpy(half(np.asarray(im)).copy()).permute(2, 0, 1)[None].to(D).float() / 255; x = soften(x, pxm); up = lambda v: F.interpolate(v, scale_factor=2, mode='bilinear', align_corners=False)
        R['big, sharp photo'][i] = learn.firm(learn.look(net, im, kind), kind); R['big'][i] = learn.firm(learn.look(net, Image.fromarray((up(x)[0].permute(1, 2, 0).clamp(0, 1) * 255).byte().cpu().numpy()), kind), kind)
        for k, n in S.items(): R[k][i] = learn.firm((up(look(n, x))[0, 0].cpu().numpy()) * (kind > 0), kind)
    print(f'photo of {pxm} pixels per metre')
    for k, m in R.items():
        o = []
        for g, L in G.items(): q = sum(np.array([(m[i] & Y[i]).sum(), (m[i] & ~Y[i]).sum(), (~m[i] & Y[i]).sum()], float) for i in L); o.append(f'{g} ({len(L)}) right {q[0] / (q[0] + q[1]):.3f} found {q[0] / (q[0] + q[2]):.3f}')
        o.append('bare wall called glass ' + ' '.join(f'{(m[i] & ~Y[i] & (grey(ROOT / f"pics/{i}_wall.png") == 255)).sum() / (~Y[i] & (grey(ROOT / f"pics/{i}_wall.png") == 255)).sum():.3f}' for i in bare)); print(f'{k:17}', ' | '.join(o), flush=True)
    if sheet:
        from PIL import ImageDraw
        w, h, c = 480, 360, ['photo'] + list(R)[1:]; I = Image.new('RGB', (w * len(c), h * len(use))); d = ImageDraw.Draw(I)
        for r, i in enumerate(use):
            im = np.asarray(Image.open(ROOT / f'pics/{i}.jpg').convert('RGB')).astype(float)
            for q, k in enumerate(c):
                o = im.copy()
                if q:
                    for z, col in ((R[k][i] & Y[i], (40, 220, 60)), (Y[i] & ~R[k][i], (255, 40, 40)), (R[k][i] & ~Y[i], (255, 210, 0))): o[z] = o[z] * .5 + np.array(col) * .5
                I.paste(Image.fromarray(o.astype(np.uint8)).resize((w, h)), (q * w, r * h)); d.text((q * w + 5, r * h + 4), f'{k} {i[-9:]}', fill='yellow')
        I.save(sheet, quality=88)


@torch.no_grad()
def check(sizes, sheet=None):
    """older buildings from tiles never learned from, against the big model's marks (it is not always right). In normal light, deep shade and nearly white"""
    Z = np.load(SM / 'set.npz'); ix = [i for i, n in enumerate(Z['n']) if n.startswith('check')]; X, Y, K = (torch.from_numpy(Z[k][ix]).to(D) for k in 'xyk'); print(len(ix), 'pictures')
    light = {'normal': lambda x: x, 'shade': lambda x: x * .45, 'washed out': lambda x: 1 - (1 - x) * .5}; keep = {}
    for k in sizes:
        net = small(k); o = []
        for l, f in light.items():
            t = np.zeros(6)
            for i in range(len(ix)):
                x = f(X[i].permute(2, 0, 1)[None].float() / 255); p = look(net, soften(x, 6.7))[0, 0] > .5; w = K[i] == 255; y = Y[i] >= 128; bare = w & (F.max_pool2d((Y[i] >= 64).float()[None, None], 9, 1, 4)[0, 0] == 0); warm = bare & (X[i][..., 0].int() - X[i][..., 2].int() > 25); t += np.array([(p & y & w).sum().item(), (p & w).sum().item(), (y & w).sum().item(), (p & bare).sum().item(), bare.sum().item(), 0]); keep[k, l, i] = (p & w).cpu().numpy(); t[5] += (p & warm).sum().item()
            o.append(f'{l}: right {t[0] / t[1]:.3f} found {t[0] / t[2]:.3f} bare wall called glass {t[3] / t[4]:.4f}')
        print(f'{k:5}', ' | '.join(o), flush=True)
    return X.cpu().numpy(), Y.cpu().numpy(), keep, [Z['n'][i] for i in ix]


def export(size, pic='hongkong-29x07-978712583'):
    """<root>/small/speed/<size>.json and .bin for speed.html: a list of steps and the numbers, plus one picture with torch's answer to compare with"""
    net = small(size).cpu().float(); steps, blob, at = [], [], 0; reg = {}
    def put(w, b):  # weights as 4x4 blocks: [out4][in4][ky][kx] column = input channel, row = output channel
        nonlocal at
        o, i, k, _ = w.shape; O, I = -(-o // 4), -(-i // 4); W = np.zeros((O * 4, I * 4, k, k), np.float32); W[:o, :i] = w; W = W.reshape(O, 4, I, 4, k, k).transpose(0, 2, 4, 5, 3, 1); B = np.zeros(O * 4, np.float32); B[:o] = b; r = (at, at + W.size); blob.extend([W.ravel(), B]); at += W.size + B.size; return r
    def conv(src, dst, c, bn=None, relu=False, down=0, add=None):
        w, b = c.weight.detach().numpy(), c.bias.detach().numpy() if c.bias is not None else np.zeros(c.out_channels)
        if bn is not None: g = (bn.weight / (bn.running_var + bn.eps).sqrt()).detach().numpy(); w = w * g[:, None, None, None]; b = b * g + (bn.bias.detach().numpy() - bn.running_mean.numpy() * g)
        q = put(w, b); steps.append({'op': 'conv', 'in': src, 'out': dst, 'ci': c.in_channels, 'co': c.out_channels, 'k': c.kernel_size[0], 'stride': c.stride[0], 'dil': c.dilation[0], 'relu': relu, 'w': q[0], 'b': q[1]})
    n = [0]
    def seq(src, m):
        for q in (m if isinstance(m[0], nn.Sequential) else [m]): n[0] += 1; d = f't{n[0]}'; conv(src, d, q[0], q[1], True); src = d
        return src
    def one(src, c): n[0] += 1; d = f't{n[0]}'; conv(src, d, c); return d
    def upadd(small_, big): n[0] += 1; d = f't{n[0]}'; steps.append({'op': 'upadd', 'in': small_, 'big': big, 'out': d}); return d
    a = seq('x', net.d1); b = seq(a, net.d2); c = seq(b, net.d3); d = seq(c, net.d4); e = seq(d, net.d5)
    d = seq(upadd(one(e, net.t5), one(d, net.s4)), net.u4); c = seq(upadd(one(d, net.t4), one(c, net.s3)), net.u3); b = seq(upadd(one(c, net.t3), one(b, net.s2)), net.u2); a = seq(upadd(one(b, net.t2), one(a, net.s1)), net.u1); f = seq('x', net.f)
    steps.append({'op': 'upcat', 'in': a, 'big': f, 'out': 'cat'}); o = seq('cat', net.o[0]); conv(o, 'y', net.o[1]); out = SM / 'speed'; out.mkdir(exist_ok=True); np.concatenate(blob).astype(np.float32).tofile(out / f'{size}.bin'); json.dump(steps, open(out / f'{size}.json', 'w'))
    im = half(np.asarray(Image.open(ROOT / f'pics/{pic}.jpg').convert('RGB'))); x = torch.from_numpy(im.copy()).permute(2, 0, 1)[None].float() / 255
    with torch.no_grad(): y = net(x * 2 - 1)[0, 0].numpy()
    np.concatenate([im, np.full((*im.shape[:2], 1), 255, np.uint8)], 2).tofile(out / 'x.bin'); y.astype(np.float32).tofile(out / f'{size}-y.bin'); print(size, len(steps), 'steps,', round(at * 4 / 1e6, 1), 'MB as 32-bit numbers')
    import shutil; shutil.copy2(Path(__file__).with_name('speed.html'), out / 'index.html')


if __name__ == '__main__':
    a = sys.argv[1:]; SM.mkdir(exist_ok=True)
    if a[0] == 'pictures': pics(a[1], int(a[2]), a[3])
    elif a[0] == 'teach': teach(*a[1:])
    elif a[0] == 'train': train(a[1], int(a[2]), out=a[3] if len(a) > 3 else None)
    elif a[0] == 'score': score(a[1:], float(os.environ.get('SHARP', 6.7)), sheet=os.environ.get('SHEET'))
    elif a[0] == 'check': check(a[1:])
    elif a[0] == 'speed': [export(k) for k in a[1:]]
