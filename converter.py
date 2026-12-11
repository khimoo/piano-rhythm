"""Chart v1 is the shared wire format.

Notes are sorted by (start, pitch), with pitch, start, duration, velocity (1–127),
and hand (R or L). Bars have number, start, end, beats, num, and den. Chords
have time and symbol. Tempos have time and bpm. All times are in seconds.
Metadata includes version, id, title, composer, duration, warnings, and
youtube (null or {videoId, offsetSec}).
"""

from bisect import bisect_right
from collections import defaultdict, deque
from dataclasses import dataclass, field
from fractions import Fraction
from hashlib import sha256
from io import BytesIO
from pathlib import Path
import math
import re
import struct
import xml.etree.ElementTree as ET
import zipfile
import zlib


MAX_UPLOAD = 12 * 1024 * 1024
MAX_XML = 32 * 1024 * 1024
MAX_BARS = 20000
MAX_NOTES = 200000
DEFAULT_TEMPO = 500000
MIDI_PPQ = 15360
MIDI_TAG = b"piano-rhythm:v1:"
PITCH_CLASSES = dict(zip("CDEFGAB", (0, 2, 4, 5, 7, 9, 11)))
BEAT_UNITS = {
    name: Fraction(4, 2**i)
    for i, name in enumerate(("whole", "half", "quarter", "eighth", "16th",
                              "32nd", "64th", "128th", "256th", "512th", "1024th"))
}
BEAT_UNITS.update(breve=8, long=16, maxima=32)
CHORD_SUFFIX = {
    "major": "", "minor": "m", "augmented": "+", "diminished": "dim",
    "dominant": "7", "major-seventh": "maj7", "minor-seventh": "m7",
    "diminished-seventh": "dim7", "augmented-seventh": "+7",
    "half-diminished": "m7♭5", "major-minor": "m(maj7)",
    "major-sixth": "6", "minor-sixth": "m6", "dominant-ninth": "9",
    "major-ninth": "maj9", "minor-ninth": "m9", "dominant-11th": "11",
    "major-11th": "maj11", "minor-11th": "m11", "dominant-13th": "13",
    "major-13th": "maj13", "minor-13th": "m13", "suspended-second": "sus2",
    "suspended-fourth": "sus4", "power": "5", "other": "",
}
JUMP_WORDS = re.compile(r"\b(?:d\s*\.\s*[cs]\s*\.|da capo\b|dal segno\b)", re.I)


class ConversionError(ValueError):
    pass


@dataclass(frozen=True)
class Meter:
    num: int = 4
    den: int = 4

    @property
    def beat(self):
        return Fraction(4, self.den)

    @property
    def length(self):
        return self.num * self.beat


@dataclass
class Note:
    pitch: int
    start: Fraction
    length: Fraction
    velocity: int
    hand: str = ""


@dataclass(frozen=True)
class Bar:
    number: int
    start: Fraction
    end: Fraction
    meter: Meter
    beat_count: int | None = None


@dataclass
class Score:
    notes: list = field(default_factory=list)
    bars: list = field(default_factory=list)
    chords: dict = field(default_factory=dict)
    tempos: dict = field(default_factory=lambda: {0: DEFAULT_TEMPO})
    warnings: set = field(default_factory=set)
    title: str = ""
    composer: str = ""
    end: Fraction = Fraction(0)


class TempoMap:
    def __init__(self, tempos):
        self.positions = sorted(tempos)
        self.values = [tempos[position] for position in self.positions]
        self.seconds = [0.0]
        for index in range(1, len(self.positions)):
            length = self.positions[index] - self.positions[index - 1]
            self.seconds.append(self.seconds[-1] + length * self.values[index - 1] / 1e6)

    def to_seconds(self, position):
        i = bisect_right(self.positions, position) - 1
        return self.seconds[i] + (position - self.positions[i]) * self.values[i] / 1e6


