from fractions import Fraction as F

from converter import Bar, Meter, Note, Score, microseconds, score_chart, write_midi


HARMONY = {
    "Dm7": (50, 57, (65, 69, 72), (74, 72, 69)),
    "G7": (43, 53, (62, 65, 71), (77, 74, 71)),
    "Cmaj7": (48, 55, (64, 67, 71), (76, 74, 72)),
    "A7": (45, 55, (61, 64, 67), (73, 76, 79)),
    "C7": (48, 58, (64, 67, 70), (76, 79, 82)),
    "F7": (41, 51, (63, 65, 69), (77, 75, 69)),
    "B♭7": (46, 56, (62, 65, 68), (74, 77, 80)),
    "Am7": (45, 52, (60, 64, 67), (72, 76, 79)),
    "Fmaj7": (41, 48, (64, 69, 72), (76, 77, 81)),
    "Em7": (40, 47, (62, 67, 71), (74, 76, 79)),
}


def practice_score(chart_id, title, bpm, meter, progression, swung=False):
    score = Score(title=title, tempos={0: microseconds(bpm)})
    for i, symbol in enumerate(progression):
        bar = meter.length * i
        score.bars.append(Bar(i + 1, bar, bar + meter.length, meter))
        score.chords[bar] = symbol
        root, lower, voicing, line = HARMONY[symbol]
        score.notes.extend([Note(root, bar, F(3, 2), 77, "L"),
                            Note(lower, bar + 2, F(3, 4), 69, "L")])
        for pitch in voicing:
            score.notes.append(Note(pitch, bar, F(3, 4), 81, "R"))
        if meter.num == 3:
            offsets = (1, F(3, 2), 2)
        else:
            offsets = (1, F(5, 3) if swung else F(3, 2), 3)
        for offset, pitch in zip(offsets, line):
            score.notes.append(Note(pitch, bar + offset, F(1, 3), 76, "R"))
    score.end = meter.length * len(progression)
    chart = score_chart(score, chart_id, title)
    return chart, write_midi(chart)


PRESETS = dict(
    (chart["id"], (chart, midi))
    for chart, midi in [
        practice_score("ii-v-i", "II–V–I｜ジャズ基礎", 88, Meter(),
                       ["Dm7", "G7", "Cmaj7", "A7", "Dm7", "G7", "Cmaj7", "Cmaj7"],
                       swung=True),
        practice_score("blues-f", "F の12小節ブルース", 104, Meter(),
                       ["F7", "B♭7", "F7", "F7", "B♭7", "B♭7", "F7", "F7",
                        "G7", "C7", "F7", "C7"], swung=True),
        practice_score("jazz-waltz", "3拍子のジャズ・ワルツ", 84, Meter(3, 4),
                       ["Am7", "Dm7", "G7", "Cmaj7", "Fmaj7", "Em7", "Dm7", "G7"]),
    ]
)
