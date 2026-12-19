import { lowerBound } from './timeline.mjs';
import { pcLabels } from './input.mjs';
import { chordSymbol } from './transpose.mjs';

const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
const BLACK = new Set([1, 3, 6, 8, 10]);
const COLORS = {
  R: { bright: '#75eaff', fill: '#33c7e8', dark: '#16728c', pale: '#ccf9ff' },
  L: { bright: '#65f3c6', fill: '#27c694', dark: '#187f66', pale: '#c9ffeb' },
};
const WRONG = { bright: '#ff7189', fill: '#fe496d', pale: '#ffe1e8' };
const AHEAD = 3.7;
const UI_FONT = '"Geist Mono", "IBM Plex Mono", monospace';

export const pitchName = pitch => NAMES[pitch % 12] + (Math.floor(pitch / 12) - 1);

function keyGeometry(width) {
  const whiteWidth = width / 52;
  const keys = [];
  let whites = 0;
  for (let pitch = 21; pitch <= 108; pitch++) {
    const black = BLACK.has(pitch % 12);
    const w = whiteWidth * (black ? .62 : 1);
    const x = whites * whiteWidth - (black ? w / 2 : 0);
    keys.push({ pitch, black, x, w });
    if (!black) whites++;
  }
  return keys;
}

export class Roll {
  constructor(canvas, onKey) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.onKey = onKey;
    this.wrong = new Map();
    this.lit = new Map();
    this.setOctave(0);
    new ResizeObserver(() => this.resize()).observe(canvas);
    canvas.addEventListener('pointerdown', event => {
      const pitch = this.keyAt(event);
      if (pitch === null) return;
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      onKey(event.pointerId, pitch, event.timeStamp);
    });
    canvas.addEventListener('pointermove', event => {
      if (canvas.hasPointerCapture(event.pointerId)) onKey(event.pointerId, this.keyAt(event), event.timeStamp);
    });
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(name, event => onKey(event.pointerId, null, event.timeStamp));
    }
  }

  resize() {
    const { width, height } = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.dpr = dpr;
    this.canvas.width = Math.round(width * dpr);
    this.canvas.height = Math.round(height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.width = width;
    this.height = height;
    this.keys = keyGeometry(width);
    this.keyHeight = Math.min(83, Math.max(62, height * .22));
    this.judgeY = height - this.keyHeight;
    this.background = this.ctx.createLinearGradient(0, 0, 0, this.judgeY);
    this.background.addColorStop(0, '#10192a');
    this.background.addColorStop(.74, '#0c1321');
    this.background.addColorStop(1, '#122233');
  }

  setChart(chart) {
    this.chart = chart;
    let latestEnd = -Infinity;
    this.noteEnds = chart.notes.map(note => {
      latestEnd = Math.max(latestEnd, note.start + note.duration);
      return latestEnd;
    });
  }

  setOctave(octave) {
    this.labels = pcLabels(octave);
  }

  flash(event, atMs) {
    if (event?.grade === 'WRONG') this.wrong.set(event.pitch, atMs + 290);
    else if (event) this.lit.set(event.pitch, { hand: event.hand, until: atMs + 200 });
  }

  keyAt(event) {
    const r = this.canvas.getBoundingClientRect();
    const x = event.clientX - r.left;
    const y = event.clientY - r.top - this.judgeY;
    if (x < 0 || x >= this.width || y < 0 || y > this.keyHeight) return null;
    const over = key => x >= key.x && x < key.x + key.w;
    const black = y < this.keyHeight * .61 && this.keys.find(key => key.black && over(key));
    return (black || this.keys.find(key => !key.black && over(key)))?.pitch ?? null;
  }

  draw(game, now) {
    if (this.dpr !== window.devicePixelRatio) this.resize();
    if (!this.width) return;
    const { ctx, width, height, judgeY } = this;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = this.background;
    ctx.fillRect(0, 0, width, judgeY);
    if (game && game.chart !== this.chart) this.setChart(game.chart);
    if (game) this.notes(game, now);
    ctx.fillStyle = '#66ddf5';
    ctx.shadowBlur = 12;
    ctx.shadowColor = '#3ac6ed';
    ctx.fillRect(0, judgeY - 1, width, 2);
    ctx.shadowBlur = 0;
    for (const [key, end] of this.wrong) if (end <= now) this.wrong.delete(key);
    for (const [key, light] of this.lit) if (light.until <= now) this.lit.delete(key);
    this.keyboard(game?.held ?? new Set());
  }

  notes(game, now) {
    const { ctx, width, judgeY } = this;
    const time = game.position(now);
    const top = 12;
    const yAt = timeOnChart => judgeY - (timeOnChart - time) * (judgeY - top) / AHEAD;
    const until = time + AHEAD + .18;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, width, judgeY);
    ctx.clip();
    this.grid(time, until, yAt);
    const i = lowerBound(this.noteEnds, time, end => end);
    for (let idx = i; idx < this.chart.notes.length; idx++) {
      const note = this.chart.notes[idx];
      if (note.start > until) break;
      if (note.start + note.duration < time - .001) continue;
      this.note(note, yAt, game.judge.judged.has(idx), game.judge.isJudgedHand(note));
    }
    this.chords(time, until, yAt);
    ctx.restore();
  }

  grid(time, until, yAt) {
    const { ctx, judgeY, width } = this;
    for (const key of this.keys) {
      if (key.black) continue;
      const octave = key.pitch % 12 === 0;
      ctx.fillStyle = octave ? '#809eb627' : '#8ca2c212';
      ctx.fillRect(key.x, 0, 1, judgeY);
    }
    const bars = this.chart.bars;
    ctx.font = '10px ' + UI_FONT;
    ctx.textBaseline = 'middle';
    for (let i = lowerBound(bars, time, bar => bar.end); i < bars.length && bars[i].start <= until; i++) {
      const bar = bars[i];
      for (let j = 0; j < bar.beats.length; j++) {
        const y = yAt(bar.beats[j]);
        if (y < 0 || y > judgeY) continue;
        ctx.fillStyle = j ? '#9ebcdf19' : '#9ebcdf49';
        ctx.fillRect(0, Math.floor(y), width, 1);
        if (!j && y > 17) {
          ctx.fillStyle = '#9eb6d4';
          ctx.fillText(String(bar.number).padStart(2, '0'), 10, y - 10);
        }
      }
    }
  }

  note(note, yAt, judged, active) {
    const { ctx, judgeY } = this;
    const key = this.keys[note.pitch - 21];
    const color = COLORS[note.hand];
    const bottom = Math.min(judgeY, yAt(note.start));
    const top = Math.max(-4, yAt(note.start + note.duration));
    const pad = key.w > 14 ? 1.65 : .85;
    const w = Math.max(2, key.w - 2 * pad);
    ctx.globalAlpha = judged ? .24 : (active ? 1 : .36);
    const gradient = ctx.createLinearGradient(0, top, 0, Math.max(top + 1, bottom));
    gradient.addColorStop(0, color.dark);
    gradient.addColorStop(.8, color.fill);
    gradient.addColorStop(1, color.bright);
    ctx.fillStyle = gradient;
    ctx.beginPath();
    ctx.roundRect(key.x + pad, top, w, Math.max(3, bottom - top), Math.min(3, w / 3));
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  chords(time, until, yAt) {
    const { ctx, width, judgeY } = this;
    const chords = this.chart.chords;
    for (let i = lowerBound(chords, time, chord => chord.time);
      i < chords.length && chords[i].time <= until; i++) {
      const chord = chords[i];
      const y = yAt(chord.time);
      if (y < 17 || y > judgeY) continue;
      const symbol = chordSymbol(chord);
      ctx.font = '600 11px ' + UI_FONT;
      const w = ctx.measureText(symbol).width + 14;
      const x = width - w - 9;
      ctx.fillStyle = '#14273be8';
      ctx.beginPath();
      ctx.roundRect(x, y - 17, w, 16, 3);
      ctx.fill();
      ctx.fillStyle = '#9de8f1';
      ctx.fillText(symbol, x + 7, y - 9);
    }
  }

  keyboard(held) {
    const { ctx, judgeY, keyHeight } = this;
    const keyColor = key => (this.wrong.has(key.pitch) ? WRONG : COLORS[this.lit.get(key.pitch)?.hand])
      ?? (held.has(key.pitch) ? (key.pitch >= 60 ? COLORS.R : COLORS.L) : null);
    for (const key of this.keys) {
      if (key.black) continue;
      const color = keyColor(key);
      ctx.fillStyle = color ? color.bright : '#e0e9ef';
      ctx.fillRect(key.x + .45, judgeY + 2, Math.max(1, key.w - .9), keyHeight - 4);
      ctx.fillStyle = color ? color.fill : '#adbcc8';
      ctx.fillRect(key.x + .45, judgeY + keyHeight - 6, Math.max(1, key.w - .9), 4);
      this.keyLabel(key, false);
    }
    for (const key of this.keys) {
      if (!key.black) continue;
      const color = keyColor(key);
      ctx.fillStyle = '#080c16';
      ctx.fillRect(key.x - .7, judgeY + 2, key.w + 1.4, keyHeight * .62);
      ctx.fillStyle = color ? color.fill : '#293649';
      ctx.fillRect(key.x + 1, judgeY + 3, key.w - 2, keyHeight * .52);
      this.keyLabel(key, true);
    }
  }

  keyLabel(key, black) {
    const { ctx, judgeY, keyHeight } = this;
    const label = this.labels.get(key.pitch);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.font = '700 ' + (key.w >= 12 ? '9px ' : '8px ') + UI_FONT;
    if (label) {
      ctx.fillStyle = black ? '#e8f5ff' : '#1d364b';
      const names = label.toUpperCase().split(' ');
      const offsets = names.length > 1 ? (black ? [.29, .46] : [.64, .76])
        : (black ? [.46] : [.72]);
      for (let i = 0; i < names.length; i++) {
        ctx.fillText(names[i], key.x + key.w / 2, judgeY + keyHeight * offsets[i]);
      }
    }
    if (!black && key.pitch % 12 === 0 && key.w >= 10) {
      ctx.font = '8px ' + UI_FONT;
      ctx.fillStyle = '#42556a';
      ctx.fillText(pitchName(key.pitch), key.x + key.w / 2, judgeY + keyHeight - 11);
    }
    ctx.textAlign = 'start';
  }
}