def score_chart(score, chart_id, fallback_title):
    if not score.notes:
        raise ConversionError("演奏できるピアノの音符がありません。")
    if len(score.notes) > MAX_NOTES:
        raise ConversionError("音符が多すぎます。譜面を分割してください。")
    clock = TempoMap(score.tempos)
    notes = []
    for note in score.notes:
        start = clock.to_seconds(note.start)
        end = clock.to_seconds(note.start + note.length)
        notes.append(dict(pitch=note.pitch, start=start, duration=end - start,
                          velocity=note.velocity, hand=note.hand))
    notes.sort(key=lambda note: (note["start"], note["pitch"]))
    bars = []
    for bar in score.bars:
        if bar.beat_count is None:
            count = min(bar.meter.num, math.ceil((bar.end - bar.start) / bar.meter.beat))
        else:
            count = bar.beat_count
        beat_positions = (bar.start + i * bar.meter.beat for i in range(count))
        bars.append(dict(number=bar.number, start=clock.to_seconds(bar.start),
                         end=clock.to_seconds(bar.end), num=bar.meter.num, den=bar.meter.den,
                         beats=[clock.to_seconds(pos) for pos in beat_positions]))
    return dict(
        version=1, id=chart_id, title=(score.title or fallback_title)[:250],
        composer=score.composer[:250], duration=clock.to_seconds(score.end),
        notes=notes, bars=bars, warnings=sorted(score.warnings), youtube=None,
        chords=[dict(time=clock.to_seconds(pos), symbol=symbol)
                for pos, symbol in sorted(score.chords.items()) if 0 <= pos <= score.end],
        tempos=[dict(time=t, bpm=60000000 / value)
                for pos, t, value in zip(clock.positions, clock.seconds, clock.values)
                if pos <= score.end],
    )


def xml_root(raw):
    if len(raw) > MAX_XML:
        raise ConversionError("展開後の MusicXML が大きすぎます。")
    if b"<!ENTITY" in raw.replace(b"\0", b""):
        raise ConversionError("実体宣言を含む XML は読み込めません。")
    root = ET.fromstring(raw)
    for node in root.iter():
        node.tag = node.tag.rsplit("}", 1)[-1]
    return root


def mxl_root(raw):
    with zipfile.ZipFile(BytesIO(raw)) as archive:
        entries = archive.infolist()
        if sum(item.file_size for item in entries) > MAX_XML:
            raise ConversionError("展開後の MXL が大きすぎます。")
        files = {item.filename: item for item in entries if not item.is_dir()}

        def read_root(name):
            entry = files[name]
            if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                raise ConversionError("MXL の圧縮形式に対応していません。")
            with archive.open(entry) as stream:
                return xml_root(stream.read(entry.file_size + 1))

        candidates = []
        if "META-INF/container.xml" in files:
            try:
                container = read_root("META-INF/container.xml")
                for entry in container.findall(".//rootfile"):
                    if entry.get("full-path") in files:
                        candidates.append(entry.get("full-path"))
            except ET.ParseError:
                pass
        candidates.extend(name for name in files if not name.startswith("META-INF/") and
                          name.lower().endswith((".xml", ".musicxml")))
        for name in dict.fromkeys(candidates):
            try:
                root = read_root(name)
            except ET.ParseError:
                continue
            if root.tag in ("score-partwise", "score-timewise"):
                return root
    raise ConversionError("MXL に譜面ファイルが見つかりません。")


def meter_from_xml(node, current):
    beats = node.findall("beats")
    types = node.findall("beat-type")
    if not beats or len(beats) != len(types):
        return current
    denominators = [int(item.text) for item in types]
    if any(not 1 <= den <= 1024 for den in denominators):
        raise ConversionError("MusicXML の拍子を読み込めません。")
    den = math.lcm(*denominators)
    num = sum(sum(map(int, item.text.split("+"))) * den // beat_type
              for item, beat_type in zip(beats, denominators))
    if not 1 <= num <= 255 or den > 1024:
        raise ConversionError("MusicXML の拍子を読み込めません。")
    return Meter(num, den)


