from dataclasses import dataclass, field, replace
from difflib import SequenceMatcher
from functools import lru_cache
from hashlib import sha256
import json
import os
from pathlib import Path
import re
from stat import S_ISREG
from tempfile import NamedTemporaryFile, TemporaryDirectory
from threading import Lock

from converter import ConversionError, exported_musicxml_content, read_musicxml, score_chart
from musescore import MuseScore


MAX_UPLOAD = 12 * 1024 * 1024
UNSUPPORTED = "MuseScore 形式（.mscz / .mxl / .musicxml）のみ対応しています。"
SLUG = re.compile(r"[\w-]+")
ROOT = Path(__file__).resolve().parent


class SongNotFound(LookupError):
    pass


class RevisionConflict(ValueError):
    pass


def default_songs():
    if override := os.environ.get("PIANO_RHYTHM_SONGS"):
        return Path(override)
    if os.access(ROOT, os.W_OK):
        return ROOT / "songs"
    data = os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share"
    return Path(data) / "piano-rhythm" / "songs"


@lru_cache(maxsize=16)
def rebase_ranges(old, new):
    return tuple(SequenceMatcher(None, old, new, autojunk=False).get_opcodes())


def rebase(anchor, old_hashes, new_hashes):
    index = anchor["measure"]
    if not new_hashes or old_hashes == new_hashes:
        return dict(anchor)
    for operation, old_start, old_end, new_start, new_end in rebase_ranges(tuple(old_hashes), tuple(new_hashes)):
        if old_start <= index < old_end:
            if operation == "delete":
                index = new_start
            else:
                index = min(new_start + index - old_start, new_end - 1)
            break
    return dict(anchor, measure=min(index, len(new_hashes) - 1))


def validate_bookmarks(items, measure_count):
    if not isinstance(items, list):
        raise ConversionError("ブックマークの形式が不正です。")
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get("name"), str) or not item["name"].strip():
            raise ConversionError("ブックマーク名を指定してください。")
        for key in ("a", "b"):
            anchor = item.get(key)
            if (not isinstance(anchor, dict) or type(anchor.get("measure")) is not int
                    or not 0 <= anchor["measure"] < measure_count
                    or type(anchor.get("pass")) is not int or anchor["pass"] < 1):
                raise ConversionError("ブックマークの小節が不正です。")


def read_manifest(path):
    try:
        manifest = json.loads(path.read_bytes())
        if not isinstance(manifest, dict):
            raise ValueError
        hashes = manifest.get("measure_hashes", [])
        if not isinstance(hashes, list) or not all(isinstance(value, str) for value in hashes):
            raise ValueError
        validate_bookmarks(manifest.get("bookmarks", []), len(hashes))
        return manifest
    except FileNotFoundError:
        return {}
    except ValueError as error:
        raise ConversionError("manifest.json の形式が不正です。") from error


