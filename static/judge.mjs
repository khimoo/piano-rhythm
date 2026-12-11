import { lowerBound } from './timeline.mjs';

export const WINDOW_MS = 160;
export const GRADE = ['PERFECT', 'GREAT', 'GOOD', 'MISS', 'WRONG'];
const INDEX = entry => entry.note.start;
const EPSILON = 1e-7;

export function onsetGroups(notes) {
  const groups = [];
  for (let index = 0; index < notes.length; index++) {
    const note = notes[index];
    let group = groups.at(-1);
    if (!group || note.start - group.start > .030 + EPSILON) {
      group = { start: note.start, entries: [] };
      groups.push(group);
    }
    group.entries.push({ note, index });
  }
  return groups;
}

function gradeTiming(ms) {
  if (ms <= 50 + EPSILON) return 'PERFECT';
  if (ms <= 100 + EPSILON) return 'GREAT';
  return 'GOOD';
}

export class Judge {
  constructor(chart) {
    this.notes = chart.notes.map((note, index) => ({ note, index }));
    this.byPitch = new Map();
    for (const entry of this.notes) {
      const pitch = entry.note.pitch;
      if (!this.byPitch.has(pitch)) this.byPitch.set(pitch, []);
      this.byPitch.get(pitch).push(entry);
    }
    this.events = [];
    this.judged = new Set();
    this.floor = -Infinity;
    this.cursor = 0;
    this.hand = 'both';
    this.revision = 0;
    this.stats = { counts: Object.fromEntries(GRADE.map(grade => [grade, 0])),
      combo: 0, bestCombo: 0, accuracy: null };
  }

  resetFrom(position) {
    this.events = this.events.filter(event => event.time < position - EPSILON);
    this.judged = new Set(this.events.filter(event => event.index !== null).map(event => event.index));
    this.floor = position;
    this.cursor = lowerBound(this.notes, position - EPSILON, INDEX);
    this.stats = { counts: Object.fromEntries(GRADE.map(grade => [grade, 0])),
      combo: 0, bestCombo: 0, accuracy: null };
    for (const event of this.events) this.count(event.grade);
    this.revision++;
  }

  isJudgedHand(note) {
    return this.hand === 'both' || this.hand === note.hand;
  }

  pending(entry) {
    return entry.note.start >= this.floor - EPSILON && this.isJudgedHand(entry.note) &&
      !this.judged.has(entry.index);
  }

  count(grade) {
    const { counts } = this.stats;
    counts[grade]++;
    this.stats.combo = grade === 'MISS' || grade === 'WRONG' ? 0 : this.stats.combo + 1;
    this.stats.bestCombo = Math.max(this.stats.bestCombo, this.stats.combo);
    const total = GRADE.reduce((sum, item) => sum + counts[item], 0);
    this.stats.accuracy = (counts.PERFECT + .8 * counts.GREAT + .5 * counts.GOOD) / total;
  }

  record(grade, entry, time, pitch, hand) {
    const event = {
      grade,
      index: entry?.index ?? null,
      time: entry?.note.start ?? time,
      pitch: entry?.note.pitch ?? pitch,
      hand: entry?.note.hand ?? hand,
    };
    if (entry) this.judged.add(entry.index);
    this.events.push(event);
    this.count(grade);
    this.revision++;
    return event;
  }

  expire(time, rate) {
    const timeLimit = time - WINDOW_MS * rate / 1000;
    while (this.cursor < this.notes.length && INDEX(this.notes[this.cursor]) < timeLimit - EPSILON) {
      const entry = this.notes[this.cursor++];
      if (this.pending(entry)) this.record('MISS', entry);
    }
  }

  press(pitch, time, rate, group = null, waiting = false) {
    const window = WINDOW_MS * rate / 1000;
    const entries = group?.entries ?? this.byPitch.get(pitch) ?? [];
    const start = waiting ? 0 : lowerBound(entries, time - window - EPSILON, INDEX);
    let closest = null;
    let closestDistance = Infinity;
    for (let i = start; i < entries.length; i++) {
      const entry = entries[i];
      if (!waiting && INDEX(entry) > time + window + EPSILON) break;
      const distance = Math.abs(INDEX(entry) - time);
      if (entry.note.pitch === pitch && distance < closestDistance && this.pending(entry)) {
        closest = entry;
        closestDistance = distance;
      }
    }
    if (closest) {
      return this.record(waiting ? 'PERFECT' : gradeTiming(1000 * closestDistance / rate), closest);
    }
    if (this.hand !== 'both') {
      const samePitch = this.byPitch.get(pitch) ?? [];
      const nearby = lowerBound(samePitch, time - window - EPSILON, INDEX);
      for (let i = nearby; i < samePitch.length && INDEX(samePitch[i]) <= time + window + EPSILON; i++) {
        if (!this.isJudgedHand(samePitch[i].note)) return null;
      }
      if (group?.entries.some(entry => entry.note.pitch === pitch && !this.isJudgedHand(entry.note))) return null;
    }
    return this.record('WRONG', null, time, pitch, this.hand === 'both' ? (pitch >= 60 ? 'R' : 'L') : this.hand);
  }
}
