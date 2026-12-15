from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import mimetypes
from pathlib import Path
import re
from urllib.parse import parse_qs, unquote, urlsplit

from converter import ConversionError
from presets import PRESETS
from songs import MAX_UPLOAD, RevisionConflict, SongNotFound, Songs


HOST = "127.0.0.1"
DEFAULT_PORT = 23741
ROOT = Path(__file__).resolve().parent
STATIC = ROOT / "static"
CHART_PATH = re.compile(r"/api/charts/([a-z0-9-]+)")
SONG_PATH = re.compile(r"/api/songs/([\w-]+)(?:/(revision|bookmarks|open))?")
STATIC_PATH = re.compile(r"/static/([a-zA-Z0-9_-]+\.(?:css|mjs|png|svg|ico))")


def json_bytes(data):
    return json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode("utf-8")


class GameServer(ThreadingHTTPServer):
    request_queue_size = 128
    daemon_threads = True

    def __init__(self, port=DEFAULT_PORT, songs=None, musescore=None):
        self.songs = Songs(songs, musescore)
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
            presets = [dict({key: chart[key] for key in ("id", "title", "composer", "duration")}, source="preset")
                       for chart in PRESETS.values()]
            self.json(200, {"charts": presets + self.server.songs.list()})
        elif match := CHART_PATH.fullmatch(path):
            chart = PRESETS.get(match[1])
            if chart is None:
                self.error(404, "譜面が見つかりません。")
            else:
                self.json(200, chart)
        elif (match := SONG_PATH.fullmatch(path)) and match[2] in (None, "revision"):
            self.song_read(match[1], revision_only=match[2] == "revision")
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

    def song_read(self, slug, *, revision_only):
        songs = self.server.songs
        try:
            self.json(200, songs.revision(slug) if revision_only else songs.chart(slug))
        except SongNotFound:
            self.error(404, "曲が見つかりません。")
        except ConversionError as error:
            self.error(422, str(error))
        except (BrokenPipeError, ConnectionResetError):
            return
        except OSError:
            self.error(503, "曲を読み込めませんでした。")

    def allowed_write(self):
        if not self.allowed_host():
            return False
        origins = self.headers.get_all("Origin", [])
        if origins and origins != [f"http://{self.server.authority}"]:
            self.error(403, "別のサイトからの送信は拒否されました。")
            return False
        return True

    def read_body(self):
        lengths = self.headers.get_all("Content-Length", [])
        if self.headers.get("Transfer-Encoding") or len(lengths) != 1:
            self.error(411, "送信内容のサイズを指定してください。")
            return None
        size_text = lengths[0]
        if not re.fullmatch(r"[0-9]+", size_text) or len(size_text) > 12:
            self.error(400, "送信内容のサイズが不正です。")
            return None
        size = int(size_text)
        if size > MAX_UPLOAD:
            self.error(413, "送信内容は 12 MiB 以下にしてください。")
            return None
        raw = self.rfile.read(size)
        if len(raw) != size:
            self.error(400, "送信内容が途中で切れています。")
            return None
        return raw

    def do_POST(self):
        self.song_write()

    def do_PUT(self):
        self.song_write()

    def song_write(self):
        if not self.allowed_write():
            return
        songs = self.server.songs
        try:
            location = urlsplit(self.path)
            path = unquote(location.path)
            match = SONG_PATH.fullmatch(path)
            if self.command == "POST" and path == "/api/songs":
                name = parse_qs(location.query).get("name", [""])[0]
                if not name or len(name) > 512 or any(ch in name for ch in ("/", "\\", "\0")):
                    self.error(400, "譜面のファイル名を指定してください。")
                    return
                if (raw := self.read_body()) is not None:
                    self.json(200, songs.import_file(name, raw))
            elif self.command == "POST" and match and match[2] == "open":
                songs.open(match[1])
                self.json(200, {})
            elif self.command == "PUT" and match and match[2] == "bookmarks":
                if (raw := self.read_body()) is not None:
                    data = json.loads(raw)
                    if not isinstance(data, dict) or not isinstance(data.get("revision"), str):
                        raise ValueError
                    self.json(200, songs.save_bookmarks(match[1], data["revision"], data.get("bookmarks")))
            else:
                self.error(404, "ページが見つかりません。")
        except SongNotFound:
            self.error(404, "曲が見つかりません。")
        except RevisionConflict as error:
            self.error(409, str(error))
        except ConversionError as error:
            self.error(400, str(error))
        except ValueError:
            self.error(400, "送信内容を読み込めません。")
        except TimeoutError:
            self.error(408, "送信内容の受信がタイムアウトしました。")
        except (BrokenPipeError, ConnectionResetError):
            return
        except OSError:
            self.error(503, "曲の操作に失敗しました。")


def listen(port, songs=None, musescore=None):
    return GameServer(port, songs, musescore)
