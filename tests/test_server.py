from base64 import b64decode
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr
from http.client import HTTPConnection
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from urllib.parse import urlencode

from converter import MAX_UPLOAD
from server import HOST, listen
from tests.fixtures import BASIC_MIDI, BASIC_TRACK, BASIC_XML, mxl, smf


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.stderr = redirect_stderr(io.StringIO())
        self.stderr.__enter__()
        self.addCleanup(self.stderr.__exit__, None, None, None)
        self.server = listen(0, Path(self.temp.name) / "library")
        self.thread = Thread(target=self.server.serve_forever, kwargs={"poll_interval": .01})
        self.thread.start()
        self.addCleanup(self.stop_server)

    def stop_server(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def request(self, method, path, body=None, headers=None):
        connection = HTTPConnection(HOST, self.server.server_port, timeout=3)
        try:
            connection.request(method, path, body=body, headers=headers or {})
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def upload(self, name, body, **headers):
        return self.request("POST", "/api/convert?" + urlencode({"name": name}), body, headers)

    def test_presets_static_health_and_download(self):
        status, headers, body = self.request("GET", "/")
        self.assertEqual(status, 200)
        self.assertIn(b"Piano Rhythm", body)
        self.assertEqual(headers["Cache-Control"], "no-cache")
        self.assertNotEqual(headers["Referrer-Policy"], "no-referrer")
        for endpoint in ["/api/health", "/api/charts"]:
            status, _, body = self.request("GET", endpoint)
            self.assertEqual(status, 200)
        presets = json.loads(body)["charts"]
        self.assertGreaterEqual(len(presets), 2)
        chart_id = presets[0]["id"]
        status, _, body = self.request("GET", f"/api/charts/{chart_id}")
        self.assertEqual(status, 200)
        self.assertTrue(json.loads(body)["notes"])
        status, headers, body = self.request("GET", f"/api/charts/{chart_id}/midi")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "audio/midi")
        self.assertTrue(body.startswith(b"MThd"))

    def test_import_all_formats_and_return_same_atomic_entry_on_retry(self):
        origin = f"http://{self.server.authority}"
        cases = [("曲.musicxml", BASIC_XML), ("曲.mxl", mxl(BASIC_XML)), ("曲.mid", BASIC_MIDI)]
        for name, body in cases:
            status, _, receipt = self.upload(name, body, Origin=origin)
            self.assertEqual(status, 200)
            entry = json.loads(receipt)
            chart_id = entry["chart"]["id"]
            chart = self.request("GET", f"/api/charts/{chart_id}")
            midi = self.request("GET", f"/api/charts/{chart_id}/midi")
            self.assertEqual(json.loads(chart[2]), entry["chart"])
            self.assertEqual(midi[2], b64decode(entry["midiBase64"]))
        with ThreadPoolExecutor(4) as workers:
            futures = [workers.submit(self.upload, f"conflict-{i}.mid", smf(b"\x00\xff\x01\x01x" + BASIC_TRACK))
                       for i in range(4)]
            results = [(status, body) for status, _, body in (future.result() for future in futures)]
        self.assertEqual(len(set(results)), 1)
        self.assertEqual(results[0][0], 200)
        charts = json.loads(self.request("GET", "/api/charts")[2])["charts"]
        self.assertEqual(sum(chart["source"] == "imported" for chart in charts), 4)
        self.assertEqual(len(list(self.server.library.path.iterdir())), 4)

    def test_boundaries_and_bad_file_return_json_errors(self):
        cases = [
            (403, self.request("GET", "/api/health", headers={"Host": "foreign.example"})),
            (403, self.upload("a.mid", BASIC_MIDI, Origin="http://foreign.example")),
            (404, self.request("GET", "/static/%2e%2e%2fserver.py")),
            (404, self.request("GET", "/api/charts/%2e%2e%2fserver")),
            (413, self.upload("a.mid", b"", **{"Content-Length": str(MAX_UPLOAD + 1)})),
            (400, self.upload("../a.mid", BASIC_MIDI)),
            (400, self.upload("broken.mid", b"broken")),
            (400, self.upload("broken.musicxml", b"<broken")),
        ]
        for expected, (status, headers, body) in cases:
            self.assertEqual(status, expected)
            self.assertIn("application/json", headers["Content-Type"])
            self.assertTrue(json.loads(body)["error"])


if __name__ == "__main__":
    unittest.main()
