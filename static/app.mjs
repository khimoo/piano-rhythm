import { PianoAudio } from './audio.mjs';
import { Input, MidiInput, OCTAVE_RANGE, editable, pcPitch } from './input.mjs';
import { judgeOffset } from './judge.mjs';
import { Practice, PREROLL } from './practice.mjs';
import { Roll } from './renderer.mjs';

const $ = id => document.getElementById(id);
const offsetKey = 'piano-rhythm:judge-offset';
const signedMs = ms => (ms > 0 ? '+' : ms < 0 ? '−' : '±') + Math.abs(ms) + ' ms';
const rateLabel = rate => rate.toFixed(2) + 'x';
const text = (node, value) => {
  if (node.textContent !== value) node.textContent = value;
};

const ui = Object.fromEntries([
  'charts', 'library-status', 'import-button', 'file-input', 'restart', 'play', 'play-icon', 'play-label',
  'speed', 'speed-value', 'loop-enabled', 'loop-start', 'loop-end', 'retry-mistake-bar', 'backward-chain',
  'backward-label', 'pass-rate', 'wait-mode', 'guide-sound', 'accompany', 'synth', 'metronome',
  'judge-offset', 'judge-offset-value', 'settings',
].map(id => [id, $(id)]));

let game;
let chartRequest = 0;
let octave = 0;
let requestedRate = 1;
let inputOffsetMs = 0;

const audio = new PianoAudio();
audio.guide = ui['guide-sound'].checked;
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
    if (result) roll.flash(result, performance.now());
  },
  release: (event, source, last) => {
    if (last) game?.release(event);
    audio.release(source);
  },
});

new MidiInput(input, $('midi-device'), $('midi-status'), $('midi-connect'));
$('midi-connect').addEventListener('click', () => audio.resume());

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
  game.setRetryMistakeBar(ui['retry-mistake-bar'].checked, performance.now());
  game.setPassRate(Number(ui['pass-rate'].value) / 100, performance.now());
  game.judge.hand = document.querySelector('input[name=hand]:checked').value;
  game.inputOffsetMs = inputOffsetMs;
  roll.setChart(chart);
  libraryStatus(chart.warnings.join(' '));
  for (const name of ['loop-start', 'loop-end']) {
    ui[name].replaceChildren(...chart.bars.map((bar, index) => new Option(String(bar.number), index)));
  }
  ui['loop-start'].selectedIndex = 0;
  ui['loop-end'].selectedIndex = chart.bars.length - 1;
  setLoop();
  if (ui['backward-chain'].checked) game.setBackwardChain(true, performance.now());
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
  if (ui['backward-chain'].checked) {
    ui['backward-chain'].checked = false;
    game.setBackwardChain(false, performance.now());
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

function restart() {
  if (!game) return;
  game.seek(game.restartPosition(), performance.now());
}

function setInputOffset(value, save) {
  inputOffsetMs = judgeOffset(value);
  ui['judge-offset'].value = inputOffsetMs;
  text(ui['judge-offset-value'], signedMs(inputOffsetMs));
  if (game) game.inputOffsetMs = inputOffsetMs;
  if (!save) return;
  try {
    localStorage.setItem(offsetKey, String(inputOffsetMs));
  } catch {}
}

function changeOctave(amount) {
  octave = Math.max(OCTAVE_RANGE[0], Math.min(OCTAVE_RANGE[1], octave + amount));
  roll.setOctave(octave);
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
ui.restart.addEventListener('click', restart);
ui.settings.addEventListener('beforetoggle', event => {
  if (event.newState === 'open') ui.settings.style.top = ui.settings.previousElementSibling.getBoundingClientRect().bottom + 4 + 'px';
});
ui.speed.addEventListener('input', () => {
  requestedRate = Number(ui.speed.value) / 100;
  game?.setRate(requestedRate, performance.now());
  text(ui['speed-value'], rateLabel(requestedRate));
});
for (const name of ['loop-enabled', 'loop-start', 'loop-end']) {
  ui[name].addEventListener('change', event => setLoop(event.currentTarget));
}
ui['retry-mistake-bar'].addEventListener('change', () => game?.setRetryMistakeBar(ui['retry-mistake-bar'].checked, performance.now()));
ui['backward-chain'].addEventListener('change', () => {
  if (ui['backward-chain'].checked && ui['loop-enabled'].checked) {
    ui['loop-enabled'].checked = false;
    setLoop();
  }
  game?.setBackwardChain(ui['backward-chain'].checked, performance.now());
});
ui['pass-rate'].addEventListener('change', () => game?.setPassRate(Number(ui['pass-rate'].value) / 100, performance.now()));
ui['wait-mode'].addEventListener('change', () => game?.setWait(ui['wait-mode'].checked, performance.now()));
document.querySelectorAll('input[name=hand]').forEach(button => button.addEventListener('change', () => {
  game?.setHand(button.value, performance.now());
  ui.accompany.disabled = button.value === 'both';
}));
ui['guide-sound'].addEventListener('change', () => {
  audio.resume();
  audio.guide = ui['guide-sound'].checked;
});
ui.accompany.addEventListener('change', () => {
  audio.resume();
  audio.accompany = ui.accompany.checked;
});
ui.synth.addEventListener('change', () => {
  audio.resume();
  audio.ownSound = ui.synth.checked;
  if (!audio.ownSound) audio.silencePiano();
});
ui.metronome.addEventListener('change', () => {
  audio.resume();
  audio.metronome = ui.metronome.checked;
});

ui['judge-offset'].addEventListener('input', () => setInputOffset(ui['judge-offset'].value, true));
try {
  setInputOffset(localStorage.getItem(offsetKey) ?? 0, false);
} catch {
  setInputOffset(0, false);
}

window.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || editable(event.target)) return;
  const key = event.key;
  // Plain R is a note key (F in the upper row), so restarting needs Shift.
  if (event.shiftKey && key.toLowerCase() === 'r') {
    event.preventDefault();
    if (!event.repeat) restart();
    return;
  }
  if (key === ' ' || key === '[' || key === ']') {
    if (key === ' ' && event.target instanceof Element && event.target.closest('button, a, input')) return;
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
  if (!editable(focused) && focused?.closest('button, a, input')) focused.blur();
}));
for (const select of document.querySelectorAll('select')) select.addEventListener('change', () => select.blur());
window.addEventListener('keyup', event => input.up('pc:' + event.code, event.timeStamp));

function frame(now) {
  if (game) {
    game.advance(now);
    audio.schedule(game, now);
    roll.draw(game, now);
    const active = ['playing', 'waiting'].includes(game.transport.state);
    text(ui['play-label'], active ? '一時停止' : '再生');
    text(ui['play-icon'], active ? 'Ⅱ' : '▶');
    if (game.backwardChain && game.chart.bars.length) {
      const from = game.chart.bars[game.backwardStartIndex].number;
      const to = game.chart.bars.at(-1).number;
      text(ui['backward-label'], `後ろから ${from}–${to}`);
    } else {
      text(ui['backward-label'], '後ろから');
    }
  }
  requestAnimationFrame(frame);
}

// The browser test seeks and reads the song position through this hook because the UI has no scrubber.
window.pianoRhythm = { get game() { return game; } };
requestAnimationFrame(frame);
listCharts().then(loadChart).catch(error => libraryStatus(error.message, true));
