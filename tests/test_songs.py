from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from converter import ConversionError
from musescore import MuseScore, find_mscore
from songs import Songs, rebase
from tests.fixtures import insert_measure


DATA = Path(__file__).with_name("data")
BOOKMARK = {"name": "Repeat", "a": {"measure": 1, "pass": 2}, "b": {"measure": 3, "pass": 1}}


class FixtureMuseScore:
    def export_mxl(self, raw, revision):
        if raw == b"broken":
            raise ConversionError("invalid score")
        return DATA / "fixture.mxl"

    def convert(self, source, target):
        if source.read_bytes() == b"<broken":
            raise ConversionError("invalid score")
        target.write_bytes((DATA / "fixture.mscz").read_bytes())

    def open(self, source):
        self.opened = source


class RebaseTests(unittest.TestCase):
    def test_equal_replace_and_delete_keep_the_pass(self):
        def expect(measure, old, new, expected):
            anchor = {"measure": measure, "pass": 2}
            self.assertEqual(rebase(anchor, old, new), {"measure": expected, "pass": 2})
            self.assertEqual(anchor, {"measure": measure, "pass": 2})

        expect(1, "abcd", "axbcd", 2)
        expect(2, "abcd", "axyd", 2)
        expect(2, "abcd", "axd", 1)
        expect(1, "abcd", "acd", 1)
        expect(3, "abcd", "ab", 1)
        expect(198, "a" * 199 + "b", "x" + "a" * 199 + "b", 199)


class SongManifestTests(unittest.TestCase):
    def test_saving_preserves_unknown_keys_and_reading_does_not_write(self):
        with TemporaryDirectory() as temp:
            path = Path(temp)
            songs = Songs(path, FixtureMuseScore())
            entry = songs.import_file("曲.mscz", (DATA / "fixture.mscz").read_bytes())
            manifest = path / "曲" / "manifest.json"
            manifest.write_text(json.dumps({"version": 2, "syncpoints": [{"beat": 1.5}]}))
            songs.save_bookmarks("曲", entry["revision"], [BOOKMARK])
            saved = manifest.read_bytes()
            self.assertEqual(songs.chart("曲")["bookmarks"], [BOOKMARK])
            self.assertEqual(manifest.read_bytes(), saved)
            result = json.loads(saved)
            self.assertEqual(result["syncpoints"], [{"beat": 1.5}])
            self.assertEqual(result["version"], 2)
            self.assertEqual(len(result["measure_hashes"]), 4)

    def test_broken_manifest_keeps_the_song_playable_and_is_not_overwritten(self):
        with TemporaryDirectory() as temp:
            path = Path(temp)
            songs = Songs(path, FixtureMuseScore())
            entry = songs.import_file("曲.mscz", (DATA / "fixture.mscz").read_bytes())
            manifest = path / "曲" / "manifest.json"
            manifest.write_text("{broken")
            loaded = songs.chart("曲")
            self.assertTrue(loaded["chart"]["bars"])
            self.assertEqual(loaded["bookmarks"], [])
            self.assertIn("manifest.json", loaded["error"])
            with self.assertRaises(ConversionError):
                songs.save_bookmarks("曲", entry["revision"], [BOOKMARK])
            self.assertEqual(manifest.read_text(), "{broken")

    def test_failed_content_stays_failed_until_the_bytes_change(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            musescore = FixtureMuseScore()
            songs = Songs(root, musescore)
            original = (DATA / "fixture.mscz").read_bytes()
            first = songs.import_file("fixture.mscz", original)
            path = root / "fixture" / "score.mscz"
            path.write_bytes(b"broken")
            failed = songs.revision("fixture")
            self.assertEqual(failed, {"revision": first["revision"], "error": "invalid score"})
            musescore.export_mxl = lambda raw, revision: DATA / "fixture.mxl"
            replacement = root / "replacement.mscz"
            replacement.write_bytes(b"broken")
            replacement.replace(path)
            self.assertEqual(songs.revision("fixture"), failed)
            path.write_bytes(original)
            self.assertEqual(songs.revision("fixture"), {"revision": first["revision"]})


@unittest.skipUnless(find_mscore(), "MuseScore layer requires PIANO_RHYTHM_MSCORE or mscore on PATH")
class SongConversionTests(unittest.TestCase):
    def test_importing_the_same_musicxml_twice_reuses_the_song(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            source = (DATA / "fixture-source.musicxml").read_bytes()
            first = Songs(root / "songs", MuseScore(cache=root / "cache")).import_file("piece.musicxml", source)
            songs = Songs(root / "songs", MuseScore(cache=root / "cache"))
            self.assertEqual(songs.import_file("piece.musicxml", source), first)
            changed = songs.import_file("piece.musicxml", insert_measure(source))
            self.assertEqual(changed["chart"]["id"], "piece-2")

    def test_real_edit_changes_revision_rebases_bookmark_and_keeps_last_good(self):
        with TemporaryDirectory() as temp:
            root = Path(temp)
            musescore = MuseScore(cache=root / "cache")
            songs = Songs(root / "songs", musescore)
            original = (DATA / "fixture.mscz").read_bytes()
            first = songs.import_file("fixture.mscz", original)
            self.assertEqual(first["revision"], sha256(original).hexdigest())
            songs.save_bookmarks("fixture", first["revision"], [BOOKMARK])
            directory = songs.path / "fixture"
            manifest = (directory / "manifest.json").read_bytes()
            score = directory / "score.mscz"
            score.write_bytes(b"broken")
            failed = songs.chart("fixture")
            self.assertEqual(failed["chart"], first["chart"])
            self.assertEqual(failed["revision"], first["revision"])
            self.assertTrue(failed["error"])
            self.assertEqual(songs.revision("fixture")["error"], failed["error"])

            source = root / "inserted.musicxml"
            source.write_bytes(insert_measure((DATA / "fixture-source.musicxml").read_bytes()))
            edited = root / "edited.mscz"
            musescore.convert(source, edited)
            edited.replace(score)
            revision = songs.revision("fixture")
            self.assertNotEqual(revision["revision"], first["revision"])
            self.assertNotIn("error", revision)
            chart = songs.chart("fixture")
            self.assertEqual([item["pitch"] for item in chart["chart"]["notes"]], [48, 72, 79, 74, 76, 74, 77])
            self.assertEqual(chart["bookmarks"], [{"name": "Repeat", "a": {"measure": 2, "pass": 2},
                                                   "b": {"measure": 4, "pass": 1}}])
            self.assertEqual((directory / "manifest.json").read_bytes(), manifest)
