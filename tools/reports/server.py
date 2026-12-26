#!/usr/bin/env python3
"""Takes the bug reports the app sends (Help, Report a Bug) and keeps each as a file. No accounts and no database.

Runs behind the website's nginx, on this computer only. Who sent a report is not kept: the address counts towards the
limits below, in memory, and is then forgotten.

    python3 server.py [port] [folder]"""
import hashlib, json, os, re, secrets, sys, threading, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MOST = 24_000           # bytes in one report
PER_HOUR = 6            # from one address
PER_DAY = 300           # from everybody
KEEP = 5000             # files; after that new ones are refused until some are cleared away
APP = re.compile(r'https?://(tauri\.localhost|localhost(:\d+)?)|tauri://localhost')


class Limits:
    """Counts what came in lately."""

    def __init__(self, clock=time.time):
        self.clock, self.lock, self.seen, self.salt = clock, threading.Lock(), [], secrets.token_bytes(16)

    def take(self, address: str) -> bool:
        who, now = hashlib.sha256(self.salt + address.encode()).digest()[:8], self.clock()
        with self.lock:
            self.seen = [(t, w) for t, w in self.seen if now - t < 86400]
            if len(self.seen) >= PER_DAY or sum(w == who and now - t < 3600 for t, w in self.seen) >= PER_HOUR:
                return False
            self.seen.append((now, who))
            return True


def tidy(text: str) -> str:
    """No control characters: the files are read in a terminal."""
    return re.sub(r'[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]', '', text.replace('\r\n', '\n')).strip()


def store(folder: str, text: str, contact: str) -> str:
    name = time.strftime('%Y-%m-%d_%H%M%S_', time.gmtime()) + secrets.token_hex(3)
    path = os.path.join(folder, name + '.md')
    with open(path + '.new', 'w', encoding='utf-8') as f:
        f.write((f'Answer to: {contact}\n\n' if contact else '') + text + '\n')
    os.replace(path + '.new', path)
    return name


def handler(folder: str, limits: Limits):
    class Handler(BaseHTTPRequestHandler):
        server_version, sys_version, timeout = 'reports', '', 15

        def answer(self, code: int, body: dict | None = None) -> None:
            data = b'' if body is None else json.dumps(body).encode()
            self.send_response(code)
            origin = self.headers.get('Origin') or ''
            if APP.fullmatch(origin):
                self.send_header('Access-Control-Allow-Origin', origin)
                self.send_header('Access-Control-Allow-Methods', 'POST')
                self.send_header('Access-Control-Allow-Headers', 'Content-Type')
                self.send_header('Access-Control-Max-Age', '86400')
            self.send_header('Vary', 'Origin')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Connection', 'close')
            self.end_headers()
            self.wfile.write(data)

        def do_OPTIONS(self) -> None:
            self.answer(204)

        def do_POST(self) -> None:
            try:
                size = int(self.headers.get('Content-Length') or '')
            except ValueError:
                return self.answer(411, {'error': 'length'})
            if not 0 < size <= MOST:
                return self.answer(413, {'error': 'size'})
            try:
                sent = json.loads(self.rfile.read(size))
                text, contact = sent['text'], sent.get('contact', '')
                if not isinstance(text, str) or not isinstance(contact, str):
                    raise ValueError
                text, contact = tidy(text), tidy(contact).replace('\n', ' ')[:200]
                if len(text) < 3:
                    raise ValueError
            except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
                return self.answer(400, {'error': 'report'})
            if not limits.take(self.headers.get('X-Real-IP') or self.client_address[0]):
                return self.answer(429, {'error': 'often'})
            if len(os.listdir(folder)) >= KEEP:
                return self.answer(507, {'error': 'full'})
            self.answer(200, {'id': store(folder, text, contact)})

        def log_message(self, *_) -> None:
            pass  # (the address would be in it)

    return Handler


if __name__ == '__main__':
    port, folder = int(sys.argv[1]) if len(sys.argv) > 1 else 3003, sys.argv[2] if len(sys.argv) > 2 else os.environ.get('STATE_DIRECTORY', 'reports')
    os.makedirs(folder, exist_ok=True)
    ThreadingHTTPServer(('127.0.0.1', port), handler(folder, Limits())).serve_forever()
