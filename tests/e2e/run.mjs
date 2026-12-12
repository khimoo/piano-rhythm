import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
const imported = new Set();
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

function launch(command, args) {
  const proc = spawn(command, args, { cwd: root, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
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
  launch('./piano-rhythm', ['--no-browser', '--port', String(port)]);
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
      const [r, g] = canvas.getContext('2d').getImageData(Math.round((whites + .5) * rect.width / 52 * scale),
        Math.round((rect.height - 12) * scale), 1, 1).data;
      return r > 200 && g < 160 ? 'wrong' : r < 160 && g > 180 ? 'lit' : 'idle';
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
  const chart = await fetch(url + '/api/charts/ii-v-i').then(reply => reply.json());
  const loaded = "byId('charts').selectedOptions[0]?.textContent.includes('ジャズ基礎') && pianoRhythm.game";

  await verify('1280×800 は操作バーと鍵盤だけで、両手/右/左・繰り返し・後ろから・正誤率が上のバーにある', async () => {
    await waitFor(loaded);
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
      ['charts', 'import-button', 'restart', 'play', 'speed', 'both', 'R', 'L', 'wait-mode', 'retry-mistake-bar', 'backward-chain', 'pass-rate', 'midi-connect', 'settings-button']);
    assert.equal(await run("byId('speed-value').textContent"), '1.00x');
    assert.equal(await run("byId('file-input').accept"), '.mscz,.mxl,.musicxml');
    assert.equal(await run("byId('download')"), null);
  });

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
      ['guide-sound', 'synth', 'accompany', 'metronome', 'loop-enabled', 'loop-start', 'loop-end', 'judge-offset']);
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
    assert.equal(await run('pressAndLook(62)'), 'wrong');
    assert.equal(await run('pressAndLook(65)'), 'lit');
    assert.equal(await run('pressAndLook(67)'), 'wrong');
    assert.equal(await run("frames().then(() => keyColor(64))"), 'idle');
    for (const pitch of [50, 69]) await run(`midi.send(${pitch}); midi.send(${pitch}, 0)`);
    await keyboard('i', 'KeyI');
    await keyboard('i', 'KeyI', 'keyDown', true);
    await waitFor("state() === 'playing'");
    await keyboard('i', 'KeyI', 'keyUp');
    await run("checked('wait-mode', false); click('play')");
  });

  await verify('判定オフセットで遅れた入力を正解にでき、値は保存される', async () => {
    const lateBy200 = () => run(`(async () => {
      seekTo(-.3); click('play');
      await new Promise(done => setTimeout(done, 500));
      const color = await pressAndLook(50);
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
    await waitFor("oscillators.some(item => Math.abs(item.hz - 146.832) < .01) && oscillators.some(item => Math.abs(item.hz - 349.228) < .01)");
    await run("click('play'); checked('guide-sound', false)");
    await run("document.querySelector('[name=hand][value=R]').click(); checked('metronome', true); oscillators.length=0; seekTo(-.07); click('play'); midi.send(50); midi.send(50, 0)");
    await waitFor("oscillators.some(item => item.hz === 1320 && item.when > item.context)");
    await waitFor("oscillators.some(item => Math.abs(item.hz - 146.832) < .01 && item.when - item.context > .015)");
    assert.equal(await run("pianoRhythm.game.judge.events.some(event => event.grade === 'WRONG')"), false);
    assert.equal(await run("byId('accompany').disabled"), false);
    const g4 = "oscillators.some(item => Math.abs(item.hz - 391.995) < .01";
    await run("checked('synth', false); oscillators.length=0; seekTo(-.07); midi.send(67); midi.send(67, 0)");
    await waitFor("oscillators.some(item => Math.abs(item.hz - 146.832) < .01)");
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
    await run("click('play'); checked('wait-mode', true); seekTo(0); click('play')");
    for (const pitch of [50, 57]) {
      await waitFor(`state() === 'waiting' && Math.abs(pos() - ${chart.notes.find(note => note.pitch === pitch && note.hand === 'L').start}) < .01`);
      await run(`midi.send(${pitch}); midi.send(${pitch}, 0)`);
    }
    await waitFor(`pos() >= ${barEnd}`, 4000);
    await run("click('play'); checked('wait-mode', false); checked('retry-mistake-bar', false); set('speed', 100); document.querySelector('[name=hand][value=both]').click()");
  });

  await verify('後ろから練習モードは最終小節から始まり、クリアすると1小節前へ広がる', async () => {
    const lastBar = chart.bars.at(-1);
    const prevBar = chart.bars.at(-2);
    const lastLeftNotes = chart.notes.filter(note => note.hand === 'L' && note.start >= lastBar.start - 1e-6);
    await run("document.querySelector('[name=hand][value=L]').click(); checked('wait-mode', true); set('speed', 125); checked('backward-chain', true)");
    await waitFor("byId('backward-label').textContent === '後ろから 8–8'");
    await run("click('play')");
    for (const item of lastLeftNotes) {
      await waitFor(`state() === 'waiting' && Math.abs(pos() - ${item.start}) < .01`, 4000);
      await run(`midi.send(${item.pitch}); midi.send(${item.pitch}, 0)`);
    }
    await waitFor("byId('backward-label').textContent === '後ろから 7–8'", 5000);
    assert.ok(Math.abs(await run('pos()') - prevBar.start) < .2);
    await run("click('play'); checked('backward-chain', false); checked('wait-mode', false); set('speed', 100); document.querySelector('[name=hand][value=both]').click()");
  });

  await verify('1000×700 と高 DPI の鍵盤クリック', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 2, mobile: false });
    await waitFor("innerWidth === 1000 && Math.abs(byId('roll').width / byId('roll').getBoundingClientRect().width - 2) < .01");
    assert.equal(await run('document.documentElement.scrollHeight === 700 && document.documentElement.scrollWidth === 1000'), true);
    await run("checked('wait-mode', true); seekTo(0); click('play')");
    await waitFor("state() === 'waiting'");
    const point = await run("(() => {const r = byId('roll').getBoundingClientRect(); return {x:r.left + r.width * 17.5 / 52,y:r.bottom - 9};})()");
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', clickCount: 1 });
    assert.equal(await run('frames().then(() => keyColor(50))'), 'lit');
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
    await run("byId('charts').focus(); set('charts', 'ii-v-i', 'change')");
    assert.equal(await run('document.activeElement === document.body'), true);
    await run("set('speed', 83)");
    assert.equal(await run("byId('speed-value').textContent"), '0.83x');
    await run("set('speed', 100)");
  });

  await verify('譜面のドロップとタイトルの安全な表示', async () => {
    const token = randomUUID();
    const title = '<img src=x> ' + token;
    const xml = '<score-partwise><movement-title>&lt;img src=x&gt; ' + token +
      '</movement-title><part id="1"><measure number="1"><note><pitch><step>C</step><octave>3</octave></pitch><duration>1</duration></note></measure></part></score-partwise>';
    const id = 'import-' + createHash('sha256').update(xml).digest('hex');
    imported.add(id);
    await run(`(() => { const data = new DataTransfer(); data.items.add(new File([${JSON.stringify(xml)}], 'drop.musicxml'));
      dispatchEvent(new DragEvent('drop', { dataTransfer: data, cancelable: true, bubbles: true })); })()`);
    await waitFor("byId('charts').value === " + JSON.stringify(id));
    assert.equal(await run("byId('charts').selectedOptions[0].textContent"), title);
    assert.equal(await run("document.querySelectorAll('img').length"), 0);
    await run("set('charts', 'ii-v-i', 'change')");
    await waitFor("pianoRhythm.game?.chart.id === 'ii-v-i'");
  });

  await verify('.mscz を読み込めて、.mid は拒否する', async () => {
    const mscz = execFileSync('python3', ['-c', `import base64, sys
from tests.fixtures import chord, mscx, mscz
sys.stdout.write(base64.b64encode(mscz(mscx([chord(63, 11, "whole")], title="e2e-mscz"))).decode())`],
    { cwd: root, encoding: 'utf8' });
    const id = 'import-' + createHash('sha256').update(Buffer.from(mscz, 'base64')).digest('hex');
    imported.add(id);
    const drop = (name, base64) => run(`(() => { const data = new DataTransfer();
      const bytes = Uint8Array.from(atob(${JSON.stringify(base64)}), ch => ch.charCodeAt(0));
      data.items.add(new File([bytes], ${JSON.stringify(name)}));
      dispatchEvent(new DragEvent('drop', { dataTransfer: data, cancelable: true, bubbles: true })); })()`);
    await drop('score.mscz', mscz);
    await waitFor("byId('charts').value === " + JSON.stringify(id));
    assert.equal(await run("byId('charts').selectedOptions[0].textContent"), 'e2e-mscz');
    await drop('song.mid', btoa('MThd'));
    await waitFor("byId('library-status').dataset.error === 'true'");
    assert.equal(await run("byId('library-status').textContent"), 'MuseScore 形式（.mscz / .mxl / .musicxml）のみ対応しています。');
    const rejected = errors.findIndex(error => error.includes('status of 400'));
    assert.notEqual(rejected, -1);
    errors.splice(rejected, 1);
    await run("set('charts', 'ii-v-i', 'change')");
    await waitFor("pianoRhythm.game?.chart.id === 'ii-v-i'");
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
  for (const id of imported) await rm(new URL('library/' + id + '.json', root), { force: true });
  if (!success) {
    for (const child of children) console.error(child.error);
    for (const error of errors) console.error(error);
  }
}