def microseconds(bpm):
    if not math.isfinite(bpm) or bpm <= 0:
        raise ConversionError("テンポは正の数で指定してください。")
    value = round(60000000 / bpm)
    if not 1 <= value <= 0xFFFFFF:
        raise ConversionError("MIDI で表現できるテンポの範囲を超えています。")
    return value


def direction_tempo(node):
    sound = node.find("sound")
    if sound is not None and "tempo" in sound.attrib:
        return microseconds(float(sound.get("tempo")))
    mark = node.find("direction-type/metronome")
    if mark is not None:
        unit = BEAT_UNITS.get(mark.findtext("beat-unit"))
        value = mark.findtext("per-minute")
        if unit is not None and value:
            dots = len(mark.findall("beat-unit-dot"))
            if dots <= 8:
                try:
                    bpm = float(value)
                except ValueError:
                    return None
                return microseconds(bpm * unit * (2 - 2**(-dots)))
    return None


def chord_symbol(node):
    def name(which):
        step = node.findtext(f"{which}/{which}-step")
        if not step:
            return ""
        alter = Fraction(node.findtext(f"{which}/{which}-alter", "0"))
        accidentals = {0: "", 1: "♯", -1: "♭", 2: "𝄪", -2: "𝄫"}
        return step + accidentals.get(alter, f"({alter})")

    kind = node.find("kind")
    quality = (kind.text or "").strip() if kind is not None else "major"
    root = name("root")
    if quality == "none":
        return "N.C."
    if not root:
        return ""
    bass = name("bass")
    suffix = CHORD_SUFFIX.get(quality, quality)
    if quality == "other" and kind.get("text"):
        suffix = kind.get("text")
    return root + suffix + ("/" + bass if bass else "")


@dataclass
class XmlNote:
    note: Note
    voice: str
    staff: int
    ties: set


@dataclass
class Measure:
    number: str
    implicit: bool
    meter: Meter
    length: Fraction = Fraction(0)
    notes: list = field(default_factory=list)
    tempos: dict = field(default_factory=dict)
    chords: dict = field(default_factory=dict)
    barlines: list = field(default_factory=list)


