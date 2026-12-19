from contextlib import contextmanager
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import time
from urllib.parse import urlencode


ROOT = Path(__file__).resolve().parents[1]


def request(port, path, method="GET", body=None):
    connection = HTTPConnection("127.0.0.1", port, timeout=25)
    try:
        connection.request(method, path, body=body)
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


def free_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def command(port):
    return ["./piano-rhythm", "--no-browser", "--port", str(port)]


@contextmanager
def launch(port, env):
    process = subprocess.Popen(command(port), cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        for _ in range(100):
            if process.poll() is not None:
                raise RuntimeError(process.communicate()[1].decode())
            try:
                if request(port, "/api/health")[0] == 200:
                    break
            except ConnectionError:
                pass
            time.sleep(.02)
        else:
            raise RuntimeError("ランチャーが起動しませんでした。")
        yield process
    finally:
        if process.poll() is None:
            process.terminate()
        process.communicate(timeout=5)


class ForeignServer(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'{"app":"foreign"}')


def test_browser_launch(port):
    names = ["brave", "google-chrome-stable", "google-chrome", "xdg-open"]
    url = f"http://127.0.0.1:{port}"
    with TemporaryDirectory() as sandbox:
        binaries = Path(sandbox)
        (binaries / "python3").symlink_to(sys.executable)
        picked = binaries / "picked.json"
        profile = binaries / "state" / "piano-rhythm" / "browser-profile"
        env = dict(os.environ, PATH=sandbox, PIANO_RHYTHM_TEST_BROWSER=str(picked),
                   XDG_STATE_HOME=str(binaries / "state"), PIPEWIRE_LATENCY="999/48000")
        for name in names:
            executable = binaries / name
            executable.write_text(
                f"#!{sys.executable}\n"
                "import json, os, sys\n"
                "with open(os.environ['PIANO_RHYTHM_TEST_BROWSER'], 'w') as log:\n"
                "    json.dump([sys.argv, os.environ.get('PIPEWIRE_LATENCY')], log)\n"
            )
            executable.chmod(0o700)

        def launched(*options):
            result = subprocess.run(["./piano-rhythm", "--port", str(port), *options], cwd=ROOT,
                                    env=env, capture_output=True, timeout=5)
            assert result.returncode == 0, result
            for _ in range(100):
                if picked.exists() and picked.stat().st_size:
                    break
                time.sleep(.01)
            record = json.loads(picked.read_bytes())
            picked.unlink()
            return record

        for latency, options in [("128/48000", []), ("256/48000", ["--latency", "256/48000"]),
                                 ("999/48000", ["--latency", "default"])]:
            argv, received = launched(*options)
            assert argv[1:] == [f"--user-data-dir={profile}", "--password-store=basic", "--app=" + url], argv
            assert received == latency, (options, received)
        assert profile.is_dir()
        print("Brave は専用プロファイルと PIPEWIRE_LATENCY=128/48000 で起動、--latency で変更・無効化")
        rejected = subprocess.run(["./piano-rhythm", "--port", str(port), "--latency", "fast"], cwd=ROOT,
                                  env=env, capture_output=True, timeout=5)
        assert rejected.returncode == 2 and not picked.exists(), rejected
        print("不正な --latency は終了コード 2")
        for name in names:
            argv, received = launched()
            assert Path(argv[0]).name == name
            assert argv[1:] == ([url] if name == "xdg-open" else [f"--user-data-dir={profile}", "--password-store=basic", "--app=" + url])
            assert received == "128/48000"
            (binaries / name).unlink()
    print("Brave → Chrome Stable → Chrome → xdg-open の順に起動")


def main():
    port = free_port()
    data = Path(__file__).with_name("data")
    cases = [("xml.musicxml", data / "fixture-source.musicxml"), ("mxl.mxl", data / "fixture.mxl"),
             ("fixture.mscz", data / "fixture.mscz")]
    with TemporaryDirectory() as sandbox:
        songs = Path(sandbox) / "songs"
        env = dict(os.environ, PIANO_RHYTHM_SONGS=str(songs), XDG_CACHE_HOME=str(Path(sandbox) / "cache"))
        with launch(port, env) as first:
            assert request(port, "/")[0] == 200
            assert request(port, "/api/charts")[0] == 200
            print("GET / と GET /api/charts が 200")
            for name, source in cases:
                endpoint = "/api/songs?" + urlencode({"name": name})
                status, payload = request(port, endpoint, "POST", source.read_bytes())
                assert status == 200, payload
                result = json.loads(payload)
                assert result["chart"]["notes"]
                score = songs / result["chart"]["id"] / "score.mscz"
                assert score.is_file()
                if name.endswith(".mscz"):
                    assert score.read_bytes() == source.read_bytes()
                print("POST /api/songs " + name + " が 200")
            status, payload = request(port, "/api/songs/fixture")
            chart = json.loads(payload)["chart"]
            assert status == 200 and chart["keys"] == [{"time": 0, "fifths": 0, "mode": "major"}], chart["keys"]
            assert chart["chords"][0]["root"] == "C", chart["chords"]
            assert (songs / "fixture" / "score.mscz").read_bytes() == (data / "fixture.mscz").read_bytes()
            status, script = request(port, "/static/transpose.mjs")
            assert status == 200 and b"transposeChart" in script
            print("チャートが調号と移調できるコード記号を持ち、移調モジュールを配信し、score.mscz は変わらない")
            second = subprocess.run(command(port), cwd=ROOT, capture_output=True, timeout=5)
            assert second.returncode == 0 and not second.stdout, second
            assert first.poll() is None and request(port, "/api/health")[0] == 200
            print("起動済みポートでの再起動は終了コード 0")
            test_browser_launch(port)
        try:
            request(port, "/api/health")
        except ConnectionError:
            print("最初に起動したサーバーは停止")
        else:
            raise AssertionError("停止後のポートが応答しました。")
    with HTTPServer(("127.0.0.1", 0), ForeignServer) as foreign:
        thread = Thread(target=foreign.serve_forever)
        thread.start()
        try:
            result = subprocess.run(command(foreign.server_port), cwd=ROOT, capture_output=True, timeout=5)
            assert result.returncode == 1 and "起動できません".encode() in result.stderr
            print("他の HTTP サーバーが使うポートでは起動を拒否")
        finally:
            foreign.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
