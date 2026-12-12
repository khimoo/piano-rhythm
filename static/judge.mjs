import { lowerBound } from './timeline.mjs';

export const WINDOW_MS = 160;
export const OFFSET_LIMIT_MS = 100;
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

export function judgeOffset(value) {
  const ms = Math.round(Number(value) / 5) * 5;
  return Number.isFinite(ms) ? Math.max(-OFFSET_LIMIT_MS, Math.min(OFFSET_LIMIT_MS, ms)) : 0;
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
  }

  resetFrom(position) {
    this.events = this.events.filter(event => event.time < position - EPSILON);
    this.judged = new Set(this.events.filter(event => event.index !== null).map(event => event.index));
    this.floor = position;
    this.cursor = lowerBound(this.notes, position - EPSILON, INDEX);
  }

  isJudgedHand(note) {
    return this.hand === 'both' || this.hand === note.hand;
  }

  pending(entry) {
    return entry.note.start >= this.floor - EPSILON && this.isJudgedHand(entry.note) &&
      !this.judged.has(entry.index);
  }

  record(grade, entry, time, pitch, hand, expected = null) {
    const event = {
      grade,
      index: entry?.index ?? null,
      time: entry?.note.start ?? time,
      pitch: entry?.note.pitch ?? pitch,
      hand: entry?.note.hand ?? hand,
      expected: expected?.index ?? null,
    };
    if (entry) this.judged.add(entry.index);
    this.events.push(event);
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
    if (closest) return this.record('HIT', closest);
    if (this.hand !== 'both') {
      const samePitch = this.byPitch.get(pitch) ?? [];
      const nearby = lowerBound(samePitch, time - window - EPSILON, INDEX);
      for (let i = nearby; i < samePitch.length && INDEX(samePitch[i]) <= time + window + EPSILON; i++) {
        if (!this.isJudgedHand(samePitch[i].note)) return null;
      }
      if (group?.entries.some(entry => entry.note.pitch === pitch && !this.isJudgedHand(entry.note))) return null;
    }
    const candidates = group ? group.entries.filter(entry => this.pending(entry)) : this.notes.slice(
      lowerBound(this.notes, time - window - EPSILON, INDEX),
      lowerBound(this.notes, time + window + EPSILON, INDEX)).filter(entry => this.pending(entry));
    const expected = candidates.reduce((best, entry) => !best ||
      Math.abs(entry.note.pitch - pitch) < Math.abs(best.note.pitch - pitch) ? entry : best, null);
    return this.record('WRONG', null, time, pitch,
      this.hand === 'both' ? (pitch >= 60 ? 'R' : 'L') : this.hand, expected);
  }
}
