import { PianoAudio } from './audio.mjs';
import { Input, MidiInput, OCTAVE_RANGE, editable, pcPitch } from './input.mjs';
import { judgeOffset } from './judge.mjs';
import { Practice, PREROLL } from './practice.mjs';
import { Roll } from './renderer.mjs';
import { TRANSPOSE_LIMIT, keyName } from './transpose.mjs';

const $ = id => document.getElementById(id);
const offsetKey = 'piano-rhythm:judge-offset';
const signed = value => (value > 0 ? '+' : value < 0 ? '−' : '±') + Math.abs(value);
const signedMs = ms => signed(ms) + ' ms';
const rateLabel = rate => rate.toFixed(2) + 'x';
const text = (node, value) => {
  if (node.textContent !== value) node.textContent = value;
};

const ui = Object.fromEntries([
  'charts', 'library-status', 'import-button', 'file-input', 'restart', 'play', 'play-icon', 'play-label',
  'speed', 'speed-value', 'loop-enabled', 'loop-start', 'loop-end', 'retry-mistake-bar', 'backward-chain',
  'backward-label', 'pass-rate', 'wait-mode', 'guide-sound', 'accompany', 'synth', 'metronome',
  'judge-offset', 'judge-offset-value', 'settings', 'open-song', 'bookmarks', 'bookmark-save', 'bookmark-delete',
  'transpose-down', 'transpose-reset', 'transpose-up',
].map(id => [id, $(id)]));

let game;
let chartRequest = 0;
let importRequest = 0;
let pollTimer;
let song;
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

const songPath = slug => '/api/songs/' + encodeURIComponent(slug);

function listCharts(charts, selected) {
  ui.charts.disabled = !charts.length;
  ui.charts.replaceChildren(...charts.length
    ? charts.map(chart => new Option(chart.title, chart.id))
    : [new Option('曲がありません', '')]);
  if (selected && charts.some(chart => chart.id === selected)) ui.charts.value = selected;
  return ui.charts.value;
}

function chartStatus(error) {
  libraryStatus(error || game?.chart.warnings.join(' ') || '', Boolean(error));
}

async function loadChart(slug, imported) {
  const serial = ++chartRequest;
  const path = songPath(slug);
  clearTimeout(pollTimer);
  song = undefined;
  showBookmarks();
  ui['open-song'].disabled = false;
  try {
    const entry = imported ?? await request(path);
    if (serial === chartRequest) installSong(path, entry);
  } catch (error) {
    if (serial === chartRequest) chartStatus(error.message);
  } finally {
    if (serial === chartRequest) pollTimer = setTimeout(() => pollSong(path, serial), 1000);
  }
}

async function pollSong(path, serial) {
  try {
    const current = await request(path + '/revision');
    if (serial !== chartRequest) return;
    if (current.revision !== song?.revision) {
      const entry = await request(path);
      if (serial === chartRequest) installSong(path, entry, Boolean(song));
    } else if (current.error !== song.error) {
      song.error = current.error;
      chartStatus(current.error);
    }
  } catch (error) {
    if (serial === chartRequest) {
      if (song) song.error = error.message;
      chartStatus(error.message);
    }
  } finally {
    if (serial === chartRequest) pollTimer = setTimeout(() => pollSong(path, serial), 1000);
  }
}

async function importFile(file) {
  if (!file) return;
  const serial = ++importRequest;
  const selection = chartRequest;
  libraryStatus('譜面を変換中…');
  try {
    const entry = await request('/api/songs?name=' + encodeURIComponent(file.name),
      { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } });
    const { charts } = await request('/api/charts');
    if (serial !== importRequest) return;
    if (selection === chartRequest) {
      const selected = listCharts(charts, entry.chart.id);
      await loadChart(selected, entry);
    } else {
      listCharts(charts, ui.charts.value);
    }
  } catch (error) {
    if (serial === importRequest && selection === chartRequest) libraryStatus(error.message, true);
  }
}

const anchorFor = bar => ({ measure: bar.measure, pass: bar.pass });
const sameAnchor = (a, b) => a.measure === b.measure && a.pass === b.pass;

