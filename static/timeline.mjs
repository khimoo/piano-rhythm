export function lowerBound(items, value, key) {
  let from = 0;
  let to = items.length;
  while (from < to) {
    const mid = Math.floor((from + to) / 2);
    if (key(items[mid]) < value) from = mid + 1;
    else to = mid;
  }
  return from;
}

export function locate(bars, time) {
  const index = Math.max(0, lowerBound(bars, time, bar => bar.end));
  const bar = bars[Math.min(bars.length - 1, index + (bars[index]?.end === time ? 1 : 0))];
  if (!bar) return { bar: 0, beat: 1, barStart: 0 };
  const beat = Math.max(1, lowerBound(bar.beats, time, value => value));
  return { bar: bar.number, beat: bar.beats[beat] === time ? beat + 1 : beat, barStart: bar.start };
}

export class Transport {
  constructor(atMs = 0) {
    this.state = 'stopped';
    this.rate = 1;
    this.anchor = { song: 0, atMs };
  }

  position(atMs) {
    const { song, atMs: anchoredAt } = this.anchor;
    return this.state === 'playing' ? song + (atMs - anchoredAt) * this.rate / 1000 : song;
  }

  wallTime(song) {
    return this.anchor.atMs + (song - this.anchor.song) * 1000 / this.rate;
  }

  anchorAt(song, atMs) {
    this.anchor = { song, atMs };
  }

  move(state, atMs, song = this.position(atMs)) {
    this.anchorAt(song, atMs);
    this.state = state;
  }

  setRate(rate, atMs) {
    this.anchorAt(this.position(atMs), atMs);
    this.rate = rate;
  }
}
