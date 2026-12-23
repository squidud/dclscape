"""The marking page: approve or fix the windows found automatically. http://127.0.0.1:5310

Learns in the background after every few new marks (learn.py) and guesses the remaining pictures again.
Data in GLASSMARK_ROOT (default F:/dclscape-glass), nothing in the repo or the app.
"""
import io, json, os, random, re, shutil, subprocess, sys, threading, time, traceback
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse
from PIL import Image
HERE = Path(__file__).parent; ROOT = Path(os.environ.get('GLASSMARK_ROOT', 'F:/dclscape-glass')); PORT = int(os.environ.get('GLASSMARK_PORT', 5310))
EVERY = 8  # new marks before it learns again
WIN = sys.platform == 'win32'
lock = threading.Lock(); job = {'p': None, 'text': ''}; auto = {'on': '--no-learning' not in sys.argv}
ID = re.compile(r'^[\w-]+$')


def rd(f, d):
    try:
        with open(ROOT / f) as h: return json.load(h)
    except Exception: return d


def wr(f, o):
    p = ROOT / f; p.parent.mkdir(parents=True, exist_ok=True)
    with open(p.with_suffix('.tmp'), 'w') as h: json.dump(o, h)
    os.replace(p.with_suffix('.tmp'), p)


def stems(d, e='png'): return {f.stem for f in (ROOT / d).glob(f'*.{e}') if '.' not in f.stem and not f.stem.endswith(('_wall', '_face'))}


def item(i):
    m = rd(f'pics/{i}.json', {})
    return {'id': i, 'city': m.get('city'), 'credit': m.get('credit'), 'pxm': m.get('pxm', 16), 'marked': (ROOT / f'marks/{i}.png').exists(),
            'draft': (ROOT / f'drafts/{i}.png').exists(), 'face': (ROOT / f'pics/{i}_face.png').exists(), 'how': rd('done.json', {}).get(i), 'pre': (ROOT / f'pre/{i}.png').exists(), 'again': (ROOT / f'again/{i}.png').exists()}


def nxt(exclude):
    done = stems('marks'); skip = set(rd('skipped.json', [])); left = [i for i in stems('guess') if i not in done and i not in skip and i not in exclude]
    ag = [i for i in sorted(stems('again')) if i in done and i not in exclude]  # finished, but with a correction to look at
    if ag: return ag[0]
    dr = [i for i in left if (ROOT / f'drafts/{i}.png').exists()]
    if dr: return dr[0]
    pre = [i for i in left if (ROOT / f'pre/{i}.png').exists()]  # marked by the assistant, waiting for a check
    if pre: return sorted(pre)[0]
    if not left: return None
    doubt = rd('model/state.json', {}).get('doubt', {}); left.sort(key=lambda i: -doubt.get(i, 0))
    return left[0] if len(done) % 2 else random.choice(left)  # every other one is where the model doubts most


def engine():
    """is the app rendering a video?"""
    if not WIN: return False
    try: return 'dcl-engine' in subprocess.run(['tasklist', '/fi', 'imagename eq dcl-engine.exe', '/nh'], capture_output=True, text=True, creationflags=0x08000000, timeout=20).stdout
    except Exception: return False


def full():
    """is another program (Lightroom, a game) holding most of the graphics card? Learning would crawl"""
    try: return min(map(int, subprocess.run(['nvidia-smi', '--query-gpu=memory.free', '--format=csv,noheader,nounits'], capture_output=True, text=True, creationflags=0x08000000 if WIN else 0, timeout=20).stdout.split())) < 3500
    except Exception: return False  # no NVIDIA card


def learn():
    """one round at a time, never while the app renders a video"""
    while True:
        time.sleep(5)
        try:
            n = len(stems('marks')); last = (rd('model/state.json', {}).get('history') or [{}])[-1].get('marked', 0)
            job['text'] = f'learns again after {max(0, last + EVERY - n)} more' if auto['on'] else 'learning is paused'
            if not auto['on'] or n < last + EVERY or not (ROOT / 'model/latest.pt').exists(): continue
            if engine(): job['text'] = 'waiting until your video has rendered'; continue
            if full(): job['text'] = 'waiting for room on the graphics card: another program (Lightroom?) is using it'; time.sleep(15); continue
            p = job['p'] = subprocess.Popen([sys.executable, str(HERE / 'learn.py'), 'more'], stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, creationflags=0x08004000 if WIN else 0)
            job['text'] = 'learning from your marks'; tail = []; stopped = False
            for ln in p.stdout:
                tail = (tail + [ln.strip()])[-15:]
                if ln.startswith('step'):
                    job['text'] = f'learning from your marks ({ln.split(" loss")[0].strip()})'
                    if engine() or not auto['on']: p.terminate(); stopped = True
                if ln.startswith('score'): job['text'] = 'guessing the remaining pictures again'
                if ln.startswith('scene: loading Chicago'): job['text'] = 'drawing the windows on Chicago'
            code = p.wait(); job['p'] = None
            if code and not stopped: print('\n'.join(tail), flush=True); job['text'] = 'learning failed, trying again in a minute'; time.sleep(60)
        except Exception: traceback.print_exc(); job['p'] = None; time.sleep(30)