def read_part(part, warnings):
    divisions = Fraction(1)
    meter = Meter()
    transpositions = {0: 0}
    measures = []
    multi_staff = False
    for node in part.findall("measure"):
        if len(measures) >= MAX_BARS:
            raise ConversionError("小節が多すぎます。譜面を分割してください。")
        measure = Measure(node.get("number", ""), node.get("implicit") == "yes", meter)
        measures.append(measure)
        cursor = onset = Fraction(0)
        for event in node:
            if event.tag == "attributes":
                divisions = Fraction(event.findtext("divisions", str(divisions)))
                if divisions <= 0:
                    raise ConversionError("MusicXML の divisions は正の数で指定してください。")
                time = event.find("time")
                if time is not None:
                    meter = measure.meter = meter_from_xml(time, meter)
                multi_staff |= int(event.findtext("staves", "1")) > 1
                for change in event.findall("transpose"):
                    staff = int(change.get("number", "0"))
                    transpositions[staff] = (Fraction(change.findtext("chromatic", "0")) +
                                             12 * int(change.findtext("octave-change", "0")))
                continue
            if event.tag in ("backup", "forward"):
                length = Fraction(event.findtext("duration", "0")) / divisions
                cursor = max(Fraction(0), cursor + (length if event.tag == "forward" else -length))
                measure.length = max(measure.length, cursor)
                continue
            if event.tag == "barline":
                measure.barlines.append(event)
                continue
            if event.tag in ("direction", "sound", "harmony"):
                position = max(Fraction(0), cursor + Fraction(event.findtext("offset", "0")) / divisions)
                if event.tag == "harmony":
                    symbol = chord_symbol(event)
                    if symbol:
                        measure.chords[position] = symbol
                    continue
                sound = event if event.tag == "sound" else event.find("sound")
                words = " ".join(text.text or "" for text in event.findall("direction-type/words"))
                if JUMP_WORDS.search(words) or (sound is not None and (
                    set(sound.attrib) & {"dacapo", "dalsegno", "tocoda", "fine"}
                )):
                    warnings.add("D.C.・D.S. などの移動記号は省略しました。")
                if event.tag == "direction":
                    bpm = direction_tempo(event)
                else:
                    bpm = microseconds(float(event.get("tempo"))) if "tempo" in event.attrib else None
                if bpm is not None:
                    measure.tempos[position] = bpm
                continue
            if event.tag != "note" or event.find("grace") is not None:
                continue
            if event.get("print-object") == "no" and event.find("cue") is not None:
                continue
            length = Fraction(event.findtext("duration", "0")) / divisions
            if length <= 0:
                continue
            if event.find("chord") is None:
                onset = cursor
                cursor += length
            measure.length = max(measure.length, cursor, onset + length)
            pitch = event.find("pitch")
            if pitch is None:
                if event.find("unpitched") is not None:
                    warnings.add("音高のない打楽器は省略しました。")
                continue
            staff = int(event.findtext("staff", "1"))
            multi_staff |= staff > 1
            key = round(12 * (int(pitch.findtext("octave")) + 1)
                        + PITCH_CLASSES[pitch.findtext("step")]
                        + Fraction(pitch.findtext("alter", "0"))
                        + transpositions.get(staff, transpositions[0]))
            if not 21 <= key <= 108:
                warnings.add("88 鍵の範囲外の音符は省略しました。")
                continue
            velocity = max(1, min(127, round(float(event.get("dynamics", "94.4")) * .9)))
            ties = {item.get("type") for item in event.findall("tie") + event.findall("notations/tied")}
            measure.notes.append(XmlNote(Note(key, onset, length, velocity),
                                        event.findtext("voice", "1"), staff, ties))
    return measures, multi_staff


def ending_numbers(value):
    numbers = set()
    for group in value.split(","):
        if match := re.fullmatch(r"\s*(\d{1,2})(?:\s*-\s*(\d{1,2}))?\s*", group):
            first, last = match.groups()
            numbers.update(range(int(first), int(last or first) + 1))
    return numbers


def repeat_order(measure_rows):
    starts, ends, endings = set(), {}, {}
    active = set()
    for i, row in enumerate(measure_rows):
        barlines = [line for measure in row for line in measure.barlines]
        for line in barlines:
            repeat, ending = line.find("repeat"), line.find("ending")
            if repeat is not None:
                if repeat.get("direction") == "forward":
                    starts.add(i + (line.get("location") == "right"))
                if repeat.get("direction") == "backward":
                    ends[i] = max(1, int(repeat.get("times", "2")))
            if ending is not None and ending.get("type") == "start":
                active = ending_numbers(ending.get("number", ""))
        endings[i] = active
        if any(line.find("ending") is not None and
               line.find("ending").get("type") in ("stop", "discontinue") for line in barlines):
            active = set()

    i = repeat_start = 0
    pass_number = 1
    exhausted = False
    order = []
    for _ in range(MAX_BARS * 2):
        if i >= len(measure_rows):
            return order
        if exhausted and (i in starts or not endings[i]):
            repeat_start, pass_number, exhausted = i, 1, False
        if i in starts:
            repeat_start = i
        if not endings[i] or pass_number in endings[i]:
            order.append(i)
        if i in ends and pass_number < ends[i]:
            i = repeat_start
            pass_number += 1
        else:
            exhausted |= i in ends
            i += 1
        if len(order) > MAX_BARS:
            break
    raise ConversionError("繰り返しを展開すると小節が多すぎます。")


