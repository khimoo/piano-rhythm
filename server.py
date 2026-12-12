from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
from urllib.parse import parse_qs, unquote, urlsplit

from converter import ConversionError, MAX_UPLOAD, convert
from presets import PRESETS


HOST = "127.0.0.1"
DEFAULT_PORT = 23741
ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
def default_library():
    if override := os.environ.get("PIANO_RHYTHM_LIBRARY"):
        return Path(override)
    if os.access(ROOT, os.W_OK):
        return ROOT / "library"
    data = os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share"
    return Path(data) / "piano-rhythm" / "library"


LIBRARY = default_library()
IMPORT_ID = re.compile(r"import-[a-f0-9]{64}")
CHART_PATH = re.compile(r"/api/charts/([a-z0-9-]+)")
STATIC_PATH = re.compile(r"/static/([a-zA-Z0-9_-]+\.(?:css|mjs|png|svg|ico))")


class Library:
    def __init__(self, path):
        self.path = path

    def get(self, chart_id):
        if chart_id in PRESETS:
            return {"chart": PRESETS[chart_id]}
        if not IMPORT_ID.fullmatch(chart_id):
            return None
        try:
            return json.loads((self.path / (chart_id + ".json")).read_bytes())
        except FileNotFoundError:
            return None

    def list(self):
        def metadata(chart, source):
            return dict({key: chart[key] for key in ("id", "title", "composer", "duration")}, source=source)

        charts = [metadata(chart, "preset") for chart in PRESETS.values()]
        for path in sorted(self.path.glob("import-*.json"), key=lambda file: file.name):
            entry = self.get(path.stem)
            if entry:
                charts.append(metadata(entry["chart"], "imported"))
        return charts

    def store(self, chart):
        entry = {"chart": chart}
        self.path.mkdir(parents=True, exist_ok=True)
        target = self.path / (chart["id"] + ".json")
        with NamedTemporaryFile(dir=self.path, prefix=".import-", delete=False) as temp:
            pending = Path(temp.name)
            try:
                temp.write(json_bytes(entry))
                temp.flush()
                os.fsync(temp.fileno())
                try:
                    os.link(pending, target)
                except FileExistsError:
                    return self.get(chart["id"])
            finally:
                pending.unlink(missing_ok=True)
        return entry


def json_bytes(data):
    return json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


class GameServer(ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True

    def __init__(self, port=DEFAULT_PORT, library=LIBRARY):
        self.library = Library(Path(library))
        super().__init__((HOST, port), GameHandler)

    @property
    def authority(self):
        return f"{HOST}:{self.server_port}"


class GameHandler(BaseHTTPRequestHandler):
    server_version = "PianoRhythm"

    def setup(self):
        self.request.settimeout(10)
        super().setup()

    def respond(self, status, data, content_type):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def json(self, status, payload):
        self.respond(status, json_bytes(payload), "application/json; charset=utf-8")

    def error(self, status, message):
        self.json(status, {"error": message})

    def allowed_host(self):
        if self.headers.get_all("Host") == [self.server.authority]:
            return True
        self.error(403, "このホストからは接続できません。")
        return False

    def do_GET(self):
        if not self.allowed_host():
            return
        path = unquote(self.path.partition("?")[0])
        if path == "/api/health":
            self.json(200, {"app": "piano-rhythm"})
        elif path == "/api/charts":
            self.json(200, {"charts": self.server.library.list()})
        elif match := CHART_PATH.fullmatch(path):
            entry = self.server.library.get(match.group(1))
            if entry is None:
                self.error(404, "譜面が見つかりません。")
            else:
                self.json(200, entry["chart"])
        elif path == "/":
            self.static("index.html")
        elif match := STATIC_PATH.fullmatch(path):
            self.static(match.group(1))
        elif path == "/favicon.ico":
            self.static("piano.svg")
        else:
            self.error(404, "ページが見つかりません。")

    do_HEAD = do_GET

    def static(self, name):
        try:
            data = (STATIC / name).read_bytes()
        except FileNotFoundError:
            self.error(404, "ページが見つかりません。")
            return
        content_type = "text/javascript" if name.endswith(".mjs") else (mimetypes.guess_type(name)[0] or "application/octet-stream")
        if content_type.startswith("text/"):
            content_type += "; charset=utf-8"
        self.respond(200, data, content_type)

    def do_POST(self):
        if not self.allowed_host():
            return
        origins = self.headers.get_all("Origin", [])
        if origins and origins != [f"http://{self.server.authority}"]:
            self.error(403, "別のサイトからの送信は拒否されました。")
            return
        try:
            location = urlsplit(self.path)
            if location.path != "/api/convert":
                self.error(404, "ページが見つかりません。")
                return
            lengths = self.headers.get_all("Content-Length", [])
            if self.headers.get("Transfer-Encoding") or len(lengths) != 1:
                self.error(411, "ファイルのサイズを指定してください。")
                return
            size_text = lengths[0]
            if not re.fullmatch(r"[0-9]+", size_text) or len(size_text) > 12:
                self.error(400, "ファイルのサイズが不正です。")
                return
            size = int(size_text)
            if size > MAX_UPLOAD:
                self.error(413, "ファイルは 12 MiB 以下にしてください。")
                return
            name = parse_qs(location.query).get("name", [""])[0]
            if not name or len(name) > 512 or any(ch in name for ch in ("/", "\\", "\0")):
                self.error(400, "譜面のファイル名を指定してください。")
                return
            raw = self.rfile.read(size)
            if len(raw) != size:
                self.error(400, "ファイルが途中で切れています。")
                return
            self.json(200, self.server.library.store(convert(name, raw)))
        except ValueError as error:
            message = str(error) if isinstance(error, ConversionError) else "送信内容を読み込めません。"
            self.error(400, message)
        except TimeoutError:
            self.error(408, "ファイルの受信がタイムアウトしました。")
        except (BrokenPipeError, ConnectionResetError):
            return
        except OSError:
            self.error(503, "譜面をライブラリに保存できませんでした。")


def listen(port, library=LIBRARY):
    return GameServer(port, library)
