export function installStubs() {
  const ports = ['テスト鍵盤 A', 'テスト鍵盤 B'].map((name, index) => ({
    name, id: String(index), state: 'connected', onmidimessage: null,
  }));
  const access = { inputs: new Map(ports.map(port => [port.id, port])), onstatechange: null };
  Object.defineProperty(navigator, 'requestMIDIAccess', {
    value: async () => access, configurable: true,
  });
  window.midi = {
    send(pitch, velocity = 90, id = 0, ageMs = 0) {
      const now = performance.now();
      ports[id].onmidimessage?.({ data: Uint8Array.of(velocity ? 0x90 : 0x80, pitch, velocity),
        receivedTime: now - ageMs, timeStamp: now });
    },
    plug(id, connected) {
      ports[id].state = connected ? 'connected' : 'disconnected';
      access.onstatechange?.({ port: ports[id] });
    },
  };
  window.audioOptions = [];
  const NativeAudioContext = window.AudioContext;
  window.AudioContext = class extends NativeAudioContext {
    constructor(options) {
      super(options);
      window.audioOptions.push(options);
    }
  };
  window.oscillators = [];
  const oscillator = BaseAudioContext.prototype.createOscillator;
  BaseAudioContext.prototype.createOscillator = function () {
    const node = oscillator.call(this);
    const start = node.start;
    node.start = when => {
      window.oscillators.push({ when, context: this.currentTime, hz: node.frequency.value });
      start.call(node, when);
    };
    return node;
  };
}