def parse_xml(root):
    if root.tag == "score-timewise":
        raise ConversionError("score-timewise 形式です。score-partwise で書き出してください。")
    if root.tag != "score-partwise":
        raise ConversionError("MusicXML の譜面ではありません。")
    score = Score(title=root.findtext("work/work-title") or root.findtext("movement-title", ""),
                  composer=root.findtext("identification/creator[@type='composer']", ""))
    part_nodes = root.findall("part")
    if len(part_nodes) > 64:
        raise ConversionError("パートが多すぎます。")
    parts = [read_part(part, score.warnings) for part in part_nodes]
    rows = [[part[i] for part, _ in parts if i < len(part)]
            for i in range(max((len(part) for part, _ in parts), default=0))]
    single_parts = [i for i, (part, multi) in enumerate(parts) if not multi and
                    any(measure.notes for measure in part)]
    part_hands = {}
    if len(single_parts) == 2 and not any(multi for _, multi in parts):
        def mean(part_index):
            notes = [item.note.pitch for measure in parts[part_index][0] for item in measure.notes]
            return sum(notes) / len(notes)

        right, left = sorted(single_parts, key=mean, reverse=True)
        part_hands = {right: "R", left: "L"}

    incoming_tempos = []
    row_tempos = []
    tempo = DEFAULT_TEMPO
    for row in rows:
        changes = {}
        for measure in reversed(row):
            changes.update(measure.tempos)
        incoming_tempos.append(tempo)
        row_tempos.append(changes)
        if changes:
            tempo = changes[max(changes)]

    order = repeat_order(rows)
    expanded = order != list(range(len(rows)))
    positions = Fraction(0)
    previous = -1
    ties = {}
    fallback_number = 1
    for i in order:
        first = rows[i][0]
        if i < previous:
            ties.clear()
            score.tempos[positions] = incoming_tempos[i]
        previous = i
        actual = max(measure.length for measure in rows[i])
        nominal = first.meter.length
        length = actual if actual and (first.implicit or i == 0) else max(actual, nominal)
        if not length:
            length = nominal
        number = fallback_number
        if not expanded and first.number.isdecimal() and len(first.number) <= 8:
            number = int(first.number)
        elif not score.bars and length < nominal:
            number = 0
        fallback_number = number + 1
        score.bars.append(Bar(number, positions, positions + length, first.meter))
        score.tempos.update({positions + pos: bpm for pos, bpm in row_tempos[i].items()})
        for measure in reversed(rows[i]):
            score.chords.update({positions + pos: symbol for pos, symbol in measure.chords.items()})
        for part_index, (part, multi_staff) in enumerate(parts):
            if i >= len(part):
                continue
            for item in part[i].notes:
                original = item.note
                start = positions + original.start
                hand = ("R" if item.staff == 1 else "L") if multi_staff else part_hands.get(part_index)
                hand = hand or split_hand(original.pitch)
                key = part_index, item.staff, item.voice, original.pitch
                tail = ties.pop(key, None) if "stop" in item.ties else None
                if tail is not None and tail.start + tail.length == start:
                    tail.length += original.length
                else:
                    tail = Note(original.pitch, start, original.length, original.velocity, hand)
                    score.notes.append(tail)
                    if len(score.notes) > MAX_NOTES:
                        raise ConversionError("音符が多すぎます。譜面を分割してください。")
                if "start" in item.ties:
                    ties[key] = tail
        positions += length
    score.end = positions
    return score


def split_hand(pitch):
    return "R" if pitch >= 60 else "L"


