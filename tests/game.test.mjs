import { test } from 'node:test';
import assert from 'node:assert/strict';
import { midiTime } from '../static/input.mjs';
import { judgeOffset } from '../static/judge.mjs';
import { Practice } from '../static/practice.mjs';
import { locate, Transport } from '../static/timeline.mjs';

const note = (start, pitch, hand = 'R') => ({ start, pitch, hand, velocity: 90, duration: .12 });
const chart = (...notes) => ({ notes, duration: 5, bars: [] });
const grades = game => game.judge.events.map(event => event.grade);
const misses = game => grades(game).filter(grade => grade === 'MISS').length;
const press = (game, pitch, atMs) => game.press({ pitch, velocity: 90, atMs });
const gameAtZero = (...notes) => {
  const game = new Practice(chart(...notes));
  game.seek(0, 0);
  game.play(0);
  return game;
};

test('transport anchors rate changes, seeks and pauses in wall-clock time', () => {
  const clock = new Transport();
  clock.move('playing', 100, .25);
  assert.equal(clock.position(350), .5);
  clock.setRate(.5, 350);
  assert.equal(clock.position(850), .75);
  clock.move('paused', 850);
  assert.equal(clock.position(3350), .75);
  clock.anchorAt(2, 3350);
  clock.move('playing', 4000);
  assert.equal(clock.position(5000), 2.5);
});

test('measure labels follow irregular beat times including exact boundaries', () => {
  const bars = [{ number: 0, start: 0, end: .5, beats: [0] },
    { number: 1, start: .5, end: 2, beats: [.5, .8, 1.3] }];
  assert.deepEqual(locate(bars, .5), { bar: 1, beat: 1, barStart: .5 });
  assert.equal(locate(bars, .8).beat, 2);
  assert.equal(locate(bars, 1.301).beat, 3);
  assert.equal(locate(bars, -.5).bar, 0);
});

test('timing windows use wall time at two rates and miss once', () => {
  for (const rate of [.25, 1.25]) {
    const game = gameAtZero(note(1, 60), note(1, 62), note(1, 64));
    game.setRate(rate, 0);
    const target = 1000 / rate;
    assert.equal(press(game, 60, target - 160).grade, 'HIT');
    assert.equal(press(game, 62, target + 160).grade, 'HIT');
    assert.equal(press(game, 67, target + 161).grade, 'WRONG');
    game.advance(target + 400);
    assert.deepEqual(grades(game).sort(), ['HIT', 'HIT', 'MISS', 'WRONG']);
  }
});

test('the nearest matching note consumes one press and stopped keys do not score', () => {
  const game = gameAtZero(note(.1, 60), note(.21, 60), note(.8, 60));
  assert.equal(press(game, 60, 195).time, .21);
  game.release({ pitch: 60 });
  assert.equal(press(game, 60, 200).time, .1);
  game.pause(205);
  assert.equal(press(game, 61, 300), null);
});

test('wait freezes at chord onset, accepts early and sequential notes, and requires a new attack', () => {
  const game = gameAtZero(note(1, 60), note(1.025, 64), note(1.03, 67), note(2, 60));
  game.setWait(true, 0);
  assert.equal(press(game, 60, 925).grade, 'HIT');
  game.advance(1050);
  assert.equal(game.position(3000), 1);
  assert.equal(press(game, 71, 3100).grade, 'WRONG');
  assert.equal(game.transport.state, 'waiting');
  assert.equal(press(game, 64, 3200).grade, 'HIT');
  assert.equal(game.transport.state, 'waiting');
  assert.equal(press(game, 67, 3300).grade, 'HIT');
  assert.equal(game.transport.state, 'playing');
  game.advance(4400);
  assert.equal(game.position(5000), 2);
  assert.equal(press(game, 60, 5100), null);
  game.release({ pitch: 60 });
  assert.equal(press(game, 60, 5200).grade, 'HIT');
  assert.equal(misses(game), 0);
});

test('loop clears results within the loop and one-hand practice ignores the other hand', () => {
  const game = gameAtZero(note(.1, 71), note(1.1, 45, 'L'), note(1.1, 72));
  press(game, 71, 100);
  game.setLoop({ start: 1, end: 2 }, 300);
  game.setHand('R', 300);
  assert.equal(press(game, 45, 400), null);
  game.advance(600);
  assert.equal(misses(game), 1);
  game.advance(1300);
  assert.equal(game.position(1300), 1);
  assert.equal(misses(game), 0);
  game.advance(1700);
  assert.deepEqual(grades(game), ['HIT', 'MISS']);
});

test('judge offset shifts presses and misses by the same amount', () => {
  const late = gameAtZero(note(1, 60), note(1, 62));
  late.inputOffsetMs = 40;
  late.advance(1195);
  assert.equal(misses(late), 0);
  assert.equal(press(late, 62, 1195).grade, 'HIT');
  assert.equal(press(late, 60, 1201).grade, 'WRONG');

  const early = gameAtZero(note(1, 60), note(1, 62));
  early.inputOffsetMs = -100;
  assert.equal(press(early, 60, 1060).grade, 'HIT');
  early.advance(1065);
  assert.equal(misses(early), 1);
});