function anchorIndex(bars, anchor) {
  const exact = bars.findIndex(bar => sameAnchor(bar, anchor));
  if (exact !== -1) return exact;
  const same = bars.findIndex(bar => bar.measure === anchor.measure);
  if (same !== -1) return same;
  let nearest = -1;
  for (const [index, bar] of bars.entries()) {
    if (bar.measure > anchor.measure && (nearest === -1 || bar.measure < bars[nearest].measure)) nearest = index;
  }
  return nearest === -1 ? bars.length - 1 : nearest;
}

function loopAnchors() {
  const bars = game.chart.bars;
  return { a: anchorFor(bars[ui['loop-start'].selectedIndex]), b: anchorFor(bars[ui['loop-end'].selectedIndex]) };
}

function setLoopAnchors(range) {
  const a = anchorIndex(game.chart.bars, range.a);
  const b = anchorIndex(game.chart.bars, range.b);
  ui['loop-start'].selectedIndex = Math.min(a, b);
  ui['loop-end'].selectedIndex = Math.max(a, b);
}

const bookmarkIndex = () => ui.bookmarks.selectedIndex - 1;

function updateBookmarkControls() {
  const available = Boolean(song && !song.saving);
  ui.bookmarks.disabled = !available || !song.bookmarks.length;
  ui['bookmark-save'].disabled = !available || !ui['loop-enabled'].checked;
  ui['bookmark-delete'].disabled = !available || bookmarkIndex() < 0;
}

function showBookmarks(index = -1) {
  ui.bookmarks.replaceChildren(new Option('ブックマーク', ''),
    ...(song?.bookmarks ?? []).map((item, i) => new Option(item.name, i)));
  ui.bookmarks.selectedIndex = index + 1;
  updateBookmarkControls();
}

async function storeBookmarks(bookmarks, index) {
  const active = song;
  active.saving = true;
  updateBookmarkControls();
  try {
    const result = await request(active.path + '/bookmarks', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: active.revision, bookmarks }),
    });
    if (song === active) {
      song.bookmarks = result.bookmarks;
      showBookmarks(index);
      chartStatus(result.error);
    }
  } catch (error) {
    if (song === active) libraryStatus(error.message, true);
  } finally {
    active.saving = false;
    updateBookmarkControls();
  }
}

function installSong(path, entry, reload = false) {
  const now = performance.now();
  const selected = bookmarkIndex();
  const selectedBookmark = reload ? song.bookmarks[selected] : undefined;
  const bookmark = selectedBookmark && entry.bookmarks[selected]?.name === selectedBookmark.name
    ? entry.bookmarks[selected] : undefined;
  const resume = reload ? { position: game.position(now), state: game.transport.state, range: bookmark ?? loopAnchors(),
    semitones: game.transpose.semitones } : null;
  song = { path, revision: entry.revision, bookmarks: entry.bookmarks, error: entry.error, saving: false };
  if (ui.charts.selectedOptions[0]) text(ui.charts.selectedOptions[0], entry.chart.title);
  installChart(entry.chart, resume, now);
  chartStatus(entry.error);
  showBookmarks(bookmark ? selected : -1);
}

