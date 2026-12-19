export const TRANSPOSE_LIMIT = 12;
const LOWEST = 21;
const HIGHEST = 108;
const LETTERS = 'CDEFGAB';
const NATURAL = [0, 2, 4, 5, 7, 9, 11];
const SIGNS = { '': 0, '♯': 1, '♭': -1, '𝄪': 2, '𝄫': -2 };
const ACCIDENTALS = { 0: '', 1: '♯', '-1': '♭', 2: '𝄪', '-2': '𝄫' };
const SPELLED = /^([A-G])(𝄪|𝄫|♯|♭|)(-?\d+)?$/u;
const mod = (value, base) => ((value % base) + base) % base;

const MAIN_KEY = { time: 0, fifths: 0, mode: 'major' };

// One interval, chosen from the main key, moves every key segment, note and chord,
// so a modulation keeps the relation it has in the score.
export function transposeSpec(semitones, keys = []) {
  const amount = Math.round(Number(semitones));
  const shift = Number.isFinite(amount) ? Math.max(-TRANSPOSE_LIMIT, Math.min(TRANSPOSE_LIMIT, amount)) : 0;
  const from = (keys[0] ?? MAIN_KEY).fifths;
  let to = mod(from + 7 * shift + 6, 12) - 6;
  if (to === -6 && (from > 0 || (from === 0 && shift > 0))) to = 6;
  const letters = mod(4 * (to - from), 7);
  const steps = letters + 7 * Math.round((shift * 7 / 12 - letters) / 7);
  return { semitones: shift, steps, fifths: to - from };
}

export function keyName({ fifths, mode }) {
  const tonic = mode === 'minor' ? fifths + 3 : fifths;
  return LETTERS[mod(4 * tonic, 7)] + ACCIDENTALS[Math.floor((tonic + 1) / 7)] + (mode === 'minor' ? 'm' : '');
}

export const chordSymbol = chord => (chord.root ?? '') + chord.quality + (chord.bass ? '/' + chord.bass : '');

function parse(name) {
  const match = SPELLED.exec(name ?? '');
  return match && { letter: LETTERS.indexOf(match[1]), alter: SIGNS[match[2]] };
}

const alterFor = (letter, pitchClass) => mod(pitchClass - NATURAL[letter] + 6, 12) - 6;

function plainLetter(pitchClass, preferFlats) {
  const natural = NATURAL.indexOf(pitchClass);
  return natural !== -1 ? natural : NATURAL.indexOf(pitchClass + (preferFlats ? 1 : -1));
}

function spell(letter, pitchClass, preferFlats) {
  if (Math.abs(alterFor(letter, pitchClass)) > 2) letter = plainLetter(pitchClass, preferFlats);
  return { letter, alter: alterFor(letter, pitchClass) };
}

const pitchClassName = ({ letter, alter }) => LETTERS[letter] + ACCIDENTALS[alter];

function noteName(spelled, pitch) {
  return pitchClassName(spelled) + ((pitch - spelled.alter - NATURAL[spelled.letter]) / 12 - 1);
}

// The letter moves by the interval's steps, so a written E♭ up a major second is F, not E♯.
function moved(name, pitchClass, spec, preferFlats) {
  const written = parse(name);
  const letter = written ? mod(written.letter + spec.steps, 7) : plainLetter(pitchClass, preferFlats);
  return spell(letter, pitchClass, preferFlats);
}

const movedClass = (name, spec, preferFlats) => {
  const written = parse(name);
  if (!written) return name;
  const pitchClass = mod(NATURAL[written.letter] + written.alter + spec.semitones, 12);
  return pitchClassName(moved(name, pitchClass, spec, preferFlats));
};

const fold = pitch => pitch < LOWEST ? pitch + 12 * Math.ceil((LOWEST - pitch) / 12)
  : pitch > HIGHEST ? pitch - 12 * Math.ceil((pitch - HIGHEST) / 12) : pitch;

export function transposeChart(chart, spec) {
  if (!spec.semitones) return chart;
  const keys = (chart.keys?.length ? chart.keys : [MAIN_KEY]).map(key => ({ ...key, fifths: key.fifths + spec.fifths }));
  const keyAt = time => keys.findLast(key => key.time <= time + 1e-9) ?? keys[0];
  const flats = time => keyAt(time).fifths < 0;
  let folded = 0;
  const seen = new Map();
  const notes = [];
  for (const note of chart.notes) {
    const shifted = note.pitch + spec.semitones;
    const pitch = fold(shifted);
    if (pitch !== shifted) folded++;
    const name = noteName(moved(note.name, mod(pitch, 12), spec, flats(note.start)), pitch);
    const copy = { ...note, pitch, name };
    // A folded note can land on a note that already sounds at that pitch; one key press cannot play both.
    const twin = `${pitch}@${note.start}`;
    const other = seen.get(twin);
    if (other) {
      other.duration = Math.max(other.duration, copy.duration);
      continue;
    }
    seen.set(twin, copy);
    notes.push(copy);
  }
  notes.sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  const chords = (chart.chords ?? []).map(chord => ({
    ...chord,
    root: chord.root && movedClass(chord.root, spec, flats(chord.time)),
    bass: chord.bass && movedClass(chord.bass, spec, flats(chord.time)),
  }));
  const warnings = folded ? [...chart.warnings ?? [],
    `移調で 88 鍵の範囲外になった ${folded} 音をオクターブ移しました。`] : chart.warnings;
  return { ...chart, notes, chords, keys, warnings };
}
