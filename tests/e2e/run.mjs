import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { installStubs } from './browser-stubs.mjs';

const root = new URL('../../', import.meta.url);
const screenshot = resolve(process.argv[2] || join(tmpdir(), 'piano-rhythm-play.png'));
const profile = await mkdtemp(join(tmpdir(), 'piano-rhythm-chrome-'));
const children = [];
const errors = [];
const sandbox = await mkdtemp(join(tmpdir(), 'piano-rhythm-e2e-'));
const songs = join(sandbox, 'songs');
const fixture = name => new URL('tests/data/' + name, root);
let socket;

async function until(check, label, time = 5000) {
  const end = Date.now() + time;
  let lastError;
  do {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await delay(20);
  } while (Date.now() < end);
  throw new Error('待機がタイムアウトしました: ' + label, { cause: lastError });
}

async function freePort() {
  const probe = createServer();
  await new Promise((ready, fail) => probe.once('error', fail).listen(0, '127.0.0.1', ready));
  const port = probe.address().port;
  await new Promise(ready => probe.close(ready));
  return port;
}

function launch(command, args, env = process.env) {
  const proc = spawn(command, args, { cwd: root, env, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  const record = { proc, error: '', done: false };
  proc.stderr.on('data', chunk => { record.error = (record.error + chunk).slice(-8000); });
  proc.on('error', error => { record.error += error.message; });
  record.exit = new Promise(ready => proc.on('close', () => { record.done = true; ready(); }));
  children.push(record);
  return record;
}

async function stop({ proc, done, exit }) {
  if (!proc.pid || done) return;
  try { process.kill(-proc.pid, 'SIGTERM'); } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  await Promise.race([exit, delay(1250, undefined, { ref: false })]);
  if (proc.exitCode !== null || proc.signalCode) return;
  try { process.kill(-proc.pid, 'SIGKILL'); } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  await exit;
}

async function connect(port) {
  const pages = await fetch('http://127.0.0.1:' + port + '/json/list').then(reply => reply.json());
  socket = new WebSocket(pages.find(info => info.type === 'page').webSocketDebuggerUrl);
  await new Promise((ready, fail) => {
    socket.addEventListener('open', ready, { once: true });
    socket.addEventListener('error', fail, { once: true });
  });
  const pending = new Map();
  let id = 0;
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data);
    if (message.id) {
      const request = pending.get(message.id);
      if (!request) return;
      const { resolve, reject, timer } = request;
      clearTimeout(timer);
      pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
    }
    if (message.method === 'Runtime.exceptionThrown') errors.push(JSON.stringify(message.params.exceptionDetails));
    if (message.method === 'Runtime.consoleAPICalled' && ['error', 'assert'].includes(message.params.type)) {
      errors.push(JSON.stringify(message.params.args));
    }
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      errors.push(message.params.entry.text);
    }
  });
  return (method, params = {}) => new Promise((resolve, reject) => {
    const requestId = ++id;
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(new Error('Chrome DevTools timed out: ' + method));
    }, 6000);
    pending.set(requestId, { resolve, reject, timer });
    socket.send(JSON.stringify({ id: requestId, method, params }));
  });
}

const verify = async (message, check) => {
  await check();
  console.log('OK ' + message);
};