def write_manifest(path, manifest):
    data = json.dumps(manifest, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
    with NamedTemporaryFile(dir=path.parent, prefix=".manifest-", delete=False) as temp:
        pending = Path(temp.name)
        try:
            temp.write(data.encode())
            temp.flush()
            os.fsync(temp.fileno())
            os.replace(pending, path)
        finally:
            pending.unlink(missing_ok=True)


def file_stamp(stat):
    if not S_ISREG(stat.st_mode):
        raise ConversionError("score.mscz が通常のファイルではありません。")
    return stat.st_mtime_ns, stat.st_size, stat.st_ino


@dataclass(frozen=True)
class SongChart:
    revision: str
    chart: dict
    measure_hashes: tuple


@dataclass
class SongState:
    lock: Lock = field(default_factory=Lock)
    stamp: tuple | None = None
    observed_revision: str | None = None
    good: SongChart | None = None
    error: str | None = None

    def revision(self):
        if self.good is None:
            raise ConversionError(self.error or "譜面を読み込めませんでした。")
        result = {"revision": self.good.revision}
        if self.error:
            result["error"] = self.error
        return result


class Songs:
    def __init__(self, path=None, musescore=None):
        self.path = Path(path) if path is not None else default_songs()
        self.musescore = musescore if musescore is not None else MuseScore()
        self._states = {}
        self._guard = Lock()

    def _state(self, slug):
        with self._guard:
            if slug not in self._states:
                self._states[slug] = SongState()
            return self._states[slug]

    def _directory(self, slug):
        if SLUG.fullmatch(slug):
            path = self.path / slug
            if not path.is_symlink() and path.is_dir():
                return path
        raise SongNotFound(slug)

    def list(self):
        entries = []
        for path in sorted(self.path.glob("*")):
            if not SLUG.fullmatch(path.name) or path.is_symlink() or not (path / "score.mscz").is_file():
                continue
            slug = path.name
            state = self._states.get(slug)
            good = state.good if state is not None else None
            chart = good.chart if good else {"title": slug, "composer": "", "duration": None}
            entries.append(dict(id=slug, source="song", title=chart["title"],
                                composer=chart["composer"], duration=chart["duration"]))
        return entries

    def _render(self, slug, raw, revision):
        exported = self.musescore.export_mxl(raw, revision)
        score = read_musicxml(exported.read_bytes(), compressed=True)
        return SongChart(revision, score_chart(score, slug, slug), score.measure_hashes)

    def _refresh(self, slug, source, state):
        try:
            stamp = file_stamp(source.stat())
            if stamp == state.stamp:
                return
            raw = source.read_bytes()
        except (OSError, ConversionError) as error:
            state.stamp = state.observed_revision = None
            state.error = str(error) if isinstance(error, ConversionError) else "score.mscz を読み込めませんでした。"
            return
        revision = sha256(raw).hexdigest()
        state.stamp = stamp
        if revision == state.observed_revision:
            return
        state.observed_revision = revision
        state.error = None
        if state.good is not None and state.good.revision == revision:
            return
        try:
            state.good = self._render(slug, raw, revision)
        except (OSError, ConversionError) as error:
            state.error = str(error) if isinstance(error, ConversionError) else "MusicXML を読み込めませんでした。"

    def _entry(self, directory, state):
        result = state.revision()
        good = state.good
        try:
            manifest = read_manifest(directory / "manifest.json")
        except ConversionError as error:
            return dict(result, chart=good.chart, bookmarks=[], error=str(error))
        old = tuple(manifest.get("measure_hashes", []))
        bookmarks = [dict(item, a=rebase(item["a"], old, good.measure_hashes),
                          b=rebase(item["b"], old, good.measure_hashes))
                     for item in manifest.get("bookmarks", [])]
        return dict(result, chart=good.chart, bookmarks=bookmarks)

    def chart(self, slug):
        directory = self._directory(slug)
        state = self._state(slug)
        with state.lock:
            self._refresh(slug, directory / "score.mscz", state)
            return self._entry(directory, state)

    def revision(self, slug):
        directory = self._directory(slug)
        state = self._state(slug)
        with state.lock:
            self._refresh(slug, directory / "score.mscz", state)
            return state.revision()

    def save_bookmarks(self, slug, revision, bookmarks):
        directory = self._directory(slug)
        state = self._state(slug)
        with state.lock:
            self._refresh(slug, directory / "score.mscz", state)
            result = state.revision()
            if revision != result["revision"]:
                raise RevisionConflict("譜面が更新されました。表示を確認してから保存してください。")
            hashes = state.good.measure_hashes
            validate_bookmarks(bookmarks, len(hashes))
            path = directory / "manifest.json"
            manifest = read_manifest(path)
            manifest.setdefault("version", 1)
            manifest.update(measure_hashes=hashes, bookmarks=bookmarks)
            write_manifest(path, manifest)
            return dict(result, bookmarks=bookmarks)

    def open(self, slug):
        source = self._directory(slug) / "score.mscz"
        if not source.is_file():
            raise SongNotFound(slug)
        self.musescore.open(source)

    def _exported_content(self, raw, revision):
        return exported_musicxml_content(self.musescore.export_mxl(raw, revision).read_bytes())

    def _same_import(self, existing, raw, musicxml):
        try:
            stored = existing.read_bytes()
            return (stored == raw or (musicxml is not None and
                    self._exported_content(stored, sha256(stored).hexdigest()) == musicxml))
        except (ConversionError, OSError):
            return False

    def import_file(self, name, raw):
        source = Path(name)
        suffix = source.suffix.lower()
        if suffix not in (".mscz", ".mxl", ".musicxml"):
            raise ConversionError(UNSUPPORTED)
        if not raw:
            raise ConversionError("ファイルが空です。")
        if len(raw) > MAX_UPLOAD:
            raise ConversionError("ファイルは 12 MiB 以下にしてください。")
        stem = re.sub(r"[^\w-]+", "-", source.stem).strip("-")
        stem = stem.encode()[:200].decode(errors="ignore") or f"song-{sha256(raw).hexdigest()[:8]}"
        self.path.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(dir=self.path, prefix=".import-") as temp:
            stage = Path(temp)
            score = stage / "score.mscz"
            if suffix == ".mscz":
                score.write_bytes(raw)
            else:
                source = stage / ("source" + suffix)
                source.write_bytes(raw)
                self.musescore.convert(source, score)
                source.unlink()
                raw = score.read_bytes()
            revision = sha256(raw).hexdigest()
            stamp = file_stamp(score.stat())
            good = self._render(stem, raw, revision)
            musicxml = None
            index = 1
            while True:
                slug = stem if index == 1 else f"{stem}-{index}"
                directory = self.path / slug
                state = self._state(slug)
                with state.lock:
                    if not directory.exists() and not directory.is_symlink():
                        stage.rename(directory)
                        state.good = replace(good, chart=dict(good.chart, id=slug))
                        state.stamp, state.observed_revision, state.error = stamp, revision, None
                        return self._entry(directory, state)
                    existing = directory / "score.mscz"
                    if not directory.is_symlink() and existing.is_file():
                        if suffix != ".mscz" and musicxml is None:
                            musicxml = self._exported_content(raw, revision)
                        if self._same_import(existing, raw, musicxml):
                            self._refresh(slug, existing, state)
                            return self._entry(directory, state)
                index += 1