class Handler(BaseHTTPRequestHandler):
    def log_message(s, *a): pass

    def send(s, b, t='application/json', code=200):
        b = b if isinstance(b, bytes) else json.dumps(b).encode(); s.send_response(code); s.send_header('Content-Type', t); s.send_header('Content-Length', str(len(b)))
        s.send_header('Cache-Control', 'no-store'); s.end_headers(); s.wfile.write(b)

    def do_GET(s):
        u = urlparse(s.path); q = parse_qs(u.query); a = u.path.strip('/').split('/')
        try:
            if u.path in ('/', '/scene'): return s.send((HERE / 'mark.html').read_bytes(), 'text/html; charset=utf-8')
            if u.path == '/api/next':
                i = nxt(set(q.get('exclude', [''])[0].split(','))); return s.send(item(i) if i else None)
            if u.path == '/api/state':
                st = rd('model/state.json', {}); how = rd('done.json', {}); marks = stems('marks'); skip = set(rd('skipped.json', []))
                return s.send({'pictures': len(stems('pics', 'jpg')), 'marked': len(marks), 'approved': sum(v == 'approved' for v in how.values()), 'skipped': len(skip),
                               'ready': len(stems('guess') - marks - skip), 'history': st.get('history', []), 'status': job['text'], 'on': auto['on']})
            if u.path == '/api/scene': return s.send(rd('scene/rounds.json', []))
            if len(a) == 2 and a[0] == 'city' and re.match(r'^(r\d+|photo)_\d+\.jpg$', a[1]): f = ROOT / 'scene' / a[1]; return s.send(f.read_bytes(), 'image/jpeg') if f.exists() else s.send(None, code=404)
            if len(a) == 3 and a[:2] == ['api', 'item'] and ID.match(a[2]): return s.send(item(a[2]))
            if len(a) == 3 and a[0] == 'img' and ID.match(a[2]):
                i = a[2]; f = ROOT / {'pic': f'pics/{i}.jpg', 'wall': f'pics/{i}_wall.png', 'face': f'pics/{i}_face.png', 'guess': f'guess/{i}.png', 'pre': f'pre/{i}.png', 'again': f'again/{i}.png', 'mark': f'marks/{i}.png', 'draft': f'drafts/{i}.png'}[a[1]]
                return s.send(f.read_bytes(), 'image/jpeg' if f.suffix == '.jpg' else 'image/png') if f.exists() else s.send(None, code=404)
            s.send(None, code=404)
        except Exception as e: traceback.print_exc(); s.send({'error': str(e)}, code=500)

    def do_POST(s):
        a = urlparse(s.path).path.strip('/').split('/'); n = int(s.headers.get('Content-Length', 0) or 0)
        # only this page may write: other sites open in the browser can send here too
        if s.headers.get('Origin') not in (f'http://127.0.0.1:{PORT}', f'http://localhost:{PORT}', None) or n > 30e6: return s.send({'error': 'not allowed'}, code=403)
        body = s.rfile.read(n)
        try:
            if a == ['api', 'learning']: auto['on'] = bool(json.loads(body)['on']); return s.send({'on': auto['on']})
            if len(a) != 3 or a[0] != 'api' or not ID.match(a[2]) or not (ROOT / f'pics/{a[2]}.jpg').exists(): return s.send({'error': 'unknown'}, code=404)
            i = a[2]
            with lock:
                ag = ROOT / f'again/{i}.png'; old = ROOT / f'marks/{i}.png'
                if a[1] == 'skip' and ag.exists():  # keeps the old marks
                    ag.unlink(); (ROOT / f'drafts/{i}.png').unlink(missing_ok=True); return s.send({'ok': True})
                if a[1] in ('approved', 'fixed') and ag.exists():
                    b = ROOT / 'before'; b.mkdir(exist_ok=True); shutil.copy2(old, b / f'{i}-{int(time.time())}.png') if old.exists() else None
                if a[1] in ('approved', 'fixed', 'draft'):
                    im = Image.open(io.BytesIO(body)).convert('L'); assert im.size == Image.open(ROOT / f'pics/{i}.jpg').size, 'wrong size'
                    d = ROOT / ('drafts' if a[1] == 'draft' else 'marks'); d.mkdir(exist_ok=True)
                    im.point(lambda v: 255 if v > 127 else 0).save(d / f'{i}.tmp.png'); os.replace(d / f'{i}.tmp.png', d / f'{i}.png')
                    if a[1] != 'draft':
                        wr('done.json', rd('done.json', {}) | {i: a[1]}); wr('skipped.json', [k for k in rd('skipped.json', []) if k != i]); (ROOT / f'drafts/{i}.png').unlink(missing_ok=True); ag.unlink(missing_ok=True)
                elif a[1] == 'skip': wr('skipped.json', sorted(set(rd('skipped.json', [])) | {i})); (ROOT / f'drafts/{i}.png').unlink(missing_ok=True)
                else: return s.send(None, code=404)
            s.send({'ok': True})
        except Exception as e: traceback.print_exc(); s.send({'error': str(e)}, code=500)


if __name__ == '__main__':
    if not (ROOT / 'pics').exists(): print(f'No pictures in {ROOT}. Is the drive connected?'); sys.exit(1)

    class Server(ThreadingHTTPServer): allow_reuse_address = False  # on Windows reuse lets a second lab share the port silently
    try: srv = Server(('127.0.0.1', PORT), Handler)
    except OSError: print(f'Already running: http://127.0.0.1:{PORT}'); sys.exit(1)
    threading.Thread(target=learn, daemon=True).start(); print(f'Glass lab: http://127.0.0.1:{PORT}  (data in {ROOT})', flush=True)
    if '--no-browser' not in sys.argv:
        import webbrowser
        threading.Timer(1, lambda: webbrowser.open(f'http://127.0.0.1:{PORT}')).start()
    try: srv.serve_forever()
    finally:
        if job['p']: job['p'].terminate()
