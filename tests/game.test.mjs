import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Practice } from '../static/practice.mjs';
import { locate, Transport } from '../static/timeline.mjs';
import { nearestRate, songFromVideo, videoFromSong, videoIdFrom } from '../static/video-time.mjs';

const note = (start, pitch, hand = 'R') => ({ start, pitch, hand, velocity: 90, duration: .12 });
const chart = (...notes) => ({ notes, duration: 5 });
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
    const game = gameAtZero(note(1, 60), note(1, 62), note(1, 64), note(1, 65));
    game.setRate(rate, 0);
    const target = 1000 / rate;
    assert.equal(press(game, 60, target - 50).grade, 'PERFECT');
    assert.equal(press(game, 62, target + 100).grade, 'GREAT');
    assert.equal(press(game, 64, target + 160).grade, 'GOOD');
    assert.equal(press(game, 67, target + 161).grade, 'WRONG');
    game.advance(target + 400);
    assert.deepEqual(game.judge.stats.counts, { PERFECT: 1, GREAT: 1, GOOD: 1, MISS: 1, WRONG: 1 });
    assert.ok(Math.abs(game.judge.stats.accuracy - .46) < 1e-9);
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
  assert.equal(press(game, 60, 925).grade, 'GREAT');
  game.advance(1050);
  assert.equal(game.position(3000), 1);
  assert.equal(press(game, 71, 3100).grade, 'WRONG');
  assert.equal(game.transport.state, 'waiting');
  assert.equal(press(game, 64, 3200).grade, 'PERFECT');
  assert.equal(game.transport.state, 'waiting');
  assert.equal(press(game, 67, 3300).grade, 'PERFECT');
  assert.equal(game.transport.state, 'playing');
  game.advance(4400);
  assert.equal(game.position(5000), 2);
  assert.equal(press(game, 60, 5100), null);
  game.release({ pitch: 60 });
  assert.equal(press(game, 60, 5200).grade, 'PERFECT');
  assert.equal(game.judge.stats.counts.MISS, 0);
});

test('loop clears results within the loop and one-hand practice ignores the other hand', () => {
  const game = gameAtZero(note(.1, 71), note(1.1, 45, 'L'), note(1.1, 72));
  press(game, 71, 100);
  game.setLoop({ start: 1, end: 2 }, 300);
  game.setHand('R', 300);
  assert.equal(press(game, 45, 400), null);
  game.advance(600);
  assert.equal(game.judge.stats.counts.MISS, 1);
  game.advance(1300);
  assert.equal(game.position(1300), 1);
  assert.equal(game.judge.stats.counts.MISS, 0);
  game.advance(1700);
  assert.equal(game.judge.stats.counts.MISS, 1);
  assert.equal(game.judge.stats.counts.PERFECT, 1);
});

test('YouTube URLs and offsets map without network and unsupported speeds snap', () => {
  const id = '5qap5aO4iDM';
  for (const url of [id, 'youtu.be/' + id, 'https://music.youtube.com/watch?v=' + id,
    'https://youtube.com/shorts/' + id, 'https://youtube.com/live/' + id,
    'https://www.youtube-nocookie.com/embed/' + id]) assert.equal(videoIdFrom(url), id);
  assert.equal(videoIdFrom('https://youtube.com.example/watch?v=' + id), null);
  assert.equal(videoIdFrom('https://youtube.com@evil.example/v/' + id), null);
  assert.equal(songFromVideo(0, 1.25), -1.25);
  assert.equal(videoFromSong(-1.25, 1.25), 0);
  assert.equal(nearestRate(.89, [.25, .5, .75, 1, 1.5]), 1);
});
