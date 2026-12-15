from io import BytesIO
from pathlib import Path
import unittest
from zipfile import ZipFile

from converter import ConversionError, MAX_XML, convert, read_musicxml
from tests.fixtures import (BASIC_MSCZ, BASIC_XML, TIE_START, TIE_STOP, chord, mscx, mscz, mxl, note,
                            rest, xml)


class XmlConversionTests(unittest.TestCase):
    def test_musescore_export_has_written_addresses_and_passes(self):
        path = Path(__file__).with_name("data") / "fixture.mxl"
        score = read_musicxml(path.read_bytes(), compressed=True)
        chart = convert(path.name, path.read_bytes())
        self.assertEqual([(bar["measure"], bar["pass"]) for bar in chart["bars"]],
                         [(0, 1), (1, 1), (2, 1), (1, 2), (3, 1)])
        self.assertEqual([(note["pitch"], note["hand"]) for note in chart["notes"]],
                         [(48, "L"), (72, "R"), (74, "R"), (76, "R"), (74, "R"), (77, "R")])
        self.assertEqual(chart["chords"], [{"time": 0, "symbol": "C"}])
        self.assertEqual(len(set(score.measure_hashes)), 4)
        for fingerprint in score.measure_hashes:
            self.assertRegex(fingerprint, r"^[a-f0-9]{16}$")

    def test_fingerprints_ignore_number_and_include_all_parts_and_music(self):
        def fingerprint(part1, part2, number="1"):
            return read_musicxml(
                f'<score-partwise><part><measure number="{number}">{part1}</measure></part>'
                f'<part><measure>{part2}</measure></part></score-partwise>'.encode()
            ).measure_hashes[0]

        first = note("C")
        second = note("A", 0, extra="<staff>3</staff>")
        original = fingerprint(first, second)
        self.assertEqual(fingerprint(first, second, "X12"), original)
        for edit in [
            note("B", 0, extra="<staff>3</staff>"),
            note("A", 0, 3, extra="<staff>3</staff>"),
            note("A", 0, extra="<staff>4</staff>"),
            '<forward><duration>1</duration></forward>' + second,
            '<harmony><root><root-step>C</root-step></root><kind>minor</kind></harmony>' + second,
            '<attributes><time><beats>3</beats><beat-type>4</beat-type></time></attributes>' + second,
        ]:
            with self.subTest(edit=edit):
                self.assertNotEqual(fingerprint(first, edit), original)

    def test_voices_ties_pickup_tempo_meter_and_harmony(self):
        score = xml(
            '<attributes><divisions>4</divisions><staves>2</staves></attributes>'
            '<direction><direction-type><metronome><beat-unit>eighth</beat-unit><beat-unit-dot/>'
            '<per-minute>80</per-minute></metronome></direction-type></direction>'
            '<harmony><root><root-step>D</root-step><root-alter>-1</root-alter></root>'
            '<kind>minor-seventh</kind><bass><bass-step>F</bass-step></bass></harmony>'
            '<note><grace/><pitch><step>B</step><octave>4</octave></pitch></note>'
            + note("C", 5, extra='<tie type="start"/><staff>1</staff>')
            + note("E", 5, extra='<chord/><staff>1</staff>')
            + '<backup><duration>4</duration></backup>'
            + note("C", 4, extra="<staff>2</staff>"),
            '<attributes><divisions>8</divisions><time><beats>3</beats><beat-type>8</beat-type></time>'
            '<transpose number="2"><chromatic>-2</chromatic><octave-change>-1</octave-change>'
            '</transpose></attributes>'
            '<direction><sound tempo="120"/></direction>'
            + note("C", 5, 4, '<notations><tied type="stop"/></notations><staff>1</staff>')
            + '<forward><duration>4</duration></forward><note><rest/><duration>4</duration></note>'
            + '<backup><duration>12</duration></backup>'
            + note("C", 4, 4, "<staff>2</staff>")
            + '<note><unpitched/><duration>4</duration><staff>2</staff></note>',
        ).decode().replace('number="1"', 'number="0" implicit="yes"', 1)
        score = ('<?xml version="1.0" encoding="UTF-16"?>'
                 '<!DOCTYPE score-partwise SYSTEM "http://example.invalid/musicxml.dtd">'
                 + score).encode("utf-16")
        chart = convert("曲.musicxml", score)
        self.assertEqual((chart["title"], chart["composer"]), ("テスト", "奏者"))
        self.assertEqual([(n["pitch"], n["name"], n["hand"]) for n in chart["notes"]],
                         [(60, "C4", "L"), (72, "C5", "R"), (76, "E5", "R"), (46, "A♯2", "L")])
        self.assertEqual(chart["notes"][1]["duration"], 1.25)
        self.assertEqual(chart["chords"], [{"time": 0, "symbol": "D♭m7/F"}])
        self.assertEqual(chart["tempos"], [{"time": 0, "bpm": 60}, {"time": 1, "bpm": 120}])
        self.assertEqual(chart["bars"], [
            {"number": 0, "start": 0, "end": 1, "num": 4, "den": 4, "beats": [0], "measure": 0, "pass": 1},
            {"number": 2, "start": 1, "end": 1.75, "num": 3, "den": 8, "beats": [1, 1.25, 1.5], "measure": 1, "pass": 1},
        ])
        self.assertTrue(chart["warnings"])

    def test_musicxml_names_keep_the_written_accidental(self):
        score = xml("<attributes><divisions>4</divisions></attributes>"
                    + note("E", 4, extra="").replace("<step>E</step>", "<step>E</step><alter>-1</alter>")
                    + note("D", 4).replace("<step>D</step>", "<step>D</step><alter>1</alter>"))
        chart = convert("names.musicxml", score)
        self.assertEqual([(n["pitch"], n["name"]) for n in chart["notes"]], [(63, "E♭4"), (63, "D♯4")])

    def test_repeats_first_and_second_endings_and_jump_warning(self):
        score = xml(
            '<barline location="left"><repeat direction="forward"/></barline>' + note("C"),
            '<barline location="left"><ending number="1" type="start"/></barline>' + note("D")
            + '<barline><ending number="1" type="stop"/><repeat direction="backward"/></barline>',
            '<barline location="left"><ending number="2" type="start"/></barline>' + note("E")
            + '<barline><ending number="2" type="discontinue"/></barline>',
            '<direction><direction-type><words>D.S. al Coda</words></direction-type></direction>'
            + note("F"),
        )
        chart = convert("score.musicxml", score)
        self.assertEqual([n["pitch"] for n in chart["notes"]], [60, 62, 60, 64, 65])
        self.assertEqual([bar["number"] for bar in chart["bars"]], [1, 2, 3, 4, 5])
        self.assertTrue(any("D.S." in warning for warning in chart["warnings"]))

    def test_two_single_staff_parts_use_register_and_tie_is_unambiguous(self):
        score = (b'<score-partwise><part id="lower"><measure>' + note("C", 4).encode()
                 + b'</measure></part><part id="upper"><measure>' + note("D", 4).encode()
                 + b"</measure></part></score-partwise>")
        chart = convert("parts.musicxml", score)
        self.assertEqual([(n["pitch"], n["hand"]) for n in chart["notes"]], [(60, "L"), (62, "R")])

    def test_mxl_rootfile_and_fallback(self):
        for use_container in [True, False]:
            with self.subTest(container=use_container):
                chart = convert("score.mxl", mxl(BASIC_XML, use_container))
                self.assertEqual([n["hand"] for n in chart["notes"]], ["R", "L"])

    def test_mxl_finds_a_score_when_the_rootfile_reference_is_broken(self):
        archive = BytesIO()
        with ZipFile(archive, "w") as zipped:
            zipped.writestr("META-INF/container.xml", '<container><rootfiles>'
                             '<rootfile full-path="missing.xml"/><rootfile full-path="page.pdf"/>'
                             '</rootfiles></container>')
            zipped.writestr("page.pdf", b"%PDF-1.4")
            zipped.writestr("score.musicxml", BASIC_XML)
        chart = convert("fallback.mxl", archive.getvalue())
        self.assertEqual([n["pitch"] for n in chart["notes"]], [60, 55])

    def test_mxl_expansion_limit_and_xml_entity_and_timewise_rejected(self):
        archive = BytesIO()
        with ZipFile(archive, "w", compression=8) as zipped:
            zipped.writestr("large.xml", b" " * (MAX_XML + 1))
        with self.assertRaisesRegex(ConversionError, "大きすぎます"):
            convert("large.mxl", archive.getvalue())
        entity = '<!DOCTYPE score-partwise [<!ENTITY payload "test">]><score-partwise/>'
        for encoding in ["utf-8", "utf-16"]:
            with self.assertRaisesRegex(ConversionError, "実体宣言"):
                convert("entity.musicxml", entity.encode(encoding))
        with self.assertRaisesRegex(ConversionError, "score-timewise"):
            convert("timewise.musicxml", b"<score-timewise/>")


