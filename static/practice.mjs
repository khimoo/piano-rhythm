import { Judge, WINDOW_MS, onsetGroups } from './judge.mjs';
import { Transport, lowerBound } from './timeline.mjs';
import { transposeChart, transposeSpec } from './transpose.mjs';

export const PREROLL = 1.6;
const EPSILON = 1e-7;

export class Practice {
  constructor(source, atMs = 0, semitones = 0) {
    this.source = source;
    this.transpose = transposeSpec(semitones, source.keys);
    this.chart = transposeChart(source, this.transpose);
    this.transport = new Transport(atMs);
    this.judge = new Judge(this.chart);
    this.groups = onsetGroups(this.chart.notes);
    this.groupCursor = 0;
    this.waitEnabled = false;
    this.retryMistakeBar = false;
    this.backwardChain = false;
    this.backwardStartIndex = Math.max(0, source.bars.length - 1);
    this.passRate = 0.8;
    this.checkedBarIndex = 0;
    this.loop = null;
    this.held = new Set();
    this.epoch = 0;
    this.inputOffsetMs = 0;
    this.seek(-PREROLL, atMs);
  }

  position(atMs) {
    return this.transport.position(atMs);
  }

  restartPosition() {
    if (this.backwardChain && this.chart.bars.length) {
      return this.chart.bars[this.backwardStartIndex].start;
    }
    return this.loop?.start ?? -PREROLL;
  }

  seek(song, atMs) {
    const position = Math.min(this.chart.duration, song);
    const { state } = this.transport;
    this.transport.move(state === 'waiting' ? 'playing' : state, atMs, position);
    this.judge.resetFrom(position);
    this.passStart = position;
    this.groupCursor = lowerBound(this.groups, position - .030 - EPSILON, group => group.start);
    this.checkedBarIndex = lowerBound(this.chart.bars, position + EPSILON, bar => bar.end);
    this.epoch++;
  }

  stop(atMs) {
    this.transport.move('stopped', atMs);
    this.seek(this.restartPosition(), atMs);
    if (!this.loop && !this.backwardChain) this.judge.resetFrom(-Infinity);
  }

  play(atMs) {
    const position = this.position(atMs);
    if (this.backwardChain && this.chart.bars.length) {
      const start = this.chart.bars[this.backwardStartIndex].start;
      if (position < start - EPSILON || position >= this.chart.duration) {
        this.seek(start, atMs);
      }
    } else if (this.loop && (position < this.loop.start || position >= this.loop.end)) {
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

  setRetryMistakeBar(enabled, atMs) {
    this.advance(atMs);
    this.retryMistakeBar = enabled;
    const position = this.position(atMs);
    this.checkedBarIndex = lowerBound(this.chart.bars, position + EPSILON, bar => bar.end);
  }

  setBackwardChain(enabled, atMs) {
    this.advance(atMs);
    this.backwardChain = Boolean(enabled) && this.chart.bars.length > 0;
    if (this.backwardChain) {
      this.backwardStartIndex = this.chart.bars.length - 1;
      this.seek(this.chart.bars[this.backwardStartIndex].start, atMs);
      this.advance(atMs);
    }
  }

  setPassRate(rate, atMs) {
    this.advance(atMs);
    const clamped = Number(rate);
    this.passRate = Number.isFinite(clamped) ? Math.max(0, Math.min(1, clamped)) : 0.8;
  }

  rangeAccuracy(from, to) {
    const start = Math.max(from, this.passStart) - EPSILON;
    const end = to - EPSILON;
    let total = 0;
    for (const note of this.chart.notes) {
      if (note.start >= start && note.start < end && this.judge.isJudgedHand(note)) total++;
    }
    let hits = 0;
    let wrongs = 0;
    for (const event of this.judge.events) {
      if (event.grade === 'HIT') {
        if (event.time >= start && event.time < end) hits++;
      } else if (event.grade === 'WRONG') {
        const t = event.expected !== null ? this.chart.notes[event.expected].start : event.time;
        if (t >= start && t < end) wrongs++;
      }
    }
    const denom = total + wrongs;
    return denom === 0 ? 1 : hits / denom;
  }

  barAccuracy(bar) {
    return this.rangeAccuracy(bar.start, bar.end);
  }

  setHand(hand, atMs) {
    this.advance(atMs);
    this.judge.hand = hand;
    this.seek(this.position(atMs), atMs);
    this.advance(atMs);
  }

  setTranspose(semitones, atMs) {
    this.advance(atMs);
    const spec = transposeSpec(semitones, this.source.keys);
    if (spec.semitones === this.transpose.semitones) return;
    const { hand } = this.judge;
    this.transpose = spec;
    this.chart = transposeChart(this.source, spec);
    this.judge = new Judge(this.chart);
    this.judge.hand = hand;
    this.groups = onsetGroups(this.chart.notes);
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
    if (!this.waitEnabled) {
      this.judge.expire(Math.min(this.position(atMs - this.inputOffsetMs), end), this.transport.rate);
    }
    if (this.retryMistakeBar && this.chart.bars.length) {
      while (this.checkedBarIndex < this.chart.bars.length) {
        const bar = this.chart.bars[this.checkedBarIndex];
        if (song < bar.end - EPSILON) break;
        if (this.barAccuracy(bar) + 1e-9 < this.passRate) {
          this.seek(bar.start, atMs);
          this.advance(atMs);
          return;
        }
        this.checkedBarIndex++;
      }
    }
    if (song < end) return;
    if (this.backwardChain && this.chart.bars.length) {
      const startBar = this.chart.bars[this.backwardStartIndex];
      const passed = this.rangeAccuracy(startBar.start, this.chart.duration) + 1e-9 >= this.passRate;
      if (passed) {
        if (this.backwardStartIndex > 0) {
          this.backwardStartIndex--;
          this.seek(this.chart.bars[this.backwardStartIndex].start, atMs);
          this.advance(atMs);
          return;
        }
        this.transport.move('paused', atMs, this.chart.duration);
        return;
      }
      this.seek(startBar.start, atMs);
      this.advance(atMs);
      return;
    }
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
    const judgedAt = atMs - this.inputOffsetMs;
    const waited = state === 'waiting' && judgedAt >= this.transport.anchor.atMs;
    const time = state === 'waiting' && !waited
      ? this.position(judgedAt) + (judgedAt - this.transport.anchor.atMs) * this.transport.rate / 1000
      : this.position(judgedAt);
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
