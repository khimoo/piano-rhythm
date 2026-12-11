export function installStubs() {
  const ports = ['テスト鍵盤 A', 'テスト鍵盤 B'].map((name, index) => ({
    name, id: String(index), state: 'connected', onmidimessage: null,
  }));
  const access = { inputs: new Map(ports.map(port => [port.id, port])), onstatechange: null };
  Object.defineProperty(navigator, 'requestMIDIAccess', {
    value: async () => access, configurable: true,
  });
  window.midi = {
    send(pitch, velocity = 90, id = 0) {
      ports[id].onmidimessage?.({ data: Uint8Array.of(velocity ? 0x90 : 0x80, pitch, velocity),
        timeStamp: performance.now() });
    },
    plug(id, connected) {
      ports[id].state = connected ? 'connected' : 'disconnected';
      access.onstatechange?.({ port: ports[id] });
    },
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
  window.players = [];
  window.YT = { Player: class {
    constructor(slot, config) {
      this.config = config;
      this.state = 5;
      this.rate = 1;
      this.position = 0;
      this.anchor = performance.now();
      this.calls = [];
      window.players.push(this);
      Object.assign(slot.style, { width: '100%', height: '100%', display: 'grid', placeItems: 'center' });
      slot.textContent = 'YouTube テストプレイヤー';
      queueMicrotask(() => config.events.onReady({ target: this }));
    }

    getCurrentTime() {
      return this.position + (this.state === 1 ? (performance.now() - this.anchor) * this.rate / 1000 : 0);
    }

    getAvailablePlaybackRates() {
      return [.25, .5, .75, 1, 1.25, 1.5];
    }

    change(state) {
      this.position = this.getCurrentTime();
      this.anchor = performance.now();
      this.state = state;
      this.config.events.onStateChange({ data: state });
    }

    seekTo(time) {
      this.calls.push(['seek', time]);
      this.anchor = performance.now();
      this.position = time;
      if (this.state === 5) this.change(1);
    }

    cueVideoById({ startSeconds }) {
      this.calls.push(['cue', startSeconds]);
      this.change(5);
      this.position = startSeconds;
    }

    playVideo() {
      this.calls.push(['play']);
      if (this.state !== 1) this.change(1);
    }

    pauseVideo() {
      this.calls.push(['pause']);
      if (this.state !== 2) this.change(2);
    }

    setPlaybackRate(rate) {
      this.position = this.getCurrentTime();
      this.anchor = performance.now();
      this.rate = rate;
      this.calls.push(['rate', rate]);
      this.config.events.onPlaybackRateChange({ data: rate });
    }

    destroy() {}
  } };
}
