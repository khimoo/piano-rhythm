import { PianoAudio } from './audio.mjs';
import { Input, MidiInput, OCTAVE_RANGE, editable, pcPitch } from './input.mjs';
import { GRADE } from './judge.mjs';
import { Practice, PREROLL } from './practice.mjs';
import { pitchName, Roll } from './renderer.mjs';
import { locate, lowerBound } from './timeline.mjs';
import { videoIdFrom } from './video-time.mjs';
import { VideoSync } from './youtube.mjs';

const $ = id => document.getElementById(id);
const stateNames = { stopped: '停止中', playing: '演奏中', waiting: '入力待ち', paused: '一時停止' };
const handName = { R: '右手', L: '左手' };
const storeKey = id => 'piano-rhythm:youtube:' + id;
const ratePercent = rate => Math.round(100 * rate) + '%';
const isoTime = value => {
  const time = Math.floor(Math.abs(value));
  return (value < -.001 ? '−' : '') + Math.floor(time / 60) + ':' + String(time % 60).padStart(2, '0');
};
const text = (node, value) => {
  if (node.textContent !== value) node.textContent = value;
};

const ui = Object.fromEntries([
  'charts', 'download', 'library-status', 'import-button', 'file-input', 'track-title', 'track-detail',
  'measure-readout', 'transport-state', 'chord', 'feedback', 'accuracy', 'combo', 'best-combo',
  'log', 'log-count', 'log-placeholder', 'octave-down', 'octave-up', 'octave-value',
  'video-panel', 'video-form', 'video-url', 'video-status', 'video-frame', 'offset', 'play', 'stop',
  'play-icon', 'play-label', 'position', 'duration', 'seek', 'speed', 'speed-value',
  'loop-enabled', 'loop-start', 'loop-end', 'wait-mode', 'accompany', 'synth', 'metronome',
].map(id => [id, $(id)]));
const counts = Object.fromEntries(GRADE.map(grade => [grade, $(grade.toLowerCase())]));

let game;
let chartRequest = 0;
let octave = 0;
let feedbackUntil = 0;
let scoreRevision = -1;
let logEvents = null;
let logAt = 0;
let videoLink = null;
let loadedVideoPanel = false;
let requestedRate = 1;

const audio = new PianoAudio();
const roll = new Roll($('roll'), (pointerId, pitch, atMs) => {
  const source = 'pointer:' + pointerId;
  if (pitch === null) {
    input.up(source, atMs);
  } else {
    audio.resume();
    input.down(source, pitch, 86, atMs);
  }
});

const input = new Input({
  press: (event, source) => {
    const result = game?.press(event);
    audio.press(event, source);
    if (result) feedback(result, performance.now());
  },
  release: (event, source, last) => {
    if (last) game?.release(event);
    audio.release(source);
  },
});

new MidiInput(input, $('midi-device'), $('midi-status'), $('midi-connect'));
$('midi-connect').addEventListener('click', () => audio.resume());

const video = new VideoSync(ui['video-frame'], {
  status: (message, error = false) => {
    text(ui['video-status'], message);
    ui['video-status'].dataset.error = error;
  },
  rate: rate => {
    if (!game) return;
    const actual = video.snap(rate);
    game.setRate(actual, performance.now());
    updateRate(actual);
  },
  external: (playing, position, now) => {
    if (!game) return;
    if (playing && game.transport.state === 'waiting') return;
    const distance = Math.abs(position - game.position(now));
    if (playing) {
      if (distance > .18) game.seek(position, now);
      game.play(now);
      video.adopted(game.epoch);
    } else {
      if (distance > .38 && game.transport.state === 'playing') game.seek(position, now);
      game.pause(now);
      video.adopted(game.epoch);
    }
  },
  align: (position, now, jump) => {
    if (!game) return;
    if (jump) {
      game.seek(position, now);
      video.adopted(game.epoch);
    } else {
      const at = game.position(now);
      const correction = Math.min(.025, Math.max(-.025, (position - at) * .18));
      game.transport.anchorAt(at + correction, now);
    }
  },
});

async function request(path, init) {
  const reply = await fetch(path, init);
  const data = await reply.json();
  if (!reply.ok) throw new Error(data.error || '譜面を読み込めませんでした。');
  return data;
}

function libraryStatus(status, error = false) {
  text(ui['library-status'], status);
  ui['library-status'].title = status;
  ui['library-status'].dataset.error = error;
}

