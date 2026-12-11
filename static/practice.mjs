import { Judge, WINDOW_MS, onsetGroups } from './judge.mjs';
import { Transport, lowerBound } from './timeline.mjs';

export const PREROLL = 1.6;
const EPSILON = 1e-7;

export class Practice {
  constructor(chart, atMs = 0) {
    this.chart = chart;
    this.transport = new Transport(atMs);
    this.judge = new Judge(chart);
    this.groups = onsetGroups(chart.notes);
    this.groupCursor = 0;
    this.waitEnabled = false;
    this.loop = null;
    this.held = new Set();
    this.epoch = 0;
    this.seek(-PREROLL, atMs);
  }

  position(atMs) {
    return this.transport.position(atMs);
  }

  seek(song, atMs) {
    const position = Math.min(this.chart.duration, song);
    const { state } = this.transport;
    this.transport.move(state === 'waiting' ? 'playing' : state, atMs, position);
    this.judge.resetFrom(position);
    this.groupCursor = lowerBound(this.groups, position - .030 - EPSILON, group => group.start);
    this.epoch++;
  }

  stop(atMs) {
    this.transport.move('stopped', atMs);
    this.seek(this.loop?.start ?? -PREROLL, atMs);
    if (!this.loop) this.judge.resetFrom(-Infinity);
  }

  play(atMs) {
    const position = this.position(atMs);
    if (this.loop && (position < this.loop.start || position >= this.loop.end)) {
      this.seek(this.loop.start, atMs);
    } else if (position >= this.chart.duration) {
      this.seek(-PREROLL, atMs);
    }
    this.transport.move('playing', atMs);
    this.advance(atMs);
  }

  pause(atMs) {
    this.advance(atMs);
    if (this.transport.state !== 'stopped') this.transport.move('paused', atMs);
  }

  toggle(atMs) {
    if (['playing', 'waiting'].includes(this.transport.state)) this.pause(atMs);
    else this.play(atMs);
  }

  setRate(rate, atMs) {
    this.advance(atMs);
    this.transport.setRate(rate, atMs);
  }

  setWait(enabled, atMs) {
    this.advance(atMs);
    const time = this.position(atMs);
    this.waitEnabled = enabled;
    if (!enabled && this.transport.state === 'waiting') this.transport.move('playing', atMs);
    if (enabled) {
      this.groupCursor = lowerBound(this.groups, time - EPSILON, group => group.start);
      this.advance(atMs);
    }
  }

  setHand(hand, atMs) {
    this.advance(atMs);
    this.judge.hand = hand;
    this.seek(this.position(atMs), atMs);
    this.advance(atMs);
  }

  setLoop(loop, atMs) {
    this.loop = loop;
    const position = this.position(atMs);
    if (loop && (position < loop.start || position >= loop.end)) this.seek(loop.start, atMs);
  }

  nextGroup() {
    if (!this.waitEnabled) return null;
    while (this.groupCursor < this.groups.length) {
      const group = this.groups[this.groupCursor];
      const entries = this.loop ? group.entries.filter(entry => entry.note.start < this.loop.end - EPSILON)
        : group.entries;
      if (entries.some(entry => this.judge.pending(entry))) {
        const first = entries.find(entry => entry.note.start >= this.judge.floor - EPSILON &&
          this.judge.isJudgedHand(entry.note));
        return { start: first.note.start, entries };
      }
      this.groupCursor++;
    }
    return null;
  }

  advance(atMs) {
    if (this.transport.state !== 'playing') return;
    const end = this.loop?.end ?? Math.max(this.chart.duration,
      (this.chart.notes.at(-1)?.start ?? 0) + (WINDOW_MS + .01) * this.transport.rate / 1000);
    const song = this.position(atMs);
    const group = this.nextGroup();
    if (group && group.start <= song + EPSILON && group.start < end - EPSILON) {
      const reachedAt = Math.min(atMs, this.transport.wallTime(group.start));
      this.transport.move('waiting', reachedAt, group.start);
      return;
    }
    if (!this.waitEnabled) this.judge.expire(Math.min(song, end), this.transport.rate);
    if (song < end) return;
    if (this.loop) {
      this.seek(this.loop.start, atMs);
      this.advance(atMs);
    } else {
      this.transport.move('paused', atMs, this.chart.duration);
    }
  }

  press({ pitch, atMs }) {
    const repeated = this.held.has(pitch);
    this.held.add(pitch);
    this.advance(atMs);
    const state = this.transport.state;
    if (!['playing', 'waiting'].includes(state) || (repeated && this.waitEnabled)) return null;
    const group = this.nextGroup();
    const waited = state === 'waiting' && atMs >= this.transport.anchor.atMs;
    const time = state === 'waiting' && !waited
      ? this.position(atMs) + (atMs - this.transport.anchor.atMs) * this.transport.rate / 1000
      : this.position(atMs);
    const event = this.judge.press(pitch, time, this.transport.rate, group, waited);
    if (state === 'waiting' && group && !group.entries.some(entry => this.judge.pending(entry))) {
      this.transport.move('playing', Math.max(atMs, this.transport.anchor.atMs));
    }
    return event;
  }

  release({ pitch }) {
    this.held.delete(pitch);
  }
}
