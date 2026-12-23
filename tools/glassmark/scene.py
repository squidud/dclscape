"""Shows what the current model makes of a real scene: downtown Chicago, in the map tiles the app shows.

  python scene.py          with the current model
Called by learn.py after every round. For looking at only: the tiles are loaded fresh each time (scene.mjs),
held in memory and dropped. Never learn from them, mark them, or let a score or a choice of model depend on them.
<root>/scene/r<round>_<view>.jpg with the marks, <root>/scene/photo_<view>.jpg the same view without
"""
import io, json, math, subprocess, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
import moderngl, numpy as np, torch
from PIL import Image
import learn, pictures as P
from pictures import PXM, W, H
VW, VH, FAR = 1600, 900, 650.  # picture size; walls further away than this many metres are left alone


def load():
    """{view: (parts, camera)} from the app"""
    got = {}

    class In(BaseHTTPRequestHandler):
        def log_message(s, *a): pass
        def ok(s): s.send_response(200); s.send_header('Access-Control-Allow-Origin', '*'); s.send_header('Access-Control-Allow-Headers', '*'); s.send_header('Access-Control-Allow-Private-Network', 'true'); s.send_header('Content-Length', '0'); s.end_headers()
        def do_OPTIONS(s): s.ok()
        def do_POST(s):
            u = urlparse(s.path); q = parse_qs(u.query); b = s.rfile.read(int(s.headers['Content-Length'])); v = got.setdefault(int(q['shot'][0]), [[], None])
            if u.path == '/mesh':
                n = int(q['n'][0]); a = np.frombuffer(b[:n * 20], np.float32).reshape(-1, 3, 5); tex = np.asarray(Image.open(io.BytesIO(b[n * 20:])).convert('RGB')); v[0].append((a[..., :3].copy(), a[..., 3:].copy(), tex))
            else: v[1] = json.loads(b)
            s.ok()

    class Server(ThreadingHTTPServer): request_queue_size = 128  # the page sends many at once
    srv = Server(('127.0.0.1', 0), In); threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        p = subprocess.Popen(['node', str(Path(__file__).with_name('scene.mjs')), str(srv.server_port)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, creationflags=0x08000000 if sys.platform == 'win32' else 0); stop = threading.Timer(900, p.kill); stop.start()
        for ln in p.stdout: print(ln.rstrip()[:400], flush=True)
        p.wait(); stop.cancel()
    finally: srv.shutdown()
    return {k: v for k, v in got.items() if v[0] and v[1]}


def camera(d, fov):
    f = np.array(d, float); f /= np.linalg.norm(f); r = np.cross(f, [0, 0, 1.]); r /= np.linalg.norm(r); m = np.eye(4); m[0, :3], m[1, :3], m[2, :3] = r, np.cross(r, f), -f
    n, z, t = 3., 4000., math.tan(math.radians(fov) / 2); p = np.zeros((4, 4)); p[0, 0], p[1, 1], p[2, 2], p[2, 3], p[3, 2] = VH / VW / t, 1 / t, -(z + n) / (z - n), -2 * z * n / (z - n), -1; return p @ m


def view(gl, prog, fb, T, tile, cam):
    fb.use(); fb.clear(0, 0, 0, 0, depth=1.); gl.ctx.enable(moderngl.DEPTH_TEST | moderngl.CULL_FACE); prog['m'].write(camera(cam['dir'], cam['fov'] * .95).T.astype('f4').tobytes())
    for _, b, t in tile.draws: va = gl.ctx.vertex_array(prog, [(b, '3f 2f 3f', 'p', 'uv', 'n')]); t.use(0); va.render(); va.release()
    g = lambda t, d: np.frombuffer(t.read(), d).reshape(VH, VW, 4)[::-1].copy(); return g(T[0], np.uint8)[..., :3], g(T[1], np.float32)[..., :3], g(T[2], np.float32)


def windows(net, gl, tile, pos, nrm):
    """looks squarely at every wall spot in view, picture by picture, just as on the page"""
    S = np.zeros(len(pos), np.float32); N = np.zeros(len(pos), np.float32); e = math.radians(12); looks = 0; use = (np.abs(nrm[:, 2]) < .6) & (np.linalg.norm(pos, axis=1) < FAR)
    az = np.arctan2(-nrm[:, 1], -nrm[:, 0]); sw, sh = (W - 160) / PXM, (H - 160) / PXM; k8 = np.round(az / (math.pi / 4)).astype(int) % 8
    # the city's own street directions first: the square view of most walls
    grid = np.median((az[use] + math.pi / 4) % (math.pi / 2)) - math.pi / 4 if use.any() else 0; k8 = np.round((az - grid) / (math.pi / 4)).astype(int) % 8
    for k in range(8):
        a = k * math.pi / 4 + grid; f = np.array([math.cos(a) * math.cos(e), math.sin(a) * math.cos(e), -math.sin(e)]); r = np.array([f[1], -f[0], 0]); r /= np.linalg.norm(r); u = np.cross(r, f); ix = np.flatnonzero(use & (k8 == k))
        if not len(ix): continue
        q = np.stack([pos[ix] @ r / sw, pos[ix] @ u / sh, pos[ix] @ f / 30], 1); key, of, cnt = np.unique(np.floor(q).astype(int), axis=0, return_inverse=True, return_counts=True); of = of.reshape(-1)
        for c in np.flatnonzero(cnt > 60):
            at = r * (key[c, 0] + .5) * sw + u * (key[c, 1] + .5) * sh + f * (key[c, 2] * 30 + P.FRONT); im, kind, face = gl.shoot(tile, at, f); kd = np.asarray(kind)
            m = learn.look(net, im, kd); m = m * learn.firm(m, kd); looks += 1; D = np.asarray(face)[..., 1].astype(float) / 255 * (P.FRONT + P.BACK) - P.FRONT
            j = ix[of == c]; d = pos[j] - at; x = np.clip(((d @ r) * PXM + W / 2).astype(int), 0, W - 1); y = np.clip((H / 2 - (d @ u) * PXM).astype(int), 0, H - 1); ok = np.abs(D[y, x] - d @ f) < 1.2; S[j[ok]] += m[y, x][ok]; N[j[ok]] += 1
    return S / np.maximum(N, 1) > .5, looks, float((N[use] > 0).mean()) if use.any() else 0.


def draw(net, rnd, marked):
    print('scene: loading Chicago', flush=True); t0 = time.time()
    if learn.D == 'cuda': torch.cuda.empty_cache()  # the app needs the card now
    shots = load(); t1 = time.time()
    if not shots: raise RuntimeError('the app gave no tiles')
    out = P.ROOT / 'scene'; out.mkdir(exist_ok=True); gl = P.GL(); ctx = gl.ctx
    prog = ctx.program(vertex_shader='#version 330\nuniform mat4 m; in vec3 p; in vec2 uv; in vec3 n; out vec2 t; out vec3 w; out vec3 q; void main() { gl_Position = m * vec4(p, 1.); t = uv; w = n; q = p; }',
                       fragment_shader='#version 330\nuniform sampler2D s; in vec2 t; in vec3 w; in vec3 q; layout(location=0) out vec4 c; layout(location=1) out vec4 a; layout(location=2) out vec4 b; void main() { c = vec4(texture(s, t).rgb, 1.); a = vec4(q, 1.); b = vec4(w, 1.); }')
    T = [ctx.texture((VW, VH), 4), ctx.texture((VW, VH), 4, dtype='f4'), ctx.texture((VW, VH), 4, dtype='f4')]; fb = ctx.framebuffer(T, ctx.depth_renderbuffer((VW, VH))); k = 0
    for i in sorted(shots):
        parts, cam = shots.pop(i); i = k; k += 1; tile = P.Tile('chicago', gl, parts); rgb, p, n = view(gl, prog, fb, T, tile, cam); on = n[..., 3] > 0; glass, looks, seen = windows(net, gl, tile, p[on], n[on][:, :3]); m = np.zeros(on.shape, bool); m[on] = glass
        im = rgb.astype(float); im[m] = im[m] * .45 + np.array([255, 30, 20]) * .55; Image.fromarray(rgb).save(out / f'photo_{i}.jpg', quality=92); Image.fromarray(im.astype(np.uint8)).save(out / f'r{rnd}_{i}.jpg', quality=92)
        tile.free(); print(f'view {i + 1}: {len(parts)} meshes, {looks} looks, {seen:.0%} of the walls looked at', flush=True)
    f = out / 'rounds.json'; L = [x for x in (json.load(open(f)) if f.exists() else []) if x['round'] < rnd] + [{'round': rnd, 'marked': marked, 'views': k}]; json.dump(L, open(f, 'w')); print(f'scene: loading {t1 - t0:.0f} s, marking {time.time() - t1:.0f} s', flush=True)


if __name__ == '__main__':
    n = learn.Net(False).to(learn.D); n.load_state_dict(torch.load(P.ROOT / 'model/latest.pt', map_location=learn.D)); n.eval(); st = json.load(open(P.ROOT / 'model/state.json')); draw(n, len(st['history']) - 1, st['history'][-1]['marked'])
