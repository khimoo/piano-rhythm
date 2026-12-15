from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from converter import read_musicxml, score_chart
from musescore import MuseScore, find_mscore


DATA = Path(__file__).with_name("data")


@unittest.skipUnless(find_mscore(), "MuseScore layer requires PIANO_RHYTHM_MSCORE or mscore on PATH")
class MuseScoreTests(unittest.TestCase):
    def test_real_export_is_reused_by_content(self):
        raw = (DATA / "fixture.mscz").read_bytes()
        revision = sha256(raw).hexdigest()
        with TemporaryDirectory() as temp:
            musescore = MuseScore(cache=Path(temp))
            with patch.object(musescore, "convert", wraps=musescore.convert) as convert:
                with ThreadPoolExecutor(3) as workers:
                    exports = list(workers.map(lambda _: musescore.export_mxl(raw, revision), range(3)))
                self.assertEqual(convert.call_count, 1)
            self.assertEqual(len(set(exports)), 1)
            exported = exports[0]
            self.assertRegex(exported.name, rf"^{revision}-[\w.-]+\.mxl$")
            chart = score_chart(read_musicxml(exported.read_bytes(), compressed=True), "test", "Test")
            self.assertEqual([n["pitch"] for n in chart["notes"]], [48, 72, 74, 76, 74, 77])
            before = exported.stat()
            self.assertEqual(musescore.export_mxl(raw, revision), exported)
            after = exported.stat()
            self.assertEqual((after.st_ino, after.st_mtime_ns), (before.st_ino, before.st_mtime_ns))
            self.assertEqual(list(Path(temp).iterdir()), [exported])
