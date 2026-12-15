from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr
from http.client import HTTPConnection
import io
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
import unittest
from urllib.parse import quote, urlencode

from songs import MAX_UPLOAD
from server import HOST, listen
from tests.test_songs import BOOKMARK, DATA, FixtureMuseScore


MSCZ = (DATA / "fixture.mscz").read_bytes()


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.stderr = redirect_stderr(io.StringIO())
        self.stderr.__enter__()
        self.addCleanup(self.stderr.__exit__, None, None, None)
        self.musescore = FixtureMuseScore()
        self.server = listen(0, Path(self.temp.name) / "songs", self.musescore)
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
        return self.request("POST", "/api/songs?" + urlencode({"name": name}), body, headers)

    def test_presets_static_and_health(self):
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
        self.assertEqual(self.request("GET", f"/api/charts/{chart_id}/midi")[0], 404)

    def test_import_creates_a_song_and_concurrent_retries_reuse_it(self):
        origin = f"http://{self.server.authority}"
        for name, body in [("曲.mscz", MSCZ), ("xml.musicxml", (DATA / "fixture-source.musicxml").read_bytes()),
                           ("mxl.mxl", (DATA / "fixture.mxl").read_bytes())]:
            with self.subTest(name=name):
                status, _, raw = self.upload(name, body, Origin=origin)
                self.assertEqual(status, 200)
                entry = json.loads(raw)
                slug = entry["chart"]["id"]
                self.assertEqual(slug, Path(name).stem)
                self.assertEqual((self.server.songs.path / slug / "score.mscz").read_bytes(), MSCZ)
                self.assertEqual(json.loads(self.request("GET", f"/api/songs/{quote(slug)}")[2]), entry)
        with ThreadPoolExecutor(4) as workers:
            results = list(workers.map(lambda _: self.upload("曲.mscz", MSCZ + b"changed"), range(4)))
        self.assertEqual({(status, body) for status, _, body in results}, {(200, results[0][2])})
        self.assertEqual(json.loads(results[0][2])["chart"]["id"], "曲-2")
        hidden = self.server.songs.path / ".ignored"
        hidden.mkdir()
        (hidden / "score.mscz").write_bytes(MSCZ)
        charts = json.loads(self.request("GET", "/api/charts")[2])["charts"]
        self.assertEqual({chart["id"] for chart in charts if chart["source"] == "song"}, {"曲", "曲-2", "xml", "mxl"})

    def test_revision_bookmarks_conflict_and_open(self):
        entry = json.loads(self.upload("score.mscz", MSCZ)[2])
        self.assertEqual(json.loads(self.request("GET", "/api/songs/score/revision")[2]), {"revision": entry["revision"]})
        url = "/api/songs/score/bookmarks"
        data = json.dumps(dict(revision=entry["revision"], bookmarks=[BOOKMARK]))
        self.assertEqual(self.request("PUT", url, data, {"Origin": "http://foreign.example"})[0], 403)
        self.assertEqual(self.request("PUT", url, data, {"Host": "foreign.example"})[0], 403)
        self.assertEqual(self.request("PUT", url, data)[0], 200)
        self.assertEqual(json.loads(self.request("GET", "/api/songs/score")[2])["bookmarks"], [BOOKMARK])
        path = self.server.songs.path / "score" / "score.mscz"
        path.write_bytes(MSCZ + b"new revision")
        self.assertEqual(self.request("PUT", url, data)[0], 409)
        self.assertEqual(self.request("PUT", url, "[]")[0], 400)
        self.assertEqual(self.request("POST", "/api/songs/score/open", headers={"Origin": "http://foreign.example"})[0], 403)
        self.assertEqual(self.request("POST", "/api/songs/score/open")[0], 200)
        self.assertEqual(self.musescore.opened, path)

    def test_boundaries_and_bad_file_return_json_errors(self):
        cases = [
            (403, self.request("GET", "/api/health", headers={"Host": "foreign.example"})),
            (403, self.upload("a.mscz", MSCZ, Origin="http://foreign.example")),
            (404, self.request("GET", "/static/%2e%2e%2fserver.py")),
            (404, self.request("GET", "/api/songs/%2e%2e%2fserver")),
            (404, self.request("POST", "/api/convert")),
            (413, self.upload("a.mscz", b"", **{"Content-Length": str(MAX_UPLOAD + 1)})),
            (400, self.upload("../a.mscz", MSCZ)),
            (400, self.upload("broken.mscz", b"broken")),
            (400, self.upload("broken.musicxml", b"<broken")),
        ]
        for expected, (status, headers, body) in cases:
            self.assertEqual(status, expected)
            self.assertIn("application/json", headers["Content-Type"])
            self.assertTrue(json.loads(body)["error"])

    def test_midi_upload_is_rejected_with_the_supported_formats(self):
        status, _, body = self.upload("曲.mid", b"MThd\x00\x00\x00\x06")
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(body)["error"], "MuseScore 形式（.mscz / .mxl / .musicxml）のみ対応しています。")
        self.assertFalse(self.server.songs.path.exists())


if __name__ == "__main__":
    unittest.main()
