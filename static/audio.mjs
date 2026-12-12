import { lowerBound } from './timeline.mjs';

const LOOKAHEAD = .105;
const ATTACK_GRACE = .035;
const VOICE_LIMIT = 40;
const LIVE_ATTACK = .002;
const SCHEDULED_ATTACK = .006;

function softClip() {
  const curve = new Float32Array(1025);
  for (let i = 0; i < curve.length; i++) curve[i] = Math.tanh(i / 512 - 1);
  return curve;
}

export class PianoAudio {
  constructor() {
    this.ownSound = true;
    this.guide = true;
    this.metronome = false;
    this.accompany = true;
    this.voices = new Set();
    this.live = new Map();
  }

  resume() {
    if (!this.context && window.AudioContext) {
      this.context = new AudioContext({ latencyHint: 'interactive' });
      // DynamicsCompressorNode delays its output by its lookahead; a WaveShaper limits peaks without delay.
      this.output = new WaveShaperNode(this.context, { curve: softClip() });
      this.output.connect(this.context.destination);
    }
    this.context?.resume().catch(() => {});
  }

  voice(pitch, velocity, when, length, sequenced, beat = null) {
    const ctx = this.context;
    if (!ctx || ctx.state !== 'running') return null;
    while (this.voices.size >= VOICE_LIMIT) {
      this.stop(this.voices.values().next().value, .012);
    }
    const envelope = ctx.createGain();
    envelope.connect(this.output);
    const loudness = (velocity / 127) ** 1.25 * (beat === null ? .15 : .1);
    envelope.gain.setValueAtTime(.0001, when);
    envelope.gain.exponentialRampToValueAtTime(loudness, when + (sequenced ? SCHEDULED_ATTACK : LIVE_ATTACK));
    envelope.gain.exponentialRampToValueAtTime(loudness * .38, when + (beat === null ? .17 : .03));
    const hz = beat ?? 440 * 2 ** ((pitch - 69) / 12);
    const partials = beat === null ? [[1, .78, 0], [2, .18, .004], [3, .07, .009]] : [[1, 1, 0]];
    const oscillators = partials.map(([multiple, level, detune]) => {
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      const frequency = hz * multiple * (1 + detune);
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(level, when);
      if (multiple > 1) gain.gain.exponentialRampToValueAtTime(.001, when + .21 / multiple + .06);
      oscillator.connect(gain).connect(envelope);
      oscillator.start(when);
      return oscillator;
    });
    const end = when + (length ?? 7.5);
    if (length === null) envelope.gain.exponentialRampToValueAtTime(.0001, end);
    else {
      const release = Math.max(when + (beat === null ? .171 : .032), end - .09);
      envelope.gain.setValueAtTime(loudness * .38, release);
      envelope.gain.exponentialRampToValueAtTime(.0001, Math.max(release + .025, end));
    }
    for (const oscillator of oscillators) oscillator.stop(Math.max(when + .23, end + .01));
    const voice = { envelope, oscillators, sequenced, when };
    this.voices.add(voice);
    oscillators[0].onended = () => {
      this.voices.delete(voice);
      envelope.disconnect();
    };
    return voice;
  }

  stop(voice, fade = .075) {
    if (!voice || !this.voices.delete(voice)) return;
    const at = this.context.currentTime;
    voice.envelope.gain.cancelAndHoldAtTime(at);
    voice.envelope.gain.linearRampToValueAtTime(0, at + fade);
    for (const oscillator of voice.oscillators) oscillator.stop(at + fade + .003);
  }

  press(event, source) {
    if (!this.ownSound) return;
    const at = this.context?.currentTime;
    this.live.set(source, this.voice(event.pitch, event.velocity, at, null, false));
  }

  release(source) {
    this.stop(this.live.get(source));
    this.live.delete(source);
  }

  silencePiano() {
    for (const source of this.live.keys()) this.release(source);
  }

  schedule(game, atMs) {
    const { transport, chart } = game;
    const epoch = game.epoch;
    const position = game.position(atMs);
    const state = transport.state;
    const key = [epoch, state, transport.rate, this.guide, this.accompany, this.metronome].join('/');
    if (this.game !== game) {
      this.game = game;
      this.beats = chart.bars.flatMap(bar => bar.beats.map((time, index) => ({ time, first: index === 0 })));
      this.scheduleKey = null;
    }
    const waiting = state === 'waiting';
    if (key !== this.scheduleKey) {
      const sameEpoch = this.previousEpoch === epoch && this.scheduleKey !== null;
      const waited = this.previousState === 'waiting' && sameEpoch;
      const gateWasScheduled = waiting && sameEpoch && this.previousState === 'playing' &&
        this.scheduledThrough > position;
      for (const voice of this.voices) {
        if (!voice.sequenced) continue;
        if (gateWasScheduled && voice.when <= this.context.currentTime + .018) continue;
        this.stop(voice, .025);
      }
      this.scheduledThrough = transport.anchor.song + (waited || gateWasScheduled ? 1e-6 : -.004);
      this.scheduleKey = key;
      this.previousState = state;
      this.previousEpoch = epoch;
    }
    if (!this.context || !['playing', 'waiting'].includes(state) || this.context.state !== 'running') return;
    const from = Math.max(this.scheduledThrough, position - ATTACK_GRACE * transport.rate);
    const horizon = waiting ? position : position + LOOKAHEAD * transport.rate;
    const limit = Math.min(horizon, game.nextGroup()?.start ?? Infinity,
      (game.loop?.end ?? chart.duration) - 1e-6);
    if (limit < from) return;
    this.scheduledThrough = limit + 1e-7;
    const at = this.context.currentTime;
    const when = time => at + Math.max(.002, (time - position) / transport.rate);
    if (this.guide || (this.accompany && game.judge.hand !== 'both')) {
      const notes = chart.notes;
      for (let i = lowerBound(notes, from, note => note.start); i < notes.length && notes[i].start <= limit; i++) {
        const note = notes[i];
        if (this.guide || !game.judge.isJudgedHand(note)) {
          this.voice(note.pitch, note.velocity * .75, when(note.start), note.duration / transport.rate, true);
        }
      }
    }
    if (this.metronome) {
      for (let i = lowerBound(this.beats, from, beat => beat.time); i < this.beats.length && this.beats[i].time <= limit; i++) {
        const beat = this.beats[i];
        this.voice(0, beat.first ? 108 : 78, when(beat.time), .075, true, beat.first ? 1320 : 880);
      }
    }
  }
}