class MidiReader:
    def __init__(self, data):
        self.data = memoryview(data)
        self.pos = 0

    def __bool__(self):
        return self.pos < len(self.data)

    def read(self, size):
        end = self.pos + size
        if end > len(self.data):
            raise ConversionError("MIDI ファイルが途中で切れています。")
        chunk = self.data[self.pos:end]
        self.pos = end
        return chunk

    def byte(self):
        return self.read(1)[0]

    def number(self, size):
        return int.from_bytes(self.read(size), "big")

    def vlq(self):
        value = 0
        for _ in range(4):
            byte = self.byte()
            value = value * 128 + (byte & 127)
            if byte < 128:
                return value
        raise ConversionError("MIDI の可変長数値が不正です。")


@dataclass
class MidiTrack:
    name: str = ""
    notes: list = field(default_factory=list)
    tempos: dict = field(default_factory=dict)
    meters: dict = field(default_factory=dict)
    marks: list = field(default_factory=list)
    end: int = 0
    unclosed: int = 0
    out_of_range: bool = False


def read_midi_track(reader, ppq):
    track = MidiTrack()
    held = defaultdict(deque)
    tick, running = 0, None
    while reader:
        tick += reader.vlq()
        status = reader.byte()
        first_data = None
        if status < 128:
            first_data, status = status, running
            if status is None:
                raise ConversionError("MIDI のランニングステータスが不正です。")
        elif status < 240:
            running = status
        else:
            running = None
        if status == 255:
            kind = reader.byte()
            data = reader.read(reader.vlq())
            if kind == 0x2F:
                break
            if kind == 3:
                track.name = bytes(data).decode("utf-8", "replace").strip()
            elif kind == 0x51 and len(data) == 3 and (tempo := int.from_bytes(data, "big")):
                track.tempos[tick] = tempo
            elif kind == 0x58 and len(data) == 4 and data[0] and data[1] <= 10:
                track.meters[tick] = Meter(data[0], 2 ** data[1])
            elif kind == 0x7F and len(data) <= 64 and bytes(data).startswith(MIDI_TAG):
                mark = re.fullmatch(rb"(\d{1,12}),(\d{1,3}),(\d{1,4}),(\d{1,3})", bytes(data)[len(MIDI_TAG):])
                if mark:
                    number, num, den, beats = map(int, mark.groups())
                    if 1 <= beats <= num <= 255 and 1 <= den <= 1024:
                        track.marks.append((tick, number, Meter(num, den), beats))
        elif status in (0xF0, 0xF7):
            reader.read(reader.vlq())
        elif status < 240:
            kind, channel = status >> 4, status & 15
            pitch = reader.byte() if first_data is None else first_data
            value = reader.byte() if kind not in (12, 13) else 0
            if pitch > 127 or value > 127:
                raise ConversionError("MIDI のデータバイトが不正です。")
            if kind not in (8, 9) or channel == 9:
                continue
            if not 21 <= pitch <= 108:
                track.out_of_range = True
                continue
            if kind == 9 and value:
                held[channel, pitch].append((tick, value))
            elif held[channel, pitch]:
                start, velocity = held[channel, pitch].popleft()
                if tick > start:
                    track.notes.append(Note(pitch, Fraction(start, ppq), Fraction(tick - start, ppq), velocity))
        else:
            raise ConversionError("未対応の MIDI イベントです。")
    else:
        raise ConversionError("MIDI トラックの終端がありません。")
    for (_, pitch), pending in held.items():
        for start, velocity in pending:
            end = max(tick, start + 1)
            track.notes.append(Note(pitch, Fraction(start, ppq), Fraction(end - start, ppq), velocity))
            track.unclosed += 1
    track.end = tick
    return track


