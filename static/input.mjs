const PC_KEYS = new Map(Array.from('zsxdcvgbhnjm,l.;/').map((key, i) => [key, i]));
for (const [i, key] of Array.from('q2w3er5t6y7ui9o0p').entries()) PC_KEYS.set(key, i + 12);
export const OCTAVE_RANGE = [-3, 3];

export function pcPitch(key, octave) {
  const pitch = 48 + PC_KEYS.get(key.toLowerCase()) + 12 * octave;
  return pitch >= 21 && pitch <= 108 ? pitch : null;
}

export function pcLabels(octave) {
  const labels = new Map();
  for (const key of PC_KEYS.keys()) {
    const pitch = pcPitch(key, octave);
    if (pitch !== null) labels.set(pitch, labels.has(pitch) ? labels.get(pitch) + ' ' + key : key);
  }
  return labels;
}

export function editable(element) {
  const fields = 'textarea, select, input:not([type=range],[type=checkbox],[type=radio]), [contenteditable]:not([contenteditable=false])';
  return element instanceof Element && Boolean(element.closest(fields));
}

// Chrome stamps MIDI events in the performance.now() timebase when they arrive, before the next frame.
export function midiTime(event, now = performance.now()) {
  for (const stamp of [event.receivedTime, event.timeStamp]) {
    if (Number.isFinite(stamp) && stamp > 0 && stamp <= now && now - stamp < 1000) return stamp;
  }
  return now;
}

export class Input {
  constructor({ press, release }) {
    this.press = press;
    this.release = release;
    this.active = new Map();
    window.addEventListener('blur', () => this.clear());
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.clear();
    });
  }

  down(source, pitch, velocity, atMs) {
    if (this.active.get(source) === pitch) return;
    this.up(source, atMs);
    this.active.set(source, pitch);
    this.press({ pitch, velocity, atMs }, source);
  }

  up(source, atMs) {
    if (!this.active.has(source)) return;
    const pitch = this.active.get(source);
    this.active.delete(source);
    this.release({ pitch, velocity: 0, atMs }, source, !Array.from(this.active.values()).includes(pitch));
  }

  clear(prefix = '', atMs = performance.now()) {
    for (const key of this.active.keys()) {
      if (key.startsWith(prefix)) this.up(key, atMs);
    }
  }
}

export class MidiInput {
  constructor(input, menu, status, button) {
    this.input = input;
    this.menu = menu;
    this.status = status;
    this.button = button;
    menu.addEventListener('change', () => this.select(menu.value));
    button.addEventListener('click', () => this.connect());
    if (!navigator.requestMIDIAccess) {
      status.textContent = 'このブラウザは Web MIDI に非対応です。PC キーか画面の鍵盤で弾けます。';
      button.disabled = true;
    }
  }

  async connect() {
    try {
      this.access = await navigator.requestMIDIAccess({ sysex: false });
      this.access.onstatechange = () => this.update();
      this.button.hidden = true;
      this.update();
    } catch {
      this.status.textContent = 'MIDI の使用が許可されていません。ブラウザの設定を見直すか、PC キーで弾いてください。';
      this.button.textContent = '再接続';
    }
  }

  update() {
    const connected = Array.from(this.access.inputs.values()).filter(port => port.state !== 'disconnected');
    const selected = connected.find(port => port.id === this.selected) ?? connected[0];
    this.menu.replaceChildren(...connected.map(port => new Option(port.name || port.id, port.id)));
    this.menu.hidden = !connected.length;
    if (selected) this.menu.value = selected.id;
    this.select(selected?.id);
    this.status.textContent = selected ? 'MIDI 接続中' : 'MIDI 機器を接続してください。';
  }

  select(id) {
    const port = this.access?.inputs.get(id);
    if (port === this.port) return;
    if (this.port) this.port.onmidimessage = null;
    this.input.clear('midi:');
    this.port = port;
    this.selected = id;
    if (!port) return;
    port.onmidimessage = event => {
      const atMs = midiTime(event);
      const [status, pitch, velocity] = event.data;
      const command = status & 0xf0;
      if (pitch < 21 || pitch > 108 || event.data.length < 3) return;
      const source = 'midi:' + (status & 0xf) + ':' + pitch;
      if (command === 0x90 && velocity) this.input.down(source, pitch, velocity, atMs);
      else if (command === 0x80 || command === 0x90) this.input.up(source, atMs);
    };
  }
}
