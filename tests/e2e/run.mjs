import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
const downloads = new Set();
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
    '--disable-crash-reporter', '--no-first-run', '--no-default-browser-check', '--mute-audio',
    '--autoplay-policy=no-user-gesture-required', 'about:blank',
  ]);
  let debugPort;
  await until(async () => {
    debugPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    return debugPort;
  }, 'Chrome DevTools');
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
    window.state = () => byId('transport-state').dataset.state;
    window.count = grade => Number(byId(grade).textContent);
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
    await cdp('Input.dispatchKeyEvent', { type, key, code, autoRepeat });
  };
  const chart = await fetch(url + '/api/charts/ii-v-i').then(reply => reply.json());

  await verify('1280×800 の画面と MIDI 機器の切り替え・抜き差し', async () => {
    await waitFor("byId('track-title')?.textContent.includes('ジャズ基礎')");
    assert.equal(await run("document.documentElement.scrollHeight === 800 && byId('roll').height > 330"), true);
    assert.equal(await run('players.length'), 0);
    await run("click('midi-connect')");
    await waitFor("byId('midi-device').options.length === 2");
    await run("set('midi-device', 1, 'change'); midi.plug(1, false)");
    assert.equal(await run("byId('midi-device').value"), '0');
    await run('midi.plug(1, true)');
    assert.equal(await run("byId('midi-device').options.length"), 2);
  });

  await verify('MIDI の PERFECT・WRONG・MISS とログからのシーク', async () => {
    await run("set('seek', 0); click('play'); midi.send(50); midi.send(50, 0); midi.send(61); midi.send(61, 0)");
    await waitFor("count('perfect') === 1 && count('wrong') === 1 && count('miss') === 3");
    assert.match(await run("byId('log').textContent"), /小節 1 拍 1.*右手.*MISS/s);
    assert.match(await run("byId('log').textContent"), /C♯4.*WRONG/s);
    await run("click('play'); byId('log').querySelector('button').click()");
    await waitFor("state() === 'paused' && Number(byId('seek').value) === 0 && count('miss') === 0");
  });

  await verify('待つモードの和音・誤入力・PC キー・キーのリピート・フォーカス解除', async () => {
    await run("checked('wait-mode', true); click('play'); midi.send(50); midi.send(50, 0)");
    await waitFor("state() === 'waiting' && count('perfect') === 1");
    await run("midi.send(61); midi.send(61, 0); byId('play').focus()");
    await keyboard('r', 'KeyR');
    await keyboard('r', 'KeyR', 'keyDown', true);
    await waitFor("state() === 'waiting' && count('perfect') === 2 && count('wrong') === 1");
    await run("window.dispatchEvent(new Event('blur')); midi.send(69); midi.send(69, 0); midi.send(72); midi.send(72, 0)");
    await keyboard('r', 'KeyR', 'keyUp');
    await waitFor("state() === 'playing' && count('perfect') === 4");
  });

  await verify('片手判定と先読み伴奏・メトロノーム', async () => {
    await run("click('stop'); checked('wait-mode', false); document.querySelector('[name=hand][value=R]').click(); checked('metronome', true); oscillators.length=0; set('seek', -.07); click('play'); midi.send(50); midi.send(50, 0)");
    await waitFor("oscillators.some(item => item.hz === 1320 && item.when > item.context)");
    await waitFor("oscillators.some(item => Math.abs(item.hz - 146.832) < .01 && item.when - item.context > .015)");
    assert.equal(await run("count('wrong')"), 0);
    await run('midi.send(65, 95, 0); midi.send(65, 0)');
    await waitFor("count('perfect') + count('great') + count('good') >= 1");
    assert.equal(await run("byId('accompany').disabled"), false);
    await run("click('stop'); checked('wait-mode', true); oscillators.length=0; set('seek', 0); click('play')");
    await waitFor("state() === 'waiting' && oscillators.some(item => Math.abs(item.hz - 146.832) < .01)");
    await run("checked('wait-mode', false)");
  });

  await verify('A–B の折り返しと演奏中の画面', async () => {
    await run("checked('loop-enabled', true); set('loop-end', 0, 'change'); set('seek', " + (chart.bars[0].end - .1) + ")");
    await waitFor("state() === 'playing' && Number(byId('seek').value) < .3");
    assert.equal(await run("count('miss')"), 0);
    await run("checked('loop-enabled', false); document.querySelector('[name=hand][value=both]').click(); set('seek', -.025); midi.send(50); midi.send(65); midi.send(69); midi.send(72);");
    await waitFor("Number(byId('seek').value) > .3 && count('perfect') >= 3");
    await run("midi.send(61); midi.send(61, 0);");
    await waitFor("count('wrong') === 1 && byId('chord').textContent === 'Dm7'");
    const capture = await cdp('Page.captureScreenshot', { format: 'png' });
    await mkdir(dirname(screenshot), { recursive: true });
    await writeFile(screenshot, Buffer.from(capture.data, 'base64'));
    for (const pitch of [50, 65, 69, 72]) await run('midi.send(' + pitch + ',0)');
  });

  await verify('1000×700 と高 DPI の鍵盤クリック', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1000, height: 700, deviceScaleFactor: 2, mobile: false });
    await waitFor("innerWidth === 1000 && Math.abs(byId('roll').width / byId('roll').getBoundingClientRect().width - 2) < .01");
    assert.equal(await run('document.documentElement.scrollHeight === 700 && document.documentElement.scrollWidth === 1000'), true);
    await run("click('stop'); checked('wait-mode', true); set('seek', 0); click('play')");
    await waitFor("state() === 'waiting'");
    const point = await run("(() => {const r = byId('roll').getBoundingClientRect(); return {x:r.left + r.width * 17.5 / 52,y:r.bottom - 9};})()");
    for (const type of ['mousePressed', 'mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
    }
    await waitFor("count('perfect') === 1 && state() === 'waiting'");
  });

  await verify('マウス操作の直後も Space と PC キーで演奏できる', async () => {
    const clickOn = async selector => {
      const point = await run(`(() => {const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return {x:r.left + r.width / 2,y:r.top + r.height / 2};})()`);
      for (const type of ['mousePressed', 'mouseReleased']) {
        await cdp('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
      }
    };
    for (const target of ['#speed', '.hands label:nth-of-type(2)', '#octave-up', '#octave-down', '.hands label:nth-of-type(1)']) {
      await run("click('stop')");
      await clickOn(target);
      await waitFor('document.activeElement === document.body');
      await keyboard(' ', 'Space');
      await waitFor("state() !== 'stopped'");
      await keyboard(' ', 'Space', 'keyUp');
    }
    await run("byId('charts').focus(); set('charts', 'ii-v-i', 'change')");
    assert.equal(await run('document.activeElement === document.body'), true);
    await run("set('speed', 100)");
  });

  await verify('譜面のドロップとタイトルの安全な表示', async () => {
    const token = randomUUID();
    const title = '<img src=x> ' + token;
    const xml = '<score-partwise><movement-title>&lt;img src=x&gt; ' + token +
      '</movement-title><part id="1"><measure number="1"><note><pitch><step>C</step><octave>3</octave></pitch><duration>1</duration></note></measure></part></score-partwise>';
    const id = 'import-' + createHash('sha256').update(xml).digest('hex');
    downloads.add(id);
    await run(`(() => { const data = new DataTransfer(); data.items.add(new File([${JSON.stringify(xml)}], 'drop.musicxml'));
      dispatchEvent(new DragEvent('drop', { dataTransfer: data, cancelable: true, bubbles: true })); })()`);
    await waitFor("byId('charts').value === " + JSON.stringify(id));
    assert.equal(await run("byId('track-title').textContent"), title);
    assert.equal(await run("byId('track-title').children.length"), 0);
    assert.equal((await fetch(url + '/api/charts/' + id + '/midi')).status, 200);
    await run("checked('wait-mode', false); set('charts', 'ii-v-i', 'change')");
    await waitFor("byId('track-title').textContent.includes('ジャズ基礎')");
  });

  await verify('YouTube スタブで遅延読み込み・オフセット・速度・シーク・停止・待つモード・エラー', async () => {
    await run("byId('video-panel').open=true");
    assert.equal(await run('players.length'), 0);
    await run("byId('video-url').value='https://youtu.be/5qap5aO4iDM'; byId('video-form').requestSubmit()");
    await waitFor("players.at(-1)?.calls.some(call => call[0] === 'cue')");
    assert.equal(await run('state()'), 'stopped');
    await run("document.querySelector('[data-offset=\"0.1\"]').click(); document.querySelector('[data-offset=\"0.01\"]').click()");
    assert.equal(await run("byId('offset').value"), '0.11');
    await run("set('offset', 2, 'change'); set('seek', .5); set('speed', 83); click('play')");
    await waitFor("players.at(-1).rate === .75 && players.at(-1).state === 1 && state() === 'playing'");
    assert.match(await run("byId('video-status').textContent"), /75%/);
    assert.ok(await run("players.at(-1).calls.some(call => call[0] === 'seek' && Math.abs(call[1]-2.5) < .05)"));
    await delay(800);
    await run('players.at(-1).position += .16');
    await waitFor("Math.abs(players.at(-1).getCurrentTime() - 2 - Number(byId('seek').value)) < .075");
    await run('players.at(-1).pauseVideo()');
    await waitFor("state() === 'paused'");
    await delay(750);
    await run('players.at(-1).seekTo(2.9)');
    await waitFor("Math.abs(Number(byId('seek').value) - .9) < .01");
    await run("checked('wait-mode', false); set('seek', 0); click('play')");
    await waitFor("players.at(-1).state === 1");
    await run("checked('wait-mode', true); set('seek', 0)");
    await waitFor("state() === 'waiting' && players.at(-1).state !== 1");
    await run('for (const pitch of [50,65,69,72]) { midi.send(pitch); midi.send(pitch,0); }');
    await waitFor("state() === 'playing' && players.at(-1).state === 1");
    await run("checked('wait-mode', false); checked('loop-enabled', true); set('loop-end', 0, 'change'); " +
      "set('seek', " + (chart.bars[0].end - .1) + "); players.at(-1).calls.length=0");
    await waitFor("players.at(-1).calls.some(call => call[0] === 'seek' && Math.abs(call[1]-2) < .01)");
    await run("players.at(-1).config.events.onError({data:101});");
    assert.match(await run("byId('video-status').textContent"), /埋め込み再生が無効/);
    assert.equal(await run("JSON.parse(localStorage.getItem('piano-rhythm:youtube:ii-v-i')).offsetSec"), 2);
  });

  assert.deepEqual(errors, [], 'Chrome errors');
  console.log('OK ブラウザーエラー 0 件。スクリーンショット ' + screenshot);
  success = true;
} finally {
  socket?.close();
  await Promise.all(children.slice().reverse().map(stop));
  await rm(profile, { force: true, recursive: true });
  for (const id of downloads) await rm(new URL('library/' + id + '.json', root), { force: true });
  if (!success) {
    for (const child of children) console.error(child.error);
    for (const error of errors) console.error(error);
  }
}
