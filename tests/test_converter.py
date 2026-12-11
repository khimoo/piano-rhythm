from io import BytesIO
from struct import unpack
import unittest
from zipfile import ZipFile

from converter import ConversionError, MAX_XML, convert
from tests.fixtures import BASIC_MIDI, BASIC_XML, EOT, mxl, note, smf, xml


class XmlConversionTests(unittest.TestCase):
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
        chart, midi = convert("曲.musicxml", score)
        self.assertEqual((chart["title"], chart["composer"]), ("テスト", "奏者"))
        self.assertEqual([(n["pitch"], n["hand"]) for n in chart["notes"]],
                         [(60, "L"), (72, "R"), (76, "R"), (46, "L")])
        self.assertEqual(chart["notes"][1]["duration"], 1.25)
        self.assertEqual(chart["chords"], [{"time": 0, "symbol": "D♭m7/F"}])
        self.assertEqual(chart["tempos"], [{"time": 0, "bpm": 60}, {"time": 1, "bpm": 120}])
        self.assertEqual(chart["bars"], [
            {"number": 0, "start": 0, "end": 1, "num": 4, "den": 4, "beats": [0]},
            {"number": 2, "start": 1, "end": 1.75, "num": 3, "den": 8, "beats": [1, 1.25, 1.5]},
        ])
        self.assertTrue(chart["warnings"])
        swapped, _ = convert("output.mid", midi)
        self.assertEqual(swapped["bars"], chart["bars"])
        self.assertEqual(swapped["tempos"], chart["tempos"])
        self.assertEqual(swapped["notes"], chart["notes"])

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
        chart, _ = convert("score.xml", score)
        self.assertEqual([n["pitch"] for n in chart["notes"]], [60, 62, 60, 64, 65])
        self.assertEqual([bar["number"] for bar in chart["bars"]], [1, 2, 3, 4, 5])
        self.assertTrue(any("D.S." in warning for warning in chart["warnings"]))

    def test_two_single_staff_parts_use_register_and_tie_is_unambiguous(self):
        score = (b'<score-partwise><part id="lower"><measure>' + note("C", 4).encode()
                 + b'</measure></part><part id="upper"><measure>' + note("D", 4).encode()
                 + b"</measure></part></score-partwise>")
        chart, _ = convert("parts.xml", score)
        self.assertEqual([(n["pitch"], n["hand"]) for n in chart["notes"]], [(60, "L"), (62, "R")])

    def test_mxl_rootfile_and_fallback(self):
        for use_container in [True, False]:
            with self.subTest(container=use_container):
                chart, _ = convert("score.mxl", mxl(BASIC_XML, use_container))
                self.assertEqual([n["hand"] for n in chart["notes"]], ["R", "L"])

    def test_mxl_finds_a_score_when_the_rootfile_reference_is_broken(self):
        archive = BytesIO()
        with ZipFile(archive, "w") as zipped:
            zipped.writestr("META-INF/container.xml", '<container><rootfiles>'
                             '<rootfile full-path="missing.xml"/><rootfile full-path="page.pdf"/>'
                             '</rootfiles></container>')
            zipped.writestr("page.pdf", b"%PDF-1.4")
            zipped.writestr("score.musicxml", BASIC_XML)
        chart, _ = convert("fallback.mxl", archive.getvalue())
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
                convert("entity.xml", entity.encode(encoding))
        with self.assertRaisesRegex(ConversionError, "score-timewise"):
            convert("timewise.xml", b"<score-timewise/>")


