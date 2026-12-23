"""Pictures of buildings from an open 3D city model, for marking windows. No Google content in here.

  python pictures.py 40                       40 pictures from random downtown tiles
  python pictures.py 40 Tile_+015_+011        ... from this tile
  python pictures.py 60 hongkong             60 pictures from random Kowloon tiles
  python pictures.py faces                    adds missing _face.png files

Each picture looks straight at a wall, a little from above, in metres (no perspective). What lies more
than 12 m in front of that wall is left out, so the house across the street is not in the way.
<root>/pics/<id>.jpg   the picture, 16 pixels per metre
<root>/pics/<id>.json  where it was taken: enough to take it again, or to carry a mask back onto the model
<root>/pics/<id>_wall.png  white = wall (steep surface), grey = other surface, black = nothing there
<root>/pics/<id>_face.png  red = the way the surface faces, green = how deep it lies: tells walls apart on the page
"""
import json, os, sys, time, zipfile
from pathlib import Path
import moderngl, numpy as np
from PIL import Image
Image.MAX_IMAGE_PIXELS = None

ROOT = Path(os.environ.get('GLASSMARK_ROOT', 'F:/dclscape-glass'))
PXM, W, H, SS = 16, 960, 720, 2  # pixels per metre, picture size, drawn this much larger first
FRONT, BACK = 12.0, 45.0  # metres before and behind the wall point that are drawn
LEAST, FULL = 5000, .5  # a tile needs this many tall wall pieces, a picture this share of wall (small.py asks for less where buildings are low)
# downtown and Southbank / Docklands: 500 m tiles with tall buildings. The other parts are mostly houses, parks and sheds
CBD = [f'Tile_+{x:03d}_+{y:03d}' for x in range(12, 19) for y in range(9, 14)]
HK = 'hongkong/'  # Hong Kong tiles are called hongkong/Tile_+003_+005: Kowloon, 250 m, one zip each
CREDIT = {'melbourne': 'City of Melbourne 3D Textured Mesh 2018, CC BY 4.0', 'hongkong': '3D Photo-realistic Model, Planning Department, HKSAR Government, via DATA.GOV.HK'}


def read_tile(name):
    if name.startswith(HK): n = name[len(HK):]; z = zipfile.ZipFile(ROOT / f'{name}.zip'); pre = base = f'{n}/{n}'
    else: z = zipfile.ZipFile(ROOT / 'melbourne/CoM_3D_Mesh_2018_OBJ.zip'); pre = f'CoM_3D_Mesh_2018_OBJ/Data/{name}/{name}_L20'; base = pre
    names = set(z.namelist()); V, T, F, cur = [], [], {}, None
    for ln in z.read(pre + '.obj').split(b'\n'):
        if ln.startswith(b'v '): V.append(ln[2:])
        elif ln.startswith(b'vt '): T.append(ln[3:])
        elif ln.startswith(b'usemtl'): cur = F.setdefault(ln.split()[1].decode(), [])
        elif ln.startswith(b'f '): cur.append(ln[2:])
    num = lambda L, n: np.array(b' '.join(L).split(), np.float64).reshape(len(L), -1)[:, :n]
    V, T = num(V, 3), num(T, 2); parts = []
    for m, f in F.items():
        img = f'{base}_{m.rsplit("_", 1)[-1]}.jpg'
        if not f or img not in names: continue
        ix = np.array(b' '.join(f).replace(b'/', b' ').split(), np.int64).reshape(len(f), 3, -1) - 1
        with z.open(img) as h: tex = np.asarray(Image.open(h).convert('RGB'))
        parts.append((V[ix[..., 0]].astype(np.float32), T[ix[..., 1]].astype(np.float32), tex))
    return parts