test('judge offsets are stored in 5 ms steps within ±100 ms', () => {
  assert.equal(judgeOffset('23'), 25);
  assert.equal(judgeOffset(-22), -20);
  assert.equal(judgeOffset(250), 100);
  assert.equal(judgeOffset(-250), -100);
  assert.equal(judgeOffset('abc'), 0);
  assert.equal(judgeOffset(null), 0);
});

test('MIDI time prefers receivedTime, then timeStamp, and never uses a future or foreign clock', () => {
  assert.equal(midiTime({ receivedTime: 984.5, timeStamp: 999 }, 1000), 984.5);
  assert.equal(midiTime({ timeStamp: 990 }, 1000), 990);
  assert.equal(midiTime({ receivedTime: 1010, timeStamp: 995 }, 1000), 995);
  assert.equal(midiTime({ receivedTime: 0, timeStamp: 0 }, 1000), 1000);
  assert.equal(midiTime({ receivedTime: 2, timeStamp: 3 }, 5000), 5000);
});

const bars = [
  { number: 1, start: 0, end: 2, beats: [0, .5, 1, 1.5] },
  { number: 2, start: 2, end: 4, beats: [2, 2.5, 3, 3.5] },
];

test('retryMistakeBar uses bar accuracy threshold to decide whether to loop', () => {
  const fiveNotes = [note(.2, 60), note(.5, 62), note(.8, 64), note(1.1, 65), note(1.4, 67), note(2.5, 69)];
  const game = new Practice({ notes: fiveNotes, duration: 4, bars }, 0);
  game.setRetryMistakeBar(true, 0);
  game.setPassRate(.8, 0);
  game.seek(0, 0);
  game.play(0);
  // Hit 3/5 (60%) < 80% -> loops back to 0 at bar 1 end
  assert.equal(press(game, 60, 200).grade, 'HIT');
  assert.equal(press(game, 62, 500).grade, 'HIT');
  assert.equal(press(game, 64, 800).grade, 'HIT');
  game.advance(2000);
  assert.equal(game.position(2000), 0);
  // Hit 4/5 (80%) >= 80% -> advances to bar 2
  assert.equal(press(game, 60, 2200).grade, 'HIT');
  assert.equal(press(game, 62, 2500).grade, 'HIT');
  assert.equal(press(game, 64, 2800).grade, 'HIT');
  assert.equal(press(game, 65, 3100).grade, 'HIT');
  game.advance(4000);
  assert.equal(game.position(4000), 2);
  // At 100% threshold, 1 wrong key (1/2 = 50%) loops bar 2
  game.setPassRate(1, 4000);
  assert.equal(press(game, 70, 4450).grade, 'WRONG');
  assert.equal(press(game, 69, 4500).grade, 'HIT');
  game.advance(6000);
  assert.equal(game.position(6000), 2);
  // Clean pass of bar 2 -> finishes and pauses
  assert.equal(press(game, 69, 6500).grade, 'HIT');
  game.advance(8200);
  assert.equal(game.transport.state, 'paused');
});

test('backwardChain starts from the last bar and expands backward by 1 bar on each clear', () => {
  const threeBars = [
    { number: 1, start: 0, end: 2, beats: [0, .5, 1, 1.5] },
    { number: 2, start: 2, end: 4, beats: [2, 2.5, 3, 3.5] },
    { number: 3, start: 4, end: 6, beats: [4, 4.5, 5, 5.5] },
  ];
  const game = new Practice({ notes: [note(.5, 60), note(2.5, 62), note(4.5, 64)], duration: 6, bars: threeBars }, 0);
  game.setPassRate(.8, 0);
  game.setBackwardChain(true, 0);
  assert.equal(game.backwardStartIndex, 2);
  assert.equal(game.position(0), 4);
  game.play(0);
  // Miss bar 3 -> retries bar 3
  game.advance(2000);
  assert.equal(game.backwardStartIndex, 2);
  assert.equal(game.position(2000), 4);
  // Clear bar 3 -> expands to bars 2..3 (start = 2)
  assert.equal(press(game, 64, 2500).grade, 'HIT');
  game.advance(4000);
  assert.equal(game.backwardStartIndex, 1);
  assert.equal(game.position(4000), 2);
  // Clear bars 2..3 -> expands to bars 1..3 (start = 0)
  assert.equal(press(game, 62, 4500).grade, 'HIT');
  assert.equal(press(game, 64, 6500).grade, 'HIT');
  game.advance(8000);
  assert.equal(game.backwardStartIndex, 0);
  assert.equal(game.position(8000), 0);
  // Clear full song (bars 1..3) -> pauses at end
  assert.equal(press(game, 60, 8500).grade, 'HIT');
  assert.equal(press(game, 62, 10500).grade, 'HIT');
  assert.equal(press(game, 64, 12500).grade, 'HIT');
  game.advance(14000);
  assert.equal(game.transport.state, 'paused');
});