async function listCharts(selected) {
  const { charts } = await request('/api/charts');
  const groups = [['preset', '練習曲'], ['imported', '読み込んだ譜面']];
  ui.charts.replaceChildren(...groups.flatMap(([source, label]) => {
    const entries = charts.filter(chart => chart.source === source);
    if (!entries.length) return [];
    const group = document.createElement('optgroup');
    group.label = label;
    for (const chart of entries) group.append(new Option(chart.title, chart.id));
    return [group];
  }));
  if (selected) ui.charts.value = selected;
  return ui.charts.value;
}

async function loadChart(id) {
  const serial = ++chartRequest;
  try {
    const chart = await request('/api/charts/' + encodeURIComponent(id));
    if (serial === chartRequest) installChart(chart);
  } catch (error) {
    if (serial === chartRequest) libraryStatus(error.message, true);
  }
}

async function importFile(file) {
  if (!file) return;
  libraryStatus('譜面を変換中…');
  try {
    const { chart } = await request('/api/convert?name=' + encodeURIComponent(file.name),
      { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
    chartRequest++;
    installChart(chart);
    await listCharts(chart.id);
  } catch (error) {
    libraryStatus(error.message, true);
  }
}

function installChart(chart) {
  input.clear();
  game = new Practice(chart, performance.now());
  game.setRate(requestedRate, performance.now());
  game.setWait(ui['wait-mode'].checked, performance.now());
  game.judge.hand = document.querySelector('input[name=hand]:checked').value;
  roll.setChart(chart);
  feedbackUntil = 0;
  scoreRevision = -1;
  text(ui['track-title'], chart.title);
  ui['track-title'].title = chart.title;
  libraryStatus(chart.warnings.join(' '));
  ui.download.href = '/api/charts/' + encodeURIComponent(chart.id) + '/midi';
  ui.download.hidden = false;
  text(ui.duration, isoTime(chart.duration));
  ui.seek.max = chart.duration;
  ui.seek.min = -PREROLL;
  for (const name of ['loop-start', 'loop-end']) {
    ui[name].replaceChildren(...chart.bars.map((bar, index) => new Option(String(bar.number), index)));
  }
  ui['loop-start'].selectedIndex = 0;
  ui['loop-end'].selectedIndex = chart.bars.length - 1;
  setLoop();
  try {
    videoLink = JSON.parse(localStorage.getItem(storeKey(chart.id))) ?? chart.youtube;
  } catch {
    videoLink = chart.youtube;
  }
  ui['video-url'].value = videoLink?.videoId ? 'https://youtu.be/' + videoLink.videoId : '';
  ui.offset.value = (videoLink?.offsetSec ?? 0).toFixed(2);
  if (ui['video-panel'].open) {
    loadedVideoPanel = true;
    video.load(videoLink?.videoId, videoLink?.offsetSec ?? 0);
  } else {
    loadedVideoPanel = false;
    video.load(null, 0);
  }
  updateRate(game.transport.rate);
}

function setLoop(changed) {
  if (!game) return;
  const start = ui['loop-start'];
  const end = ui['loop-end'];
  const enabled = ui['loop-enabled'].checked;
  start.disabled = end.disabled = !enabled;
  if (!enabled) {
    game.setLoop(null, performance.now());
    return;
  }
  if (Number(start.value) > Number(end.value)) {
    if (changed === end) start.value = end.value;
    else end.value = start.value;
  }
  const bars = game.chart.bars;
  game.setLoop({ start: bars[Number(start.value)].start, end: bars[Number(end.value)].end }, performance.now());
}

function togglePlay() {
  if (!game) return;
  audio.resume();
  game.toggle(performance.now());
}

function updateRate(rate) {
  const percent = Math.round(100 * rate);
  ui.speed.value = percent;
  text(ui['speed-value'], ratePercent(rate));
  ui['speed-value'].title = rate !== requestedRate && video.ready
    ? '動画が対応している速度 ' + ratePercent(rate) + ' に調整しました。' : '';
  if (ui['speed-value'].title) text(ui['video-status'], ui['speed-value'].title);
}

function saveVideo() {
  try {
    localStorage.setItem(storeKey(game.chart.id), JSON.stringify(videoLink));
  } catch {
    text(ui['video-status'], '動画設定を保存できませんでした。');
  }
}

function applyOffset(value) {
  if (!game || !Number.isFinite(value)) return;
  const offsetSec = Math.round(value * 100) / 100;
  ui.offset.value = offsetSec.toFixed(2);
  videoLink = { videoId: videoLink?.videoId ?? '', offsetSec };
  video.setOffset(offsetSec);
  saveVideo();
}

function changeOctave(amount) {
  octave = Math.max(OCTAVE_RANGE[0], Math.min(OCTAVE_RANGE[1], octave + amount));
  text(ui['octave-value'], (octave > 0 ? '+' : '') + octave + ' oct');
  ui['octave-down'].disabled = octave === OCTAVE_RANGE[0];
  ui['octave-up'].disabled = octave === OCTAVE_RANGE[1];
  roll.setOctave(octave);
}

function feedback(event, now) {
  roll.flash(event, now);
  text(ui.feedback, event.grade);
  ui.feedback.dataset.grade = event.grade;
  feedbackUntil = now + 480;
}

function updateScore() {
  const judge = game.judge;
  if (judge.revision === scoreRevision) return;
  scoreRevision = judge.revision;
  const stats = judge.stats;
  for (const grade of GRADE) text(counts[grade], String(stats.counts[grade]));
  text(ui.accuracy, stats.accuracy === null ? '—' : (stats.accuracy * 100).toFixed(1) + '%');
  text(ui.combo, String(stats.combo));
  text(ui['best-combo'], '最高 ' + stats.bestCombo);
  if (logEvents !== judge.events) {
    logEvents = judge.events;
    logAt = 0;
    ui.log.replaceChildren();
  }
  const fragment = document.createDocumentFragment();
  while (logAt < logEvents.length) {
    const event = logEvents[logAt++];
    if (!['MISS', 'WRONG'].includes(event.grade)) continue;
    const time = locate(game.chart.bars, event.time);
    const row = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const label = document.createElement('span');
    label.textContent = '小節 ' + time.bar + ' 拍 ' + time.beat + ' ・ ' + pitchName(event.pitch) + ' ・ ' + handName[event.hand];
    const grade = document.createElement('span');
    grade.textContent = event.grade;
    grade.dataset.grade = event.grade;
    button.append(label, grade);
    button.addEventListener('click', () => game.seek(Math.max(0, event.time - .6), performance.now()));
    row.append(button);
    fragment.prepend(row);
  }
  ui.log.prepend(fragment);
  const total = stats.counts.MISS + stats.counts.WRONG;
  ui['log-placeholder'].hidden = total !== 0;
  text(ui['log-count'], total + ' 件');
}

ui.charts.addEventListener('change', () => loadChart(ui.charts.value));
ui['import-button'].addEventListener('click', () => ui['file-input'].click());
ui['file-input'].addEventListener('change', () => {
  importFile(ui['file-input'].files[0]);
  ui['file-input'].value = '';
});
window.addEventListener('dragover', event => {
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
  document.body.classList.add('dragging');
});
window.addEventListener('dragleave', event => {
  if (!event.relatedTarget) document.body.classList.remove('dragging');
});
window.addEventListener('drop', event => {
  if (!event.dataTransfer?.files.length) return;
  event.preventDefault();
  document.body.classList.remove('dragging');
  importFile(event.dataTransfer.files[0]);
});

ui.play.addEventListener('click', togglePlay);
ui.stop.addEventListener('click', () => game?.stop(performance.now()));
ui.seek.addEventListener('input', () => game?.seek(Number(ui.seek.value), performance.now()));
ui.speed.addEventListener('input', () => {
  requestedRate = Number(ui.speed.value) / 100;
  const actual = video.snap(requestedRate);
  game?.setRate(actual, performance.now());
  updateRate(actual);
});
for (const name of ['loop-enabled', 'loop-start', 'loop-end']) {
  ui[name].addEventListener('change', event => setLoop(event.currentTarget));
}
ui['wait-mode'].addEventListener('change', () => game?.setWait(ui['wait-mode'].checked, performance.now()));
document.querySelectorAll('input[name=hand]').forEach(button => button.addEventListener('change', () => {
  game?.setHand(button.value, performance.now());
  ui.accompany.disabled = button.value === 'both';
}));
ui.accompany.addEventListener('change', () => {
  audio.resume();
  audio.accompany = ui.accompany.checked;
});
ui.synth.addEventListener('change', () => {
  audio.resume();
  audio.enabled = ui.synth.checked;
  if (!audio.enabled) audio.silencePiano();
});
ui.metronome.addEventListener('change', () => {
  audio.resume();
  audio.metronome = ui.metronome.checked;
});

ui['octave-down'].addEventListener('click', () => changeOctave(-1));
ui['octave-up'].addEventListener('click', () => changeOctave(1));
window.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || editable(event.target)) return;
  const key = event.key;
  if (key === ' ' || key === '[' || key === ']') {
    if (key === ' ' && event.target instanceof Element && event.target.closest('button, a, input, summary')) return;
    event.preventDefault();
    if (event.repeat) return;
    if (key === ' ') togglePlay();
    else changeOctave(key === '[' ? -1 : 1);
    return;
  }
  const pitch = pcPitch(key, octave);
  if (pitch === null || event.repeat) return;
  event.preventDefault();
  audio.resume();
  input.down('pc:' + event.code, pitch, 88, event.timeStamp);
});
// A control left focused after a pointer action would swallow Space and the note keys.
window.addEventListener('pointerup', () => setTimeout(() => {
  const focused = document.activeElement;
  if (!editable(focused) && focused?.closest('button, a, input, summary')) focused.blur();
}));
for (const select of document.querySelectorAll('select')) select.addEventListener('change', () => select.blur());
window.addEventListener('keyup', event => input.up('pc:' + event.code, event.timeStamp));

