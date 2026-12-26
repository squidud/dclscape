"""python tools/reports/test_server.py"""
import http.client, json, os, tempfile, threading, unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
import server as S


class Reports(unittest.TestCase):
    def setUp(self):
        self.now = 1e9
        self.dir = tempfile.TemporaryDirectory()
        self.web = ThreadingHTTPServer(('127.0.0.1', 0), S.handler(self.dir.name, S.Limits(lambda: self.now)))
        threading.Thread(target=self.web.serve_forever, daemon=True).start()

    def tearDown(self):
        self.web.shutdown(); self.web.server_close(); self.dir.cleanup()

    def send(self, body, who='1.2.3.4', method='POST', origin='http://tauri.localhost'):
        c = http.client.HTTPConnection('127.0.0.1', self.web.server_port, timeout=5)
        c.request(method, '/', body if isinstance(body, (bytes, type(None))) else json.dumps(body).encode(), {'X-Real-IP': who, 'Origin': origin})
        r = c.getresponse()
        return r.status, r.read(), r.headers

    def files(self):
        return [Path(self.dir.name, f).read_text('utf-8') for f in sorted(os.listdir(self.dir.name))]

    def test_kept(self):
        code, body, head = self.send({'text': 'It broke\r\nhere \x1b[31m é 日本', 'contact': 'a@b.c\nX: y'})
        self.assertEqual(code, 200)
        self.assertEqual(self.files(), ['Answer to: a@b.c X: y\n\nIt broke\nhere [31m é 日本\n'])
        self.assertEqual(head['Access-Control-Allow-Origin'], 'http://tauri.localhost')
        self.assertNotIn('1.2.3.4', self.files()[0])

    def test_refused(self):
        for bad in (b'', b'no json', b'[]', b'"x"', b'\xff\xfe', b'[' * 20000, {'text': 5}, {'text': ' '}, {}, {'text': 'abc', 'contact': 1}, {'text': 'x' * S.MOST}):
            self.assertIn(self.send(bad)[0], (400, 411, 413), bad)
        self.assertEqual(self.files(), [])

    def test_only_the_app_from_a_page(self):
        self.assertIsNone(self.send(None, method='OPTIONS', origin='https://example.com')[2]['Access-Control-Allow-Origin'])
        self.assertIsNone(self.send(None, method='OPTIONS', origin='http://localhost.example.com')[2]['Access-Control-Allow-Origin'])
        code, _, head = self.send(None, method='OPTIONS', origin='tauri://localhost')
        self.assertEqual((code, head['Access-Control-Allow-Origin']), (204, 'tauri://localhost'))

    def test_limits(self):
        r = {'text': 'again'}
        self.assertEqual([self.send(r)[0] for _ in range(S.PER_HOUR + 1)], [200] * S.PER_HOUR + [429])
        self.assertEqual(self.send(r, '5.6.7.8')[0], 200)
        self.now += 3601
        self.assertEqual(self.send(r)[0], 200)


if __name__ == '__main__':
    unittest.main()