let success = false;
try {
  const port = await freePort();
  const url = 'http://127.0.0.1:' + port;
  launch('./piano-rhythm', ['--no-browser', '--port', String(port)],
    { ...process.env, PIANO_RHYTHM_SONGS: songs, XDG_CACHE_HOME: join(sandbox, 'cache') });
  await until(async () => (await fetch(url + '/api/health')).ok, 'サーバー起動');
  launch(process.env.CHROME || 'google-chrome-stable', [
    '--headless=new', '--user-data-dir=' + profile, '--remote-debugging-port=0',
    '--disable-background-networking', '--disable-dev-shm-usage', '--disable-breakpad',
    '--disable-crash-reporter', '--no-first-run', '--no-default-browser-check', '--password-store=basic', '--use-mock-keychain', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required', 'about:blank',
  ]);
  let debugPort;
  await until(async () => {
    debugPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    return debugPort;
  }, 'Chrome DevTools', 12000);
  const cdp = await connect(debugPort);
  await Promise.all(['Page.enable', 'Runtime.enable', 'Log.enable'].map(method => cdp(method)));
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  const browserHelpers = function () {
    window.byId = id => document.getElementById(id);
    window.set = (id, value, type = 'input') => {
      const el = byId(id);
      el.value = String(value);
      el.dispatchEvent(new Event(type, { bubbles: true }));
    };
    window.checked = (id, value) => {
      const el = byId(id);
      if (el.checked !== value) el.click();
    };
    window.click = id => byId(id).click();
    window.state = () => pianoRhythm.game?.transport.state;
    window.pos = () => pianoRhythm.game.position(performance.now());
    window.seekTo = time => pianoRhythm.game.seek(time, performance.now());
    window.frames = () => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
    window.keyColor = pitch => {
      const canvas = byId('roll');
      const rect = canvas.getBoundingClientRect();
      const scale = canvas.width / rect.width;
      let whites = 0;
      for (let key = 21; key < pitch; key++) if (![1, 3, 6, 8, 10].includes(key % 12)) whites++;
      // Off-center: C keys draw their octave name (C3, C8) across the middle.
      const [r, g] = canvas.getContext('2d').getImageData(Math.round((whites + .2) * rect.width / 52 * scale),
        Math.round((rect.height - 12) * scale), 1, 1).data;
      return r > 200 && g < 160 ? 'wrong' : r < 160 && g > 180 ? 'lit' : r > 200 && g > 200 ? 'idle' : 'blank';
    };
    window.pressAndLook = async pitch => {
      midi.send(pitch);
      await frames();
      const color = keyColor(pitch);
      midi.send(pitch, 0);
      return color;
    };
  };
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: '(' + installStubs + ')();(' + browserHelpers + ')();' });
  await cdp('Page.navigate', { url });
  async function run(expression) {
    const response = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true,
      userGesture: true });
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description || expression);
    return response.result.value;
  }
  const waitFor = (expression, time) => until(() => run(expression), expression, time);
  const keyboard = async (key, code, type = 'keyDown', autoRepeat = false) => {
    const windowsVirtualKeyCode = { Escape: 27, ' ': 32 }[key];
    await cdp('Input.dispatchKeyEvent', { type, key, code, autoRepeat, windowsVirtualKeyCode });
  };
  const loaded = "byId('charts').value === 'drop' && pianoRhythm.game?.chart.id === 'drop'";
  const drop = (name, bytes) => run(`(() => { const data = new DataTransfer();
    const bytes = Uint8Array.from(atob(${JSON.stringify(bytes.toString('base64'))}), ch => ch.charCodeAt(0));
    data.items.add(new File([bytes], ${JSON.stringify(name)}));
    dispatchEvent(new DragEvent('drop', { dataTransfer: data, cancelable: true, bubbles: true })); })()`);

  await verify('曲が 0 件でも 88 鍵を描き、曲選択・MuseScore で開く・ブックマークを無効にして追加方法を案内する', async () => {
    await waitFor("byId('library-status').textContent.startsWith('曲がありません。')");
    assert.equal(await run("byId('library-status').dataset.error"), 'false');
    assert.match(await run("byId('library-status').textContent"), /＋ 開く.*ドロップ/);
    assert.deepEqual(await run("[...byId('charts').options].map(option => option.textContent)"), ['曲がありません']);
    assert.equal(await run("byId('charts').disabled && byId('open-song').disabled"), true);
    assert.equal(await run("byId('bookmarks').disabled && byId('bookmark-save').disabled && byId('bookmark-delete').disabled"), true);
    assert.equal(await run('pianoRhythm.game'), undefined);
    await waitFor("keyColor(21) === 'idle' && keyColor(60) === 'idle' && keyColor(108) === 'idle'");
  });

  await verify('1280×800 は操作バーと鍵盤だけで、両手/右/左・繰り返し・後ろから・正誤率が上のバーにある', async () => {
    assert.equal(await run('document.documentElement.scrollHeight === 800'), true);
    assert.equal(await run("byId('roll').getBoundingClientRect().height > 800 * .9"), true);
    assert.equal(await run("document.querySelector('.bar').getBoundingClientRect().height < 50"), true);
    const visible = await run('document.body.innerText');
    for (const word of ['PERFECT', 'GREAT', 'GOOD', 'MISS', 'WRONG', 'コンボ', '正確さ', '音声遅延', 'base', 'ミスログ']) {
      assert.equal(visible.includes(word), false, word);
    }
    for (const id of ['accuracy', 'combo', 'audio-latency', 'log', 'perfect', 'miss', 'wrong', 'review']) {
      assert.equal(await run(`byId('${id}')`), null, id);
    }
    assert.deepEqual(await run("[...document.querySelectorAll('.bar button:not([hidden]), .bar select:not([hidden]), .bar input:not([hidden])')].map(el => el.id || el.value)"),
      ['charts', 'import-button', 'open-song', 'restart', 'play', 'speed', 'transpose-down', 'transpose-reset', 'transpose-up', 'both', 'R', 'L', 'wait-mode', 'retry-mistake-bar', 'backward-chain', 'pass-rate', 'midi-connect', 'settings-button']);
    assert.equal(await run("byId('speed-value').textContent"), '1.00x');
    assert.equal(await run("byId('file-input').accept"), '.mscz,.mxl,.musicxml');
    assert.equal(await run("byId('download')"), null);
  });

  await verify('MusicXML のドロップで曲ディレクトリを作り、タイトルをテキストで表示する', async () => {
    const xml = (await readFile(fixture('fixture-source.musicxml'), 'utf8'))
      .replace('Fixture Song', '&lt;img src=x&gt; Fixture Song');
    await drop('drop.musicxml', Buffer.from(xml));
    await waitFor(loaded, 12000);
    assert.equal(await run("byId('charts').selectedOptions[0].textContent"), '<img src=x> Fixture Song');
    assert.equal(await run("byId('charts').disabled || byId('open-song').disabled"), false);
    assert.equal(await run("document.querySelectorAll('img').length"), 0);
    assert.ok((await readFile(join(songs, 'drop', 'score.mscz'))).length > 0);
  });
  const { chart } = await fetch(url + '/api/songs/drop').then(reply => reply.json());

  await verify('「最初から」ボタンと Shift+R で再生を保ったまま先頭へ戻り、R だけなら音を弾く', async () => {
    const backToStart = async action => {
      await run("seekTo(5); click('play')");
      await waitFor("state() === 'playing' && pos() > 5");
      await action();
      assert.equal(await run("state() === 'playing' && pos() < 0"), true);
      await run("click('play')");
    };
    await backToStart(() => run("click('restart')"));
    await backToStart(async () => {
      const shiftR = { key: 'R', code: 'KeyR', modifiers: 8, windowsVirtualKeyCode: 82 };
      await cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...shiftR });
      await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...shiftR });
    });
    await run("oscillators.length = 0");
    await keyboard('r', 'KeyR');
    await keyboard('r', 'KeyR', 'keyUp');
    await waitFor("oscillators.some(item => Math.abs(item.hz - 349.228) < .01)");
  });

  await verify('MIDI 機器の切り替えと抜き差し', async () => {
    await run("click('midi-connect')");
    await waitFor("byId('midi-device').options.length === 2");
    await run("set('midi-device', 1, 'change'); midi.plug(1, false)");
    assert.equal(await run("byId('midi-device').value"), '0');
    await run('midi.plug(1, true)');
    assert.equal(await run("byId('midi-device').options.length"), 2);
  });

  await verify('設定ポップオーバーを開いて閉じる', async () => {
    assert.equal(await run("byId('settings').matches(':popover-open')"), false);
    await run("click('settings-button')");
    await waitFor("byId('settings').matches(':popover-open')");
    assert.equal(await run("byId('settings').getBoundingClientRect().top >= document.querySelector('.bar').getBoundingClientRect().bottom"), true);
    assert.deepEqual(await run("[...byId('settings').querySelectorAll('input, select')].map(el => el.id || el.value)"),
      ['guide-sound', 'synth', 'accompany', 'metronome', 'loop-enabled', 'loop-start', 'loop-end', 'bookmarks', 'judge-offset']);
    assert.deepEqual(await run("[byId('judge-offset').min, byId('judge-offset').max]"), ['-100', '100']);
    await keyboard('Escape', 'Escape');
    await waitFor("!byId('settings').matches(':popover-open')");
    await run("click('settings-button')");
    await waitFor("byId('settings').matches(':popover-open')");
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', { type, x: 300, y: 300, button: 'left', clickCount: 1 });
    }
    await waitFor("!byId('settings').matches(':popover-open')");
  });

  await verify('正しい鍵盤は手の色、間違えた鍵盤だけ赤く光る', async () => {
    await run("checked('wait-mode', true); seekTo(0); click('play')");
    await waitFor("state() === 'waiting'");
    assert.equal(await run('pressAndLook(71)'), 'wrong');
    assert.equal(await run('pressAndLook(48)'), 'lit');
    assert.equal(await run('pressAndLook(74)'), 'wrong');
    assert.equal(await run("frames().then(() => keyColor(76))"), 'idle');
    await keyboard('i', 'KeyI');
    await keyboard('i', 'KeyI', 'keyDown', true);
    await waitFor("state() === 'playing'");
    await keyboard('i', 'KeyI', 'keyUp');
    await run("checked('wait-mode', false); click('play')");
  });

  await verify('移調すると判定・お手本音・コード・調表示がそろって動き、±12 で止まり、リセットで原調に戻る', async () => {
    assert.equal(await run("byId('transpose-reset').textContent"), '±0 C');
    await run("click('transpose-up'); click('transpose-up')");
    assert.equal(await run("byId('transpose-reset').textContent"), '+2 D');
    assert.deepEqual(await run('pianoRhythm.game.chart.notes.map(note => note.pitch)'), chart.notes.map(note => note.pitch + 2));
    assert.deepEqual(await run('pianoRhythm.game.chart.chords.map(chord => chord.root)'), ['D']);
    await run("checked('wait-mode', true); seekTo(0); click('play')");
    await waitFor("state() === 'waiting'");
    assert.equal(await run('pressAndLook(48)'), 'wrong');
    assert.equal(await run('pressAndLook(50)'), 'lit');
    await run("click('play'); checked('wait-mode', false); oscillators.length = 0; seekTo(-.07); click('play')");
    await waitFor("oscillators.some(item => Math.abs(item.hz - 146.832) < .01)");
    assert.equal(await run("oscillators.some(item => Math.abs(item.hz - 130.813) < .01)"), false);
    await run("click('play')");
    for (let i = 0; i < 16; i++) await run("byId('transpose-down').disabled || click('transpose-down')");
    assert.equal(await run("byId('transpose-reset').textContent"), '−12 C');
    assert.equal(await run("byId('transpose-down').disabled && !byId('transpose-up').disabled"), true);
    await run("click('transpose-reset')");
    assert.equal(await run("byId('transpose-reset').textContent + byId('transpose-reset').disabled"), '±0 Ctrue');
    assert.deepEqual(await run('pianoRhythm.game.chart.notes.map(note => note.pitch)'), chart.notes.map(note => note.pitch));
  });

  await verify('判定オフセットで遅れた入力を正解にでき、値は保存される', async () => {
    const lateBy200 = () => run(`(async () => {
      seekTo(-.3); click('play');
      await new Promise(done => setTimeout(done, 500));
      const color = await pressAndLook(48);
      click('play');
      return color;
    })()`);
    assert.equal(await lateBy200(), 'wrong');
    await run("set('judge-offset', 100)");
    assert.equal(await run("byId('judge-offset-value').textContent"), '+100 ms');
    assert.equal(await run("localStorage.getItem('piano-rhythm:judge-offset')"), '100');
    assert.equal(await lateBy200(), 'lit');
    await run("set('judge-offset', 0)");
  });

  await verify('両手モードでもノーツ音（お手本）が鳴り、オフにすると片手伴奏・自分の音だけ切り替えられる', async () => {
    assert.deepEqual(await run('audioOptions'), [{ latencyHint: 'interactive' }]);
    await run("oscillators.length = 0; seekTo(-.07); click('play')");
    await waitFor("oscillators.some(item => Math.abs(item.hz - 130.813) < .01) && oscillators.some(item => Math.abs(item.hz - 523.251) < .01)");
    await run("click('play'); checked('guide-sound', false)");
    await run("document.querySelector('[name=hand][value=R]').click(); checked('metronome', true); oscillators.length=0; seekTo(-.07); click('play'); midi.send(48); midi.send(48, 0)");
    await waitFor("oscillators.some(item => item.hz === 1320 && item.when > item.context)");
    await waitFor("oscillators.some(item => Math.abs(item.hz - 130.813) < .01 && item.when - item.context > .015)");
    assert.equal(await run("pianoRhythm.game.judge.events.some(event => event.grade === 'WRONG')"), false);
    assert.equal(await run("byId('accompany').disabled"), false);
    const g4 = "oscillators.some(item => Math.abs(item.hz - 391.995) < .01";
    await run("checked('synth', false); oscillators.length=0; seekTo(-.07); midi.send(67); midi.send(67, 0)");
    await waitFor("oscillators.some(item => Math.abs(item.hz - 130.813) < .01)");
    assert.equal(await run(g4 + ')'), false);
    await run("checked('synth', true); midi.send(67); midi.send(67, 0)");
    await waitFor(g4 + ' && item.when <= item.context + .001)');
    await run("click('play'); checked('metronome', false); checked('guide-sound', true); document.querySelector('[name=hand][value=both]').click()");
  });

  await verify('上のバーの繰り返し＋正誤率しきい値で、しきい値未満の小節を自動で繰り返し、満たすと次へ進む', async () => {
    const barEnd = chart.bars[0].end;
    await run("document.querySelector('[name=hand][value=L]').click(); checked('retry-mistake-bar', true); set('pass-rate', '80', 'change'); set('speed', 125); seekTo(0); click('play')");
    await waitFor(`pos() > ${barEnd * .7}`, 4000);
    await delay(Math.round((barEnd * .45 / 1.25) * 1000));
    assert.ok(await run('pos()') < barEnd, 'expected retry loop back into bar 0');
    const capture = await cdp('Page.captureScreenshot', { format: 'png' });
    await mkdir(dirname(screenshot), { recursive: true });
    await writeFile(screenshot, Buffer.from(capture.data, 'base64'));
    // Seeking before the earlier tests' pre-roll presses drops them from bar 1's pass rate.
    await run("click('play'); checked('wait-mode', true); seekTo(-.5); click('play')");
    for (const item of chart.notes.filter(note => note.hand === 'L' && note.start < barEnd)) {
      await waitFor(`state() === 'waiting' && Math.abs(pos() - ${item.start}) < .01`);
      await run(`midi.send(${item.pitch}); midi.send(${item.pitch}, 0)`);
    }
    await waitFor(`pos() >= ${barEnd}`, 4000);
    await run("click('play'); checked('wait-mode', false); checked('retry-mistake-bar', false); set('speed', 100); document.querySelector('[name=hand][value=both]').click()");
  });

  await verify('後ろから練習モードは最終小節から始まり、クリアすると1小節前へ広がる', async () => {
    const lastBar = chart.bars.at(-1);
    const prevBar = chart.bars.at(-2);
    const lastRightNotes = chart.notes.filter(note => note.hand === 'R' && note.start >= lastBar.start - 1e-6);
    await run("document.querySelector('[name=hand][value=R]').click(); checked('wait-mode', true); set('speed', 125); checked('backward-chain', true)");
    await waitFor(`byId('backward-label').textContent === '後ろから ${lastBar.number}–${lastBar.number}'`);
    await run("click('play')");
    for (const item of lastRightNotes) {
      await waitFor(`state() === 'waiting' && Math.abs(pos() - ${item.start}) < .01`, 4000);
      await run(`midi.send(${item.pitch}); midi.send(${item.pitch}, 0)`);
    }
    await waitFor(`byId('backward-label').textContent === '後ろから ${prevBar.number}–${lastBar.number}'`, 5000);
    assert.ok(Math.abs(await run('pos()') - prevBar.start) < .2);
    await run("click('play'); checked('backward-chain', false); checked('wait-mode', false); set('speed', 100); document.querySelector('[name=hand][value=both]').click()");
  });

  await verify('1000×700 と高 DPI の鍵盤クリック', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 2, mobile: false });
    await waitFor("innerWidth === 1000 && Math.abs(byId('roll').width / byId('roll').getBoundingClientRect().width - 2) < .01");
    assert.equal(await run('document.documentElement.scrollHeight === 700 && document.documentElement.scrollWidth === 1000'), true);
    await run("checked('wait-mode', true); seekTo(0); click('play')");
    await waitFor("state() === 'waiting'");
    const point = await run("(() => {const r = byId('roll').getBoundingClientRect(); return {x:r.left + r.width * 16.5 / 52,y:r.bottom - 9};})()");
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    assert.equal(await run('frames().then(() => keyColor(48))'), 'lit');
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', clickCount: 1 });
    assert.equal(await run("state()"), 'waiting');
    await run("click('play'); checked('wait-mode', false)");
  });

  await verify('マウス操作の直後も Space と PC キーで演奏できる', async () => {
    const clickOn = async selector => {
      const point = await run(`(() => {const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {x:r.left + r.width / 2,y:r.top + r.height / 2};})()`);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
      }
    };
    const spacePlays = async () => {
      await waitFor('document.activeElement === document.body');
      await keyboard(' ', 'Space');
      await waitFor("state() === 'playing' || state() === 'waiting'");
      await keyboard(' ', 'Space', 'keyUp');
      await run("click('play')");
    };
    for (const target of ['#speed', '.toggle', '.toggle', '.hands label:nth-of-type(2)', '.hands label:nth-of-type(1)']) {
      await clickOn(target);
      await spacePlays();
    }
    await run("byId('charts').focus(); set('charts', 'drop', 'change')");
    assert.equal(await run('document.activeElement === document.body'), true);
    await run("set('speed', 83)");
    assert.equal(await run("byId('speed-value').textContent"), '0.83x');
    await run("set('speed', 100)");
  });

  await verify('.mscz を保存し、ブックマークをページの再読み込み後に選べる', async () => {
    const original = await readFile(fixture('fixture.mscz'));
    await drop('score.mscz', original);
    await waitFor("byId('charts').value === 'score' && pianoRhythm.game?.chart.id === 'score'");
    assert.deepEqual(await readFile(join(songs, 'score', 'score.mscz')), original);
    assert.equal(await run("byId('open-song').disabled"), false);
    await run("click('settings-button'); checked('loop-enabled', true); set('loop-start', 3, 'change'); set('loop-end', 4, 'change'); click('bookmark-save')");
    await waitFor("byId('bookmarks').options.length === 2");
    const manifest = JSON.parse(await readFile(join(songs, 'score', 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.bookmarks, [{ name: '小節 4–5', a: { measure: 1, pass: 2 }, b: { measure: 3, pass: 1 } }]);
    await cdp('Page.reload');
    await waitFor(loaded);
    await run("set('charts', 'score', 'change')");
    await waitFor("byId('bookmarks').options.length === 2");
    await run("click('settings-button'); set('bookmarks', 0, 'change')");
    assert.deepEqual(await run("[byId('loop-enabled').checked, byId('loop-start').value, byId('loop-end').value]"), [true, '3', '4']);
  });

  await verify('壊れた保存から復帰し、楽譜を差し替えると再生位置とループを保って更新する', async () => {
    const target = join(songs, 'score', 'score.mscz');
    const editing = join(sandbox, 'edited.mscz');
    execFileSync('python3', ['-c', `import sys
from pathlib import Path
from musescore import MuseScore
from tests.fixtures import insert_measure
source, target = map(Path, sys.argv[1:])
source.write_bytes(insert_measure(Path('tests/data/fixture-source.musicxml').read_bytes()))
MuseScore().convert(source, target)`, join(sandbox, 'edited.musicxml'), editing], { cwd: root });
    const saved = await readFile(target);
    await run("seekTo(7); click('transpose-up'); click('transpose-up')");
    assert.deepEqual(await readFile(target), saved);
    await writeFile(target, 'broken');
    await waitFor("byId('library-status').dataset.error === 'true'", 12000);
    assert.equal(await run('pianoRhythm.game.chart.bars.length'), 5);
    assert.equal(await run('pos()'), 7);
    await rename(editing, target);
    await waitFor("pianoRhythm.game.chart.bars.length === 6 && byId('library-status').dataset.error === 'false'", 12000);
    assert.equal(await run('pos()'), 7);
    assert.ok(await run('pianoRhythm.game.source.notes.some(note => note.pitch === 79)'));
    assert.ok(await run('pianoRhythm.game.chart.notes.some(note => note.pitch === 81)'));
    assert.equal(await run("byId('transpose-reset').textContent"), '+2 D');
    await run("click('transpose-reset')");
    assert.deepEqual(await run("[byId('loop-enabled').checked, byId('loop-start').value, byId('loop-end').value]"), [true, '4', '5']);
    await run("click('bookmark-delete')");
    await waitFor("byId('bookmarks').options.length === 1");
    const manifest = JSON.parse(await readFile(join(songs, 'score', 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.bookmarks, []);
  });

  await verify('.mid を拒否する', async () => {
    await drop('song.mid', Buffer.from('MThd'));
    await waitFor("byId('library-status').dataset.error === 'true'");
    assert.equal(await run("byId('library-status').textContent"), 'MuseScore 形式（.mscz / .mxl / .musicxml）のみ対応しています。');
    const rejected = errors.findIndex(error => error.includes('status of 400'));
    assert.notEqual(rejected, -1);
    errors.splice(rejected, 1);
    await run("set('charts', 'drop', 'change')");
    await waitFor(loaded);
  });

  await verify('判定オフセットは再読み込み後も残る', async () => {
    await run("set('judge-offset', 35)");
    await cdp('Page.reload');
    await waitFor(loaded);
    assert.equal(await run("byId('judge-offset').value"), '35');
    assert.equal(await run("byId('judge-offset-value').textContent"), '+35 ms');
  });

  assert.deepEqual(errors, [], 'Chrome errors');
  console.log('OK ブラウザーエラー 0 件。スクリーンショット ' + screenshot);
  success = true;
} finally {
  socket?.close();
  await Promise.all(children.slice().reverse().map(stop));
  await rm(profile, { force: true, recursive: true });
  await rm(sandbox, { force: true, recursive: true });
  if (!success) {
    for (const child of children) console.error(child.error);
    for (const error of errors) console.error(error);
  }
}
