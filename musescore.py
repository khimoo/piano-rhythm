from concurrent.futures import Future
from functools import cache
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
from tempfile import TemporaryDirectory
from threading import Lock, Thread

from converter import ConversionError


def find_mscore():
    return shutil.which(os.environ.get("PIANO_RHYTHM_MSCORE") or "mscore")


def run_headless(executable, *args):
    if not executable:
        raise ConversionError("MuseScore が見つかりません。PIANO_RHYTHM_MSCORE を確認してください。")
    with TemporaryDirectory(prefix="piano-rhythm-mscore-") as home:
        root = Path(home)
        runtime = root / "run"
        runtime.mkdir(mode=0o700)
        env = {key: os.environ[key] for key in ("PATH", "LANG") if key in os.environ}
        env.update(HOME=home, XDG_CONFIG_HOME=str(root / "config"), XDG_DATA_HOME=str(root / "data"),
                   XDG_CACHE_HOME=str(root / "cache"), XDG_RUNTIME_DIR=str(runtime),
                   QT_QPA_PLATFORM="offscreen", MU_QT_QPA_PLATFORM="offscreen", SKIP_LIBJACK="1")
        try:
            with subprocess.Popen([executable, *args], env=env, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                  start_new_session=True) as process:
                try:
                    output, _ = process.communicate(timeout=20)
                except subprocess.TimeoutExpired as error:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    process.communicate()
                    raise ConversionError("MuseScore の変換がタイムアウトしました。") from error
        except OSError as error:
            raise ConversionError(f"MuseScore を起動できませんでした。{error.strerror}") from error
    if process.returncode:
        raise ConversionError(f"MuseScore が譜面を変換できませんでした（終了コード {process.returncode}）。")
    return output


_version_lock = Lock()


@cache
def version(executable):
    output = run_headless(executable, "--version").decode(errors="replace")
    match = re.search(r"MuseScore\d*\s+([0-9][\w.+-]*)", output, re.IGNORECASE)
    if not match:
        raise ConversionError("MuseScore の版を確認できませんでした。")
    return match[1]


class MuseScore:
    def __init__(self, cache=None):
        self.executable = find_mscore()
        cache_home = os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache"
        self.cache = cache if cache is not None else Path(cache_home) / "piano-rhythm" / "mxl"
        self._guard = Lock()
        self._exports = {}

    def convert(self, source, target):
        run_headless(self.executable, "-o", str(target), str(source))
        if not target.is_file() or not target.stat().st_size:
            raise ConversionError("MuseScore が変換した譜面を出力しませんでした。")

    def export_mxl(self, raw, revision):
        with _version_lock:
            release = version(self.executable)
        target = self.cache / f"{revision}-{release}.mxl"
        with self._guard:
            started = self._exports.get(revision)
            if started is None:
                self._exports[revision] = pending = Future()
        if started is not None:
            return started.result()
        try:
            if not target.is_file():
                self.cache.mkdir(parents=True, exist_ok=True)
                with TemporaryDirectory(dir=self.cache, prefix=".export-") as temp:
                    source = Path(temp) / "score.mscz"
                    source.write_bytes(raw)
                    output = Path(temp) / "score.mxl"
                    self.convert(source, output)
                    os.replace(output, target)
        except BaseException as error:
            pending.set_exception(error)
            raise
        else:
            pending.set_result(target)
            return target
        finally:
            with self._guard:
                del self._exports[revision]

    def open(self, source):
        if not self.executable:
            raise ConversionError("MuseScore が見つかりません。PIANO_RHYTHM_MSCORE を確認してください。")
        gui = subprocess.Popen([self.executable, str(source.resolve())], stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
        Thread(target=gui.wait, daemon=True).start()
