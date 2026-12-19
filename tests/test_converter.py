from io import BytesIO
from pathlib import Path
import unittest
from zipfile import ZipFile

from converter import ConversionError, MAX_XML, read_musicxml, score_chart
from tests.fixtures import BASIC_XML, mxl, note, xml


def chart_from_xml(name, raw):
    score = read_musicxml(raw, compressed=name.endswith(".mxl"))
    return score_chart(score, "test", "Test")


class XmlConversionTests(unittest.TestCase):
    def test_musescore_export_has_written_addresses_and_passes(self):
        path = Path(__file__).with_name("data") / "fixture.mxl"
        score = read_musicxml(path.read_bytes(), compressed=True)
        chart = chart_from_xml(path.name, path.read_bytes())
        self.assertEqual([(bar["measure"], bar["pass"]) for bar in chart["bars"]],
                         [(0, 1), (1, 1), (2, 1), (1, 2), (3, 1)])
        self.assertEqual([(note["pitch"], note["hand"]) for note in chart["notes"]],
                         [(48, "L"), (72, "R"), (74, "R"), (76, "R"), (74, "R"), (77, "R")])
        self.assertEqual(chart["chords"], [{"time": 0, "root": "C", "quality": "", "bass": None}])
        self.assertEqual(chart["keys"], [{"time": 0, "fifths": 0, "mode": "major"}])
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
        chart = chart_from_xml("曲.musicxml", score)
        self.assertEqual((chart["title"], chart["composer"]), ("テスト", "奏者"))
        self.assertEqual([(n["pitch"], n["name"], n["hand"]) for n in chart["notes"]],
                         [(60, "C4", "L"), (72, "C5", "R"), (76, "E5", "R"), (46, "A♯2", "L")])
        self.assertEqual(chart["notes"][1]["duration"], 1.25)
        self.assertEqual(chart["chords"], [{"time": 0, "root": "D♭", "quality": "m7", "bass": "F"}])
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
        chart = chart_from_xml("names.musicxml", score)
        self.assertEqual([(n["pitch"], n["name"]) for n in chart["notes"]], [(63, "E♭4"), (63, "D♯4")])

    def test_keys_follow_repeats_and_transposing_parts_report_concert_pitch(self):
        def key(fifths, mode=None, extra=""):
            mode = f"<mode>{mode}</mode>" if mode else ""
            return f"<attributes>{extra}<key><fifths>{fifths}</fifths>{mode}</key></attributes>"

        score = xml(
            key(-3, "minor") + '<barline location="left"><repeat direction="forward"/></barline>' + note("C"),
            key(2) + note("D") + '<barline><repeat direction="backward"/></barline>',
            '<harmony><kind>none</kind></harmony>' + note("E"),
        )
        chart = chart_from_xml("keys.musicxml", score)
        self.assertEqual([(k["time"], k["fifths"], k["mode"]) for k in chart["keys"]],
                         [(0, -3, "minor"), (2, 2, "major"), (4, -3, "minor"), (6, 2, "major")])
        self.assertEqual(chart["chords"], [{"time": 8, "root": None, "quality": "N.C.", "bass": None}])

        clarinet = chart_from_xml("clarinet.musicxml", xml(
            key(2).replace("<key>", "<transpose><diatonic>-1</diatonic><chromatic>-2</chromatic>"
                           "</transpose><key>") + note("D")))
        self.assertEqual(clarinet["keys"], [{"time": 0, "fifths": 0, "mode": "major"}])
        unkeyed = chart_from_xml("plain.musicxml", BASIC_XML)
        self.assertEqual(unkeyed["keys"], [{"time": 0, "fifths": 0, "mode": "major"}])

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
        chart = chart_from_xml("score.musicxml", score)
        self.assertEqual([n["pitch"] for n in chart["notes"]], [60, 62, 60, 64, 65])
        self.assertEqual([bar["number"] for bar in chart["bars"]], [1, 2, 3, 4, 5])
        self.assertTrue(any("D.S." in warning for warning in chart["warnings"]))

    def test_two_single_staff_parts_use_register_and_tie_is_unambiguous(self):
        score = (b'<score-partwise><part id="lower"><measure>' + note("C", 4).encode()
                 + b'</measure></part><part id="upper"><measure>' + note("D", 4).encode()
                 + b"</measure></part></score-partwise>")
        chart = chart_from_xml("parts.musicxml", score)
        self.assertEqual([(n["pitch"], n["hand"]) for n in chart["notes"]], [(60, "L"), (62, "R")])

    def test_mxl_rootfile_and_fallback(self):
        for use_container in [True, False]:
            with self.subTest(container=use_container):
                chart = chart_from_xml("score.mxl", mxl(BASIC_XML, use_container))
                self.assertEqual([n["hand"] for n in chart["notes"]], ["R", "L"])

    def test_mxl_finds_a_score_when_the_rootfile_reference_is_broken(self):
        archive = BytesIO()
        with ZipFile(archive, "w") as zipped:
            zipped.writestr("META-INF/container.xml", '<container><rootfiles>'
                             '<rootfile full-path="missing.xml"/><rootfile full-path="page.pdf"/>'
                             '</rootfiles></container>')
            zipped.writestr("page.pdf", b"%PDF-1.4")
            zipped.writestr("score.musicxml", BASIC_XML)
        chart = chart_from_xml("fallback.mxl", archive.getvalue())
        self.assertEqual([n["pitch"] for n in chart["notes"]], [60, 55])

    def test_mxl_expansion_limit_and_xml_entity_and_timewise_rejected(self):
        archive = BytesIO()
        with ZipFile(archive, "w", compression=8) as zipped:
            zipped.writestr("large.xml", b" " * (MAX_XML + 1))
        with self.assertRaisesRegex(ConversionError, "大きすぎます"):
            chart_from_xml("large.mxl", archive.getvalue())
        entity = '<!DOCTYPE score-partwise [<!ENTITY payload "test">]><score-partwise/>'
        for encoding in ["utf-8", "utf-16"]:
            with self.assertRaisesRegex(ConversionError, "実体宣言"):
                chart_from_xml("entity.musicxml", entity.encode(encoding))
        with self.assertRaisesRegex(ConversionError, "score-timewise"):
            chart_from_xml("timewise.musicxml", b"<score-timewise/>")


if __name__ == "__main__":
    unittest.main()