class MidiConversionTests(unittest.TestCase):
    def test_format_zero_running_status_drums_sysex_metadata_overlaps_and_unclosed(self):
        track = bytes.fromhex(
            "00 ff 51 03 07 a1 20 "
            "00 f0 03 01 02 f7 "
            "00 ff 01 03 61 62 63 "
            "00 90 3c 64 78 3c 32 "
            "00 99 24 7f "
            "00 91 30 40 "
            "78 90 3c 00 78 3c 00 "
            "00 91 30 00 "
            "00 90 40 44 78 ff 2f 00"
        )
        chart, _ = convert("running.midi", smf(track))
        self.assertEqual([(n["pitch"], n["hand"], n["velocity"]) for n in chart["notes"]],
                         [(60, "R", 100), (48, "L", 64), (60, "R", 50), (64, "R", 68)])
        self.assertEqual([n["duration"] for n in chart["notes"]], [.25, .25, .25, .125])
        self.assertIn("1 個", chart["warnings"][0])

    def test_format_one_tempo_and_meters_across_tracks_and_hand_means(self):
        low = bytes.fromhex("00 90 3e 50 83 60 80 3e 00 00 ff 51 03 03 d0 90 83 60 ff 2f 00")
        high = bytes.fromhex("00 ff 58 04 03 02 18 08 00 90 48 50 87 40 80 48 00") + EOT
        chart, _ = convert("score.mid", smf(low, high))
        self.assertEqual([(n["pitch"], n["hand"], n["duration"]) for n in chart["notes"]],
                         [(62, "L", .5), (72, "R", .75)])
        self.assertEqual(chart["tempos"], [{"time": 0, "bpm": 120}, {"time": .5, "bpm": 240}])
        self.assertEqual(chart["bars"][0]["beats"], [0, .5])
        self.assertEqual(chart["bars"][0]["num"], 3)

    def test_round_trip_keeps_inverted_hands_one_empty_track_and_nested_overlaps(self):
        score = xml('<attributes><divisions>7</divisions><staves>2</staves></attributes>'
                    + note("C", 3, 17, '<staff>1</staff>')
                    + '<backup><duration>17</duration></backup><forward><duration>2</duration></forward>'
                    + note("C", 3, 2, '<voice>2</voice><staff>1</staff>'))
        source, midi = convert("nested.musicxml", score)
        self.assertEqual(unpack(">HHH", midi[8:14])[:2], (1, 2))
        self.assertEqual(midi.count(b"MTrk"), 2)
        self.assertIn(b"Right Hand", midi)
        self.assertIn(b"Left Hand", midi)
        decoded, _ = convert("nested.mid", midi)
        self.assertEqual(len(decoded["notes"]), 2)
        for original, new in zip(source["notes"], decoded["notes"]):
            for field in ["pitch", "hand", "velocity"]:
                self.assertEqual(original[field], new[field])
            for field in ["start", "duration"]:
                self.assertAlmostEqual(original[field], new[field], delta=.002)
        for original, new in zip(source["bars"][0]["beats"], decoded["bars"][0]["beats"]):
            self.assertAlmostEqual(original, new, delta=.002)

    def test_midi_timing_round_trip_does_not_accumulate_tempo_quantization(self):
        measure = (
            '<attributes><divisions>7</divisions><time><beats>1</beats><beat-type>4</beat-type></time></attributes>'
            '<direction><sound tempo="87.3"/></direction>' + note("C", duration=1)
            + '<direction><sound tempo="132.7"/></direction>' + note("C", duration=6)
        )
        source, midi = convert("changes.xml", xml(*([measure] * 400)))
        rebuilt, _ = convert("changes.mid", midi)
        self.assertEqual(len(source["tempos"]), len(rebuilt["tempos"]))
        for original, new in zip(source["tempos"], rebuilt["tempos"]):
            self.assertEqual(original["bpm"], new["bpm"])
            self.assertAlmostEqual(original["time"], new["time"], delta=.002)
        for original, new in zip(source["bars"], rebuilt["bars"]):
            self.assertAlmostEqual(original["start"], new["start"], delta=.002)
            self.assertAlmostEqual(original["end"], new["end"], delta=.002)

    def test_truncated_smpte_and_invalid_running_status_fail_cleanly(self):
        for clip in [BASIC_MIDI[:5], BASIC_MIDI[:-1]]:
            with self.assertRaisesRegex(ConversionError, "途中"):
                convert("broken.mid", clip)
        with self.assertRaisesRegex(ConversionError, "SMPTE"):
            convert("smpte.mid", smf(EOT, division=0xE728))
        with self.assertRaisesRegex(ConversionError, "ランニング"):
            convert("broken.mid", smf(b"\x00\x3c\x50" + EOT))


if __name__ == "__main__":
    unittest.main()