def midi_bars(end_tick, ppq, meters, marks):
    if len(marks) > MAX_BARS:
        raise ConversionError("小節が多すぎます。譜面を分割してください。")
    if marks and marks[0][0] == 0:
        valid = all(a[0] < b[0] for a, b in zip(marks, marks[1:]))
        if valid and marks[-1][0] < end_tick:
            ends = [mark[0] for mark in marks[1:]] + [end_tick]
            return [Bar(number, Fraction(start, ppq), Fraction(end, ppq), meter, beats)
                    for (start, number, meter, beats), end in zip(marks, ends)]
    bars = []
    changes = sorted(meters.items())
    for index, (tick, meter) in enumerate(changes):
        position = Fraction(tick, ppq)
        stop_tick = min(end_tick, changes[index + 1][0]) if index + 1 < len(changes) else end_tick
        stop = Fraction(stop_tick, ppq)
        while position < stop:
            end = min(position + meter.length, stop)
            bars.append(Bar(len(bars) + 1, position, end, meter))
            position = end
            if len(bars) > MAX_BARS:
                raise ConversionError("小節が多すぎます。譜面を分割してください。")
    return bars


def parse_midi(raw):
    file = MidiReader(raw)
    if file.read(4) != b"MThd":
        raise ConversionError("MIDI のヘッダーが見つかりません。")
    header = MidiReader(file.read(file.number(4)))
    format_type, count, ppq = (header.number(2) for _ in range(3))
    if format_type not in (0, 1) or not count or (format_type == 0 and count != 1):
        raise ConversionError("MIDI はフォーマット 0 または 1 を指定してください。")
    if ppq & 0x8000:
        raise ConversionError("SMPTE 時間の MIDI には対応していません。")
    if not ppq:
        raise ConversionError("MIDI の分解能が不正です。")
    tracks = []
    while len(tracks) < count:
        kind = file.read(4)
        reader = MidiReader(file.read(file.number(4)))
        if kind == b"MTrk":
            tracks.append(read_midi_track(reader, ppq))
    score = Score()
    meters = {0: Meter()}
    for track in tracks:
        score.tempos.update({Fraction(tick, ppq): us for tick, us in track.tempos.items()})
        meters.update(track.meters)
    marks = tracks[0].marks
    named_pair = bool(marks) and [track.name for track in tracks] == ["Right Hand", "Left Hand"]
    played = [track for track in tracks if track.notes]
    if named_pair:
        assignments = zip(tracks, ("R", "L"))
    elif len(played) == 2:
        high, low = sorted(played, key=lambda t: sum(n.pitch for n in t.notes) / len(t.notes), reverse=True)
        assignments = ((high, "R"), (low, "L"))
    else:
        assignments = ((track, "") for track in played)
    for track, hand in assignments:
        for note in track.notes:
            note.hand = hand or split_hand(note.pitch)
        score.notes.extend(track.notes)
    if any(track.out_of_range for track in tracks):
        score.warnings.add("88 鍵の範囲外の音符は省略しました。")
    if count_unclosed := sum(track.unclosed for track in tracks):
        score.warnings.add(f"終端のない音符 {count_unclosed} 個をトラック終端で閉じました。")
    if not named_pair and tracks[0].name and (len(tracks) == 1 or not tracks[0].notes):
        score.title = tracks[0].name
    score.end = max(Fraction(max(track.end for track in tracks), ppq),
                    max((note.start + note.length for note in score.notes), default=0))
    score.bars = midi_bars(round(score.end * ppq), ppq, meters, marks)
    return score


def vlq(value):
    if not 0 <= value < 1 << 28:
        raise ConversionError("MIDI のイベント間隔が長すぎます。")
    data = bytearray([value & 127])
    value >>= 7
    while value:
        data.append(128 | (value & 127))
        value >>= 7
    return bytes(reversed(data))


def meta(kind, data):
    return bytes((255, kind)) + vlq(len(data)) + data


def pack_track(events, end):
    data = bytearray()
    previous = 0
    for tick, _, message in sorted(events):
        data.extend(vlq(tick - previous))
        data.extend(message)
        previous = tick
    data.extend(vlq(max(end, previous) - previous))
    data.extend(meta(0x2F, b""))
    return b"MTrk" + struct.pack(">I", len(data)) + data