function installChart(chart, resume, now = performance.now()) {
  input.clear();
  game = new Practice(chart, now, resume?.semitones);
  game.setRate(requestedRate, now);
  game.setWait(ui['wait-mode'].checked, now);
  game.setRetryMistakeBar(ui['retry-mistake-bar'].checked, now);
  game.setPassRate(Number(ui['pass-rate'].value) / 100, now);
  game.judge.hand = document.querySelector('input[name=hand]:checked').value;
  game.inputOffsetMs = inputOffsetMs;
  showTranspose();
  chartStatus();
  for (const name of ['loop-start', 'loop-end']) {
    ui[name].replaceChildren(...chart.bars.map((bar, index) => new Option(String(bar.number), index)));
  }
  ui['loop-start'].selectedIndex = 0;
  ui['loop-end'].selectedIndex = chart.bars.length - 1;
  if (resume) setLoopAnchors(resume.range);
  setLoop();
  if (ui['backward-chain'].checked) game.setBackwardChain(true, now);
  if (resume) {
    game.seek(Math.max(-PREROLL, resume.position), now);
    const state = resume.position >= chart.duration ? 'paused' : resume.state;
    game.transport.move(state === 'waiting' ? 'playing' : state, now);
    game.advance(now);
  }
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

function showTranspose() {
  const { semitones } = game.transpose;
  const from = keyName(game.source.keys[0]);
  const to = keyName(game.chart.keys[0]);
  text(ui['transpose-reset'], `${signed(semitones)} ${to}`);
  ui['transpose-reset'].title = semitones ? `移調 ${from} → ${to}（クリックで原調に戻す）` : `原調 ${from}`;
  ui['transpose-reset'].disabled = !semitones;
  ui['transpose-down'].disabled = semitones <= -TRANSPOSE_LIMIT;
  ui['transpose-up'].disabled = semitones >= TRANSPOSE_LIMIT;
}

function transpose(semitones) {
  if (!game) return;
  game.setTranspose(semitones, performance.now());
  showTranspose();
  chartStatus(song?.error);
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
ui['open-song'].addEventListener('click', async () => {
  const serial = chartRequest;
  try {
    await request(songPath(ui.charts.value) + '/open', { method: 'POST' });
  } catch (error) {
    if (serial === chartRequest) libraryStatus(error.message, true);
  }
});
ui.bookmarks.addEventListener('change', () => {
  const item = song.bookmarks[bookmarkIndex()];
  if (item) {
    setLoopAnchors(item);
    ui['loop-enabled'].checked = true;
    setLoop();
  }
  updateBookmarkControls();
});
ui['bookmark-save'].addEventListener('click', () => {
  const range = loopAnchors();
  const bookmarks = song.bookmarks;
  const index = bookmarks.findIndex(item => sameAnchor(item.a, range.a) && sameAnchor(item.b, range.b));
  const a = ui['loop-start'].selectedOptions[0].textContent;
  const b = ui['loop-end'].selectedOptions[0].textContent;
  const name = a === b ? `小節 ${a}` : `小節 ${a}–${b}`;
  if (index < 0) storeBookmarks([...bookmarks, { name, ...range }], bookmarks.length);
  else storeBookmarks(bookmarks, index);
});
ui['bookmark-delete'].addEventListener('click', () => {
  const index = bookmarkIndex();
  storeBookmarks(song.bookmarks.filter((_, i) => i !== index), -1);
});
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
ui['transpose-down'].addEventListener('click', () => transpose(game.transpose.semitones - 1));
ui['transpose-up'].addEventListener('click', () => transpose(game.transpose.semitones + 1));
ui['transpose-reset'].addEventListener('click', () => transpose(0));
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
  ui[name].addEventListener('change', event => {
    if (name !== 'loop-enabled') ui.bookmarks.selectedIndex = 0;
    setLoop(event.currentTarget);
    updateBookmarkControls();
  });
}
ui['retry-mistake-bar'].addEventListener('change', () => game?.setRetryMistakeBar(ui['retry-mistake-bar'].checked, performance.now()));
ui['backward-chain'].addEventListener('change', () => {
  if (ui['backward-chain'].checked && ui['loop-enabled'].checked) {
    ui['loop-enabled'].checked = false;
    setLoop();
    updateBookmarkControls();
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
  roll.draw(game, now);
  requestAnimationFrame(frame);
}

// The browser test seeks and reads the song position through this hook because the UI has no scrubber.
window.pianoRhythm = { get game() { return game; } };
requestAnimationFrame(frame);
request('/api/charts').then(({ charts }) => {
  const slug = listCharts(charts);
  if (slug) loadChart(slug);
  else libraryStatus('曲がありません。「＋ 開く」かドロップで MuseScore の譜面（.mscz / .mxl / .musicxml）を追加してください。');
}).catch(error => libraryStatus(error.message, true));