ui['video-panel'].addEventListener('toggle', () => {
  if (ui['video-panel'].open && !loadedVideoPanel) {
    loadedVideoPanel = true;
    if (videoLink?.videoId) video.load(videoLink.videoId, videoLink.offsetSec);
  }
});
ui['video-form'].addEventListener('submit', event => {
  event.preventDefault();
  if (!game) return;
  const url = ui['video-url'].value.trim();
  const id = videoIdFrom(url);
  if (url && !id) {
    text(ui['video-status'], 'YouTube の動画 URL または動画 ID を入力してください。');
    ui['video-status'].dataset.error = true;
    return;
  }
  audio.resume();
  videoLink = { videoId: id ?? '', offsetSec: Number(ui.offset.value) || 0 };
  saveVideo();
  loadedVideoPanel = true;
  video.load(id, videoLink.offsetSec);
  if (!id) {
    game.setRate(requestedRate, performance.now());
    updateRate(requestedRate);
  }
});
ui.offset.addEventListener('change', () => applyOffset(ui.offset.valueAsNumber));
for (const button of document.querySelectorAll('[data-offset]')) {
  button.addEventListener('click', () => applyOffset((Number(ui.offset.value) || 0) + Number(button.dataset.offset)));
}

function frame(now) {
  if (game) {
    game.advance(now);
    video.drive(game, now);
    audio.schedule(game, now);
    roll.draw(game, now);
    const position = game.position(now);
    const state = game.transport.state;
    const active = state === 'playing' || state === 'waiting';
    const time = locate(game.chart.bars, position);
    const tempoIndex = lowerBound(game.chart.tempos, position + 1e-7, item => item.time) - 1;
    const tempo = game.chart.tempos[Math.max(0, tempoIndex)]?.bpm;
    const chordIndex = lowerBound(game.chart.chords, position + 1e-7, item => item.time) - 1;
    const chord = game.chart.chords[chordIndex]?.symbol;
    ui.chord.hidden = !chord;
    if (chord) text(ui.chord, chord);
    ui.feedback.hidden = now > feedbackUntil;
    if (ui['transport-state'].dataset.state !== state) ui['transport-state'].dataset.state = state;
    text(ui['transport-state'], stateNames[state]);
    text(ui['measure-readout'], '小節 ' + time.bar + ' / 拍 ' + time.beat);
    text(ui['track-detail'], [game.chart.composer, tempo ? Math.round(tempo) + ' BPM' : '',
      game.chart.bars.length + ' 小節'].filter(Boolean).join(' · '));
    text(ui['play-label'], active ? '一時停止' : '再生');
    text(ui['play-icon'], active ? 'Ⅱ' : '▶');
    text(ui.position, isoTime(position));
    if (!ui.seek.matches(':active')) ui.seek.value = position;
    updateScore();
  }
  requestAnimationFrame(frame);
}

requestAnimationFrame(frame);
listCharts().then(loadChart).catch(error => libraryStatus(error.message, true));