def write_midi(chart):
    seconds = [event["time"] for event in chart["tempos"]]
    tempos = [microseconds(event["bpm"]) for event in chart["tempos"]]
    positions = [0]
    rendered_seconds = [0.0]
    for i in range(1, len(seconds)):
        seconds_per_tick = tempos[i - 1] / (MIDI_PPQ * 1e6)
        span = max(1, round((seconds[i] - rendered_seconds[-1]) / seconds_per_tick))
        positions.append(positions[-1] + span)
        rendered_seconds.append(rendered_seconds[-1] + span * seconds_per_tick)

    def tick(time):
        i = bisect_right(seconds, time) - 1
        delta = round((time - rendered_seconds[i]) * MIDI_PPQ * 1e6 / tempos[i])
        position = positions[i] + max(0, delta)
        return min(position, positions[i + 1]) if i + 1 < len(positions) else position

    tracks = {
        "R": [(0, 0, meta(3, b"Right Hand"))],
        "L": [(0, 0, meta(3, b"Left Hand"))],
    }
    conductor = tracks["R"]
    for pos, us in zip(positions, tempos):
        conductor.append((pos, 1, meta(0x51, us.to_bytes(3, "big"))))
    previous_meter = None
    for bar in chart["bars"]:
        pos = tick(bar["start"])
        num, den = bar["num"], bar["den"]
        if (num, den) != previous_meter and den & (den - 1) == 0:
            conductor.append((pos, 2, meta(0x58, bytes((num, den.bit_length() - 1, 24, 8)))))
        previous_meter = (num, den)
        # Time signatures alone cannot describe a pickup or a partial bar.
        marker = f"{bar['number']},{num},{den},{len(bar['beats'])}".encode()
        conductor.append((pos, 3, meta(0x7F, MIDI_TAG + marker)))
    channels = [channel for channel in range(16) if channel != 9]
    hand_channels = {"R": channels, "L": channels[1:] + channels[:1]}
    active = defaultdict(dict)
    for note in chart["notes"]:
        start = tick(note["start"])
        end = max(start + 1, tick(note["start"] + note["duration"]))
        pitch, hand = note["pitch"], note["hand"]
        used_until = active[pitch]
        channel = next((ch for ch in hand_channels[hand] if used_until.get(ch, -1) <= start), None)
        if channel is None:
            raise ConversionError("同じ高さで重なる音符が多すぎて MIDI に書き出せません。")
        used_until[channel] = end
        tracks[hand].append((start, 5, bytes((0x90 | channel, pitch, note["velocity"]))))
        tracks[hand].append((end, 4, bytes((0x80 | channel, pitch, 0))))
    end = tick(chart["duration"])
    return b"MThd" + struct.pack(">IHHH", 6, 1, 2, MIDI_PPQ) + b"".join(
        pack_track(events, end) for events in tracks.values()
    )


def convert(name, raw):
    if not raw:
        raise ConversionError("ファイルが空です。")
    if len(raw) > MAX_UPLOAD:
        raise ConversionError("ファイルは 12 MiB 以下にしてください。")
    path = Path(name)
    suffix = path.suffix.lower()
    try:
        if suffix in (".mid", ".midi"):
            score = parse_midi(raw)
        elif suffix == ".mxl":
            score = parse_xml(mxl_root(raw))
        elif suffix in (".xml", ".musicxml"):
            score = parse_xml(xml_root(raw))
        else:
            raise ConversionError("MusicXML（.musicxml / .xml / .mxl）か MIDI（.mid / .midi）を選んでください。")
        chart = score_chart(score, "import-" + sha256(raw).hexdigest(), path.stem or "読み込んだ譜面")
        return chart, write_midi(chart)
    except ConversionError:
        raise
    except (ET.ParseError, zipfile.BadZipFile, ValueError, TypeError, KeyError,
            RuntimeError, ArithmeticError, OSError, zlib.error) as error:
        raise ConversionError("譜面の形式が不正か、ファイルが壊れています。") from error