class Tile:
    def __init__(s, name, gl, parts=None):
        s.name, s.gl = name, gl; parts = parts or read_tile(name); s.P = np.concatenate([p[0] for p in parts])
        n = np.cross(s.P[:, 1] - s.P[:, 0], s.P[:, 2] - s.P[:, 0]); a = np.linalg.norm(n, axis=1); s.N = n / np.maximum(a, 1e-9)[:, None]; s.A = a / 2; s.C = s.P.mean(1); s.draws = []; i = 0
        for p, uv, tex in parts:
            nn = np.repeat(s.N[i:i + len(p)], 3, 0).astype('f4'); i += len(p)
            vb = gl.ctx.buffer(np.concatenate([p.reshape(-1, 3), uv.reshape(-1, 2), nn], 1).astype('f4').tobytes())
            t = gl.ctx.texture((tex.shape[1], tex.shape[0]), 3, tex[::-1].tobytes(), alignment=1); t.build_mipmaps(); t.filter = (moderngl.LINEAR_MIPMAP_LINEAR, moderngl.LINEAR); t.anisotropy = 16
            s.draws.append((gl.ctx.vertex_array(gl.prog, [(vb, '3f 2f 3f', 'p', 'uv', 'n')]), vb, t))
        # ground height every 10 m, to know how far up a wall is
        g = (s.C[:, :2] // 10).astype(int); s.g0 = g.min(0); q = g - s.g0; s.gs = q.max(0) + 1; k = q[:, 0] * s.gs[1] + q[:, 1]; lo = np.full(s.gs.prod(), 1e9); np.minimum.at(lo, k, s.C[:, 2]); lo = lo.reshape(s.gs)
        pad = np.pad(lo, 4, mode='edge'); s.ground = np.min([pad[4 + i:4 + i + lo.shape[0], 4 + j:4 + j + lo.shape[1]] for i in range(-4, 5) for j in range(-4, 5)], 0)

    def up(s): q = (s.C[:, :2] // 10).astype(int) - s.g0; return s.C[:, 2] - s.ground[q[:, 0], q[:, 1]]

    def free(s):
        for v, b, t in s.draws: v.release(); b.release(); t.release()


class GL:
    def __init__(s):
        s.ctx = moderngl.create_standalone_context(); s.prog = s.ctx.program(
            vertex_shader='#version 330\nuniform mat4 m; in vec3 p; in vec2 uv; in vec3 n; out vec2 t; out vec3 w; void main() { gl_Position = m * vec4(p, 1.); t = uv; w = n; }',
            fragment_shader='#version 330\nuniform sampler2D s; in vec2 t; in vec3 w; layout(location=0) out vec4 c; layout(location=1) out vec4 k; void main() { c = vec4(texture(s, t).rgb, 1.); k = vec4(abs(w.z) < .5 ? 1. : .5, fract(atan(w.y, w.x) / 6.2831853 + 1.), gl_FragCoord.z, 1.); }')
        z = (W * SS, H * SS); s.col, s.kind = s.ctx.texture(z, 4), s.ctx.texture(z, 4); s.fb = s.ctx.framebuffer([s.col, s.kind], s.ctx.depth_renderbuffer(z))

    def shoot(s, tile, at, f):
        """at: point in the middle; f: looking direction. Returns picture, kind (0 nothing, 128 other, 255 wall), face"""
        f = np.asarray(f, float); r = np.array([f[1], -f[0], 0]); r /= np.linalg.norm(r); u = np.cross(r, f); at = np.asarray(at, float)
        hw, hh = W / PXM / 2, H / PXM / 2; m = np.eye(4); m[0, :3], m[1, :3] = r / hw, u / hh; m[2, :3] = f * 2 / (FRONT + BACK); m[:2, 3] = -m[:2, :3] @ at; m[2, 3] = -m[2, :3] @ at - (BACK - FRONT) / (BACK + FRONT)
        s.fb.use(); s.fb.clear(0, 0, 0, 0, depth=1.); s.ctx.enable(moderngl.DEPTH_TEST | moderngl.CULL_FACE); s.prog['m'].write(m.T.astype('f4').tobytes())
        for v, _, t in tile.draws: t.use(0); v.render()
        im = lambda t: Image.frombytes('RGBA', (W * SS, H * SS), t.read()).transpose(Image.FLIP_TOP_BOTTOM); k = im(s.kind).resize((W, H), Image.NEAREST).split(); return im(s.col).convert('RGB').resize((W, H), Image.LANCZOS), k[0], Image.merge('RGB', (k[1], k[2], k[0]))


def spots(tile, n, R):
    """wall points, big walls more often, none close to one already taken; each with the way its wall faces"""
    up = tile.up(); lo, hi = tile.C.min(0), tile.C.max(0); ok = (np.abs(tile.N[:, 2]) < .4) & (up > 8) & (tile.C[:, :2] > lo[:2] + 32).all(1) & (tile.C[:, :2] < hi[:2] - 32).all(1); ix = np.flatnonzero(ok); p = tile.A[ix] / tile.A[ix].sum(); got = []
    if len(ix) < LEAST: return  # hardly any tall buildings here
    for i in R.choice(ix, min(len(ix), 250), p=p):
        if len(got) >= n: return
        c = tile.C[i]; near = ix[(np.abs(tile.C[ix] - c) < 9).all(1)]; near = near[tile.N[near] @ tile.N[i] > .3]
        if not len(near): continue
        m = (tile.N[near] * tile.A[near, None]).sum(0); m[2] = 0; share = np.linalg.norm(m) / tile.A[near].sum()
        if share < .55: continue  # trees, scaffolding: faces every way
        m /= np.linalg.norm(m)
        if any(np.linalg.norm(c - a) < 38 and m @ b > .5 for a, b in got): continue
        good = yield c, m
        if good: got.append((c, m))


def make(count, tiles=None, seed=None):
    out = ROOT / 'pics'; out.mkdir(parents=True, exist_ok=True); R = np.random.default_rng(seed); gl = GL(); made = []; tiles = [f'{HK}{f.stem}' for f in sorted((ROOT / 'hongkong').glob('*.zip'))] if tiles == ['hongkong'] else tiles; assert tiles is None or len(tiles), 'no Hong Kong tiles in hongkong/'; tiles = list(R.permutation(tiles or CBD)); per = max(2 if tiles[0].startswith(HK) else 4, -(-count // len(tiles)))
    for name in tiles:
        if len(made) >= count: break
        city = 'hongkong' if name.startswith(HK) else 'melbourne'; t = Tile(name, gl); g = spots(t, per, R); k = 0
        try:
            c, m = next(g)
            while True:
                e = np.radians(R.choice([4, 12, 12, 12, 30])); a = np.arctan2(-m[1], -m[0]) + np.radians(R.normal(0, 6)); f = [np.cos(a) * np.cos(e), np.sin(a) * np.cos(e), -np.sin(e)]; im, kind, face = gl.shoot(t, c, f); q = np.asarray(kind)
                ok = (q == 255).mean() > FULL and (q == 0).mean() < .75 - FULL and len(made) < count
                if ok:
                    i = f'{city}-{name.split("/")[-1][5:].replace("+0", "").replace("_", "x")}-{int(time.time() * 1000) % 10 ** 9:09d}'; im.save(out / f'{i}.jpg', quality=93); kind.save(out / f'{i}_wall.png'); face.save(out / f'{i}_face.png')
                    json.dump({'id': i, 'city': city, 'tile': str(name), 'at': [round(float(v), 3) for v in c], 'dir': [round(float(v), 5) for v in f], 'pxm': PXM, 'front': FRONT, 'back': BACK, 'credit': CREDIT[city]}, open(out / f'{i}.json', 'w')); made.append(i); k += 1
                c, m = g.send(ok)
        except StopIteration: pass
        print(name, k, 'pictures', flush=True); t.free()
    return made


def faces():
    todo = {}
    for f in (ROOT / 'pics').glob('*.json'):
        if not (ROOT / f'pics/{f.stem}_face.png').exists(): d = json.load(open(f)); todo.setdefault(d['tile'], []).append(d)
    gl = GL()
    for name, L in todo.items():
        t = Tile(name, gl)
        for d in L: gl.shoot(t, d['at'], d['dir'])[2].save(ROOT / f"pics/{d['id']}_face.png")
        t.free(); print(name, len(L), 'faces', flush=True)


if __name__ == '__main__':
    a = sys.argv[1:]
    if a == ['faces']: faces()
    else: make(int(a[0]) if a else 40, a[1:] or None)