class MsczConversionTests(unittest.TestCase):
    def test_pickup_ties_graces_rests_tempo_and_tpc_names(self):
        right = [
            ("1/4", '<TimeSig><sigN>3</sigN><sigD>4</sigD></TimeSig><Tempo><tempo>2</tempo></Tempo>'
                    + chord(63, 11)),
            '<Harmony><root>16</root><name>m7</name></Harmony>'
            + chord(65, 13, "eighth", "<acciaccatura/>")
            + chord(66, 20, "half", "<dots>1</dots>", TIE_START),
            chord(66, 20, inside=TIE_STOP) + rest()
            + chord(75, 23, "eighth", "<appoggiatura/>") + chord(76, 18),
        ]
        left = [
            ("1/4", rest()),
            chord(48, 14, "half", "<dots>1</dots>"),
            rest("measure", "<duration>3/4</duration>"),
        ]
        chart = convert("曲.mscz", mscz(mscx(right, left)))
        self.assertEqual((chart["title"], chart["composer"]), ("ワルツ", "作曲者"))
        self.assertEqual([(n["name"], n["hand"], n["start"], n["duration"]) for n in chart["notes"]], [
            ("E♭4", "R", 0, .5),
            ("C3", "L", .5, 1.5),
            ("F4", "R", .5, .0625),
            ("F♯4", "R", .5625, 1.9375),
            ("D♯5", "R", 3, .25),
            ("E5", "R", 3.25, .25),
        ])
        self.assertEqual([n["pitch"] for n in chart["notes"]], [63, 48, 65, 66, 75, 76])
        self.assertEqual(chart["bars"], [
            {"number": 0, "start": 0, "end": .5, "num": 3, "den": 4, "beats": [0], "measure": 0, "pass": 1},
            {"number": 1, "start": .5, "end": 2, "num": 3, "den": 4, "beats": [.5, 1, 1.5], "measure": 1, "pass": 1},
            {"number": 2, "start": 2, "end": 3.5, "num": 3, "den": 4, "beats": [2, 2.5, 3], "measure": 2, "pass": 1},
        ])
        self.assertEqual(chart["tempos"], [{"time": 0, "bpm": 120}])
        self.assertEqual(chart["chords"], [{"time": .5, "symbol": "Dm7"}])
        self.assertEqual(chart["duration"], 3.5)
        self.assertEqual(chart["warnings"], [])

    def test_tuplets_from_musescore_3_and_4_and_extra_staves(self):
        triplet = ("<Tuplet{id}><normalNotes>2</normalNotes><actualNotes>3</actualNotes>"
                   "<baseNote>eighth</baseNote></Tuplet>")
        four = triplet.format(id="") + "".join(chord(60 + i, 14 + 2 * i, "eighth") for i in range(3))
        four += "<endTuplet/>" + rest("half", "<dots>1</dots>")
        three = triplet.format(id=' id="1"') + "".join(
            chord(60 + i, 14 + 2 * i, "eighth", "<Tuplet>1</Tuplet>") for i in range(3)) + rest("half", "<dots>1</dots>")
        for version, voice in [("4.20", four), ("3.02", three)]:
            with self.subTest(version=version):
                chart = convert("t.mscz", mscz(mscx([voice], [rest("whole")], [chord(40, 18, "whole")],
                                                    version=version)))
                self.assertEqual([round(n["start"], 6) for n in chart["notes"]], [0, round(1 / 6, 6), round(1 / 3, 6)])
                self.assertEqual({n["hand"] for n in chart["notes"]}, {"R"})
                self.assertEqual(chart["bars"][0]["number"], 1)
                self.assertIn("3段目以降の譜表は省略しました。", chart["warnings"])

    def test_archive_without_container_prefers_the_full_score_and_rejects_old_files(self):
        excerpt = mscx([chord(40, 18)])
        archive = BytesIO()
        with ZipFile(archive, "w") as zipped:
            zipped.writestr("Excerpts/Left/Left.mscx", excerpt)
            zipped.writestr("Thumbnails/thumbnail.png", b"\x89PNG")
            zipped.writestr("score.mscx", mscx([chord(60, 14)], [chord(55, 15)]))
        chart = convert("full.mscz", archive.getvalue())
        self.assertEqual([(n["name"], n["hand"]) for n in chart["notes"]], [("G3", "L"), ("C4", "R")])
        self.assertEqual(convert("basic.mscz", BASIC_MSCZ)["notes"], chart["notes"])
        with self.assertRaisesRegex(ConversionError, "MuseScore 3 以降"):
            convert("old.mscz", mscz(mscx([chord(60, 14)], version="2.06")))

    def test_midi_and_other_formats_are_rejected_with_the_supported_list(self):
        for name in ["曲.mid", "曲.midi", "曲.xml", "曲.mscx"]:
            with self.subTest(name=name):
                with self.assertRaisesRegex(ConversionError,
                                            r"^MuseScore 形式（\.mscz / \.mxl / \.musicxml）のみ対応しています"):
                    convert(name, b"MThd")

if __name__ == "__main__":
    unittest.main()
