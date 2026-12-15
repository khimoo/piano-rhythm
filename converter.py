"""Chart v1 is the shared wire format.

Notes are sorted by (start, pitch), with pitch, name (spelled as in the score,
such as E♭4), start, duration, velocity (1–127), and hand (R or L).
Bars have number, start, end, beats, num, den, measure, and pass.
Chords have time and symbol. Tempos have time and bpm. All times are in seconds.
Metadata includes version, id, title, composer, duration, and warnings.
"""

from bisect import bisect_right
from collections import Counter
from dataclasses import dataclass, field
from fractions import Fraction
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import math
import re
import xml.etree.ElementTree as ET
import zipfile
import zlib


MAX_UPLOAD = 12 * 1024 * 1024
MAX_XML = 32 * 1024 * 1024
MAX_BARS = 20000
MAX_NOTES = 200000
DEFAULT_TEMPO = 500000
DEFAULT_VELOCITY = 85
UNSUPPORTED = "MuseScore 形式（.mscz / .mxl / .musicxml）のみ対応しています。"
PITCH_CLASSES = dict(zip("CDEFGAB", (0, 2, 4, 5, 7, 9, 11)))
SHARP_NAMES = ("C", "C♯", "D", "D♯", "E", "F", "F♯", "G", "G♯", "A", "A♯", "B")
ACCIDENTALS = {0: "", 1: "♯", -1: "♭", 2: "𝄪", -2: "𝄫"}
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
    name: str = ""


@dataclass(frozen=True)
class Bar:
    number: int
    start: Fraction
    end: Fraction
    meter: Meter
    beat_count: int | None = None
    measure: int | None = None
    pass_number: int = 1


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
    measure_hashes: tuple = ()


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
        notes.append(dict(pitch=note.pitch, name=note.name or sharp_name(note.pitch), start=start,
                          duration=end - start, velocity=note.velocity, hand=note.hand))
    notes.sort(key=lambda note: (note["start"], note["pitch"]))
    bars = []
    for index, bar in enumerate(score.bars):
        if bar.beat_count is None:
            count = min(bar.meter.num, math.ceil((bar.end - bar.start) / bar.meter.beat))
        else:
            count = bar.beat_count
        beat_positions = (bar.start + i * bar.meter.beat for i in range(count))
        bars.append(dict(number=bar.number, start=clock.to_seconds(bar.start),
                         end=clock.to_seconds(bar.end), num=bar.meter.num, den=bar.meter.den,
                         beats=[clock.to_seconds(pos) for pos in beat_positions],
                         measure=index if bar.measure is None else bar.measure,
                         **{"pass": bar.pass_number}))
    return dict(
        version=1, id=chart_id, title=(score.title or fallback_title)[:250],
        composer=score.composer[:250], duration=clock.to_seconds(score.end),
        notes=notes, bars=bars, warnings=sorted(score.warnings),
        chords=[dict(time=clock.to_seconds(pos), symbol=symbol)
                for pos, symbol in sorted(score.chords.items()) if 0 <= pos <= score.end],
        tempos=[dict(time=t, bpm=60000000 / value)
                for pos, t, value in zip(clock.positions, clock.seconds, clock.values)
                if pos <= score.end],
    )


def sharp_name(pitch):
    return SHARP_NAMES[pitch % 12] + str(pitch // 12 - 1)


def spelled_name(step, alter, pitch):
    natural = pitch - alter
    if alter not in ACCIDENTALS or natural % 12 != PITCH_CLASSES[step]:
        return ""
    return step + ACCIDENTALS[alter] + str(natural // 12 - 1)


def xml_root(raw):
    if len(raw) > MAX_XML:
        raise ConversionError("展開後の MusicXML が大きすぎます。")
    if b"<!ENTITY" in raw.replace(b"\0", b""):
        raise ConversionError("実体宣言を含む XML は読み込めません。")
    root = ET.fromstring(raw)
    for node in root.iter():
        node.tag = node.tag.rsplit("}", 1)[-1]
    return root


def archive_root(raw, label, suffixes, tags, required_child=None):
    with zipfile.ZipFile(BytesIO(raw)) as archive:
        entries = archive.infolist()
        if sum(item.file_size for item in entries) > MAX_XML:
            raise ConversionError(f"展開後の {label} が大きすぎます。")
        files = {item.filename: item for item in entries if not item.is_dir()}

        def read_root(name):
            entry = files[name]
            if entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
                raise ConversionError(f"{label} の圧縮形式に対応していません。")
            with archive.open(entry) as stream:
                return xml_root(stream.read(entry.file_size + 1))

        candidates = []
        if "META-INF/container.xml" in files:
            try:
                container = read_root("META-INF/container.xml")
                container_paths = [
                    path for entry in container.findall(".//rootfile")
                    if (path := entry.get("full-path")) in files
                ]
                # MuseScore 4 lists score_style.mss (also <museScore>) before the .mscx score in container.xml.
                candidates.extend(
                    path for path in container_paths
                    if path.lower().endswith(suffixes) and not path.startswith("Excerpts/")
                )
                candidates.extend(container_paths)
            except ET.ParseError:
                pass
        # MuseScore keeps each part's excerpt as its own score; the full score must win.
        candidates.extend(sorted((name for name in files if not name.startswith("META-INF/") and
                                  name.lower().endswith(suffixes)),
                                 key=lambda name: name.startswith("Excerpts/")))
        for name in dict.fromkeys(candidates):
            try:
                root = read_root(name)
            except ET.ParseError:
                continue
            if root.tag in tags and (required_child is None or root.find(required_child) is not None):
                return root
    raise ConversionError(f"{label} に譜面ファイルが見つかりません。")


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
        raise ConversionError("扱えるテンポの範囲を超えています。")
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
        return step + ACCIDENTALS.get(alter, f"({alter})")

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
    chords: list = field(default_factory=list)
    barlines: list = field(default_factory=list)
    written_notes: list = field(default_factory=list)


def measure_hash(row):
    parts = [
        (part.meter.num, part.meter.den, sorted(part.written_notes),
         sorted((str(position), symbol) for position, symbol in part.chords))
        for part in row
    ]
    return sha256(json.dumps(parts, separators=(",", ":")).encode()).hexdigest()[:16]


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
                        measure.chords.append((position, symbol))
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
            if event.tag != "note":
                continue
            grace = event.find("grace") is not None
            hidden_cue = event.get("print-object") == "no" and event.find("cue") is not None
            length = Fraction(event.findtext("duration", "0")) / divisions
            if length <= 0 and not grace:
                continue
            if not grace and not hidden_cue and event.find("chord") is None:
                onset = cursor
                cursor += length
            if not grace and not hidden_cue:
                measure.length = max(measure.length, cursor, onset + length)
            pitch = event.find("pitch")
            if pitch is None:
                if not grace and not hidden_cue and event.find("unpitched") is not None:
                    warnings.add("音高のない打楽器は省略しました。")
                continue
            staff = int(event.findtext("staff", "1"))
            step = pitch.findtext("step")
            alter = Fraction(pitch.findtext("alter", "0"))
            written_pitch = 12 * (int(pitch.findtext("octave")) + 1) + PITCH_CLASSES[step] + alter
            written_start = cursor if grace or hidden_cue else onset
            measure.written_notes.append((str(written_pitch), str(written_start), str(length), staff))
            if grace or hidden_cue:
                continue
            multi_staff |= staff > 1
            transposition = transpositions.get(staff, transpositions[0])
            key = round(written_pitch + transposition)
            if not 21 <= key <= 108:
                warnings.add("88 鍵の範囲外の音符は省略しました。")
                continue
            velocity = max(1, min(127, round(float(event.get("dynamics", "94.4")) * .9)))
            name = spelled_name(step, int(alter), key) if not transposition and alter.denominator == 1 else ""
            ties = {item.get("type") for item in event.findall("tie") + event.findall("notations/tied")}
            measure.notes.append(XmlNote(Note(key, onset, length, velocity, name=name),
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
    score.measure_hashes = tuple(map(measure_hash, rows))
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
    passes = Counter()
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
        passes[i] += 1
        score.bars.append(Bar(number, positions, positions + length, first.meter,
                              measure=i, pass_number=passes[i]))
        score.tempos.update({positions + pos: bpm for pos, bpm in row_tempos[i].items()})
        for measure in reversed(rows[i]):
            score.chords.update({positions + pos: symbol for pos, symbol in measure.chords})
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
                    tail = Note(original.pitch, start, original.length, original.velocity, hand, original.name)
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


GRACE_BEFORE = {"acciaccatura", "appoggiatura", "grace4", "grace16", "grace32"}
GRACE_AFTER = {"grace8after", "grace16after", "grace32after"}
ACCIACCATURA = Fraction(1, 8)
STAFF_HANDS = ("R", "L")


def tpc_spelling(tpc):
    if not -1 <= tpc <= 33:
        return None
    return "FCGDAEB"[(tpc + 1) % 7], (tpc + 1) // 7 - 2


def tpc_name(pitch, tpc):
    spelling = tpc_spelling(tpc)
    return spelled_name(*spelling, pitch) if spelling else ""


def mscx_harmony(node):
    def name(tag):
        text = node.findtext(f".//{tag}")
        spelling = tpc_spelling(int(text)) if text else None
        return spelling[0] + ACCIDENTALS[spelling[1]] if spelling else ""

    root, suffix, bass = name("root"), node.findtext(".//name") or "", name("base")
    if not root:
        return suffix.strip()
    return root + suffix + ("/" + bass if bass else "")


def mscx_length(event, fallback_measure=Fraction(4)):
    kind = event.findtext("durationType")
    if kind == "measure":
        duration = event.findtext("duration")
        return Fraction(duration) * 4 if duration else fallback_measure
    dots = int(event.findtext("dots", "0"))
    if not 0 <= dots <= 8:
        raise ConversionError("付点の数が多すぎます。")
    return BEAT_UNITS[kind] * (2 - Fraction(1, 2**dots))


@dataclass
class MscxNote:
    note: Note
    tie_start: bool
    tie_stop: bool


@dataclass
class MscxMeasure:
    length: Fraction | None
    meter: Meter | None = None
    notes: list = field(default_factory=list)
    tempos: dict = field(default_factory=dict)
    chords: dict = field(default_factory=dict)


def chord_notes(chord, start, length, warnings):
    notes = []
    for node in chord.findall("Note"):
        pitch = int(node.findtext("pitch"))
        if not 21 <= pitch <= 108:
            warnings.add("88 鍵の範囲外の音符は省略しました。")
            continue
        tpc = node.findtext("tpc")
        name = tpc_name(pitch, int(tpc)) if tpc else ""
        tie_start = node.find("Spanner[@type='Tie']/next") is not None or node.find("Tie") is not None
        tie_stop = node.find("Spanner[@type='Tie']/prev") is not None or node.find("endSpanner") is not None
        notes.append(MscxNote(Note(pitch, start, length, DEFAULT_VELOCITY, name=name), tie_start, tie_stop))
    return notes


def read_mscx_measure(node, warnings, current_meter=Meter()):
    length = node.get("len")
    measure = MscxMeasure(Fraction(length) * 4 if length else None)
    if node.find("startRepeat") is not None or node.find("endRepeat") is not None:
        warnings.add("反復記号は展開せず、書かれた順に並べました。")
    active_meter = current_meter
    for voice in node.findall("voice"):
        cursor = Fraction(0)
        tuplets, nested, graces = {}, [], []
        for event in voice:
            tag = event.tag
            if tag == "TimeSig":
                sig_n, sig_d = event.findtext("sigN"), event.findtext("sigD")
                if not sig_n or not sig_d:
                    continue
                num, den = int(sig_n), int(sig_d)
                if not 1 <= num <= 255 or not 1 <= den <= 1024:
                    raise ConversionError("拍子を読み込めません。")
                measure.meter = active_meter = Meter(num, den)
            elif tag == "Tempo":
                tempo_text = event.findtext("tempo")
                if tempo_text:
                    measure.tempos[cursor] = microseconds(float(tempo_text) * 60)
            elif tag == "Harmony":
                if symbol := mscx_harmony(event):
                    measure.chords[cursor] = symbol
            elif tag == "Jump":
                warnings.add("D.C.・D.S. などの移動記号は省略しました。")
            elif tag == "location":
                cursor += Fraction(event.findtext("fractions", "0")) * 4
            elif tag == "Tuplet":
                # MuseScore 3 names tuplets by id; MuseScore 4 brackets them with <endTuplet/>.
                parent = event.findtext("Tuplet")
                ratio = (Fraction(int(event.findtext("normalNotes")), int(event.findtext("actualNotes")))
                         * (tuplets[parent] if parent else nested[-1] if nested else 1))
                if event.get("id"):
                    tuplets[event.get("id")] = ratio
                else:
                    nested.append(ratio)
            elif tag == "endTuplet":
                if nested:
                    nested.pop()
            elif tag in ("Chord", "Rest"):
                tuplet = event.findtext("Tuplet")
                fallback = measure.length or active_meter.length
                length = mscx_length(event, fallback) * (tuplets[tuplet] if tuplet else nested[-1] if nested else 1)
                kinds = {child.tag for child in event}
                if tag == "Chord" and kinds & GRACE_AFTER:
                    warnings.add("後打ちの装飾音符は省略しました。")
                    continue
                if tag == "Chord" and kinds & GRACE_BEFORE:
                    graces.append((event, length, "acciaccatura" in kinds))
                    continue
                onset = cursor
                if tag == "Chord":
                    # Grace notes take their time from the start of the main note, as MuseScore plays them.
                    for grace, written, short in graces:
                        steal = min(ACCIACCATURA if short else written, (cursor + length - onset) / 2)
                        measure.notes.extend(chord_notes(grace, onset, steal, warnings))
                        onset += steal
                    measure.notes.extend(chord_notes(event, onset, cursor + length - onset, warnings))
                graces.clear()
                cursor += length
    return measure


def parse_mscx(root):
    if root.tag != "museScore":
        raise ConversionError("MuseScore の譜面ではありません。")
    if not re.match(r"[3-9]\.", root.get("version", "")):
        raise ConversionError("MuseScore 3 以降で保存した .mscz を選んでください。")
    node = root.find("Score")
    if node is None:
        raise ConversionError("MuseScore の譜面ではありません。")
    meta = {tag.get("name"): (tag.text or "").strip() for tag in node.findall("metaTag")}
    score = Score(title=meta.get("workTitle", ""), composer=meta.get("composer", ""))
    staves = [staff for staff in node.findall("Staff") if staff.find("Measure") is not None]
    if len(staves) > len(STAFF_HANDS):
        score.warnings.add("3段目以降の譜表は省略しました。")
    staves = [staff.findall("Measure") for staff in staves[:len(STAFF_HANDS)]]
    if max(map(len, staves), default=0) > MAX_BARS:
        raise ConversionError("小節が多すぎます。譜面を分割してください。")
    rows = []
    for measures in staves:
        staff_meter = Meter()
        staff_rows = []
        for measure in measures:
            parsed = read_mscx_measure(measure, score.warnings, staff_meter)
            if parsed.meter:
                staff_meter = parsed.meter
            staff_rows.append(parsed)
        rows.append(staff_rows)
    meter = Meter()
    position = Fraction(0)
    next_number = 1
    ties = {}
    for index, first in enumerate(rows[0] if rows else []):
        row = [measures[index] for measures in rows if index < len(measures)]
        meter = next((measure.meter for measure in row if measure.meter), meter)
        length = first.length or meter.length
        number = 0 if index == 0 and length < meter.length else next_number
        next_number = number + 1
        score.bars.append(Bar(number, position, position + length, meter))
        for hand, measure in zip(STAFF_HANDS, row):
            score.tempos.update({position + at: tempo for at, tempo in measure.tempos.items()})
            score.chords.update({position + at: symbol for at, symbol in measure.chords.items()})
            for item in measure.notes:
                note = item.note
                note.start += position
                note.hand = hand
                key = hand, note.pitch
                tail = ties.pop(key, None) if item.tie_stop else None
                if tail is not None and tail.start + tail.length == note.start:
                    tail.length += note.length
                else:
                    tail = note
                    score.notes.append(note)
                if item.tie_start:
                    ties[key] = tail
        position += length
    score.end = position
    return score


def read_musicxml(raw, *, compressed=False):
    try:
        root = (archive_root(raw, "MXL", (".xml", ".musicxml"), ("score-partwise", "score-timewise"))
                if compressed else xml_root(raw))
        return parse_xml(root)
    except ConversionError:
        raise
    except (ET.ParseError, zipfile.BadZipFile, ValueError, TypeError, KeyError,
            RuntimeError, ArithmeticError, OSError, zlib.error) as error:
        raise ConversionError("譜面の形式が不正か、ファイルが壊れています。") from error


def convert(name, raw):
    path = Path(name)
    suffix = path.suffix.lower()
    if suffix not in (".mscz", ".mxl", ".musicxml"):
        raise ConversionError(UNSUPPORTED)
    if not raw:
        raise ConversionError("ファイルが空です。")
    if len(raw) > MAX_UPLOAD:
        raise ConversionError("ファイルは 12 MiB 以下にしてください。")
    try:
        if suffix == ".mscz":
            score = parse_mscx(archive_root(raw, "MSCZ", (".mscx",), ("museScore",), required_child="Score"))
        else:
            score = read_musicxml(raw, compressed=suffix == ".mxl")
        return score_chart(score, "import-" + sha256(raw).hexdigest(), path.stem or "読み込んだ譜面")
    except ConversionError:
        raise
    except (ET.ParseError, zipfile.BadZipFile, ValueError, TypeError, KeyError,
            RuntimeError, ArithmeticError, OSError, zlib.error) as error:
        raise ConversionError("譜面の形式が不正か、ファイルが壊れています。") from error
