import { nearestRate, songFromVideo, videoFromSong } from './video-time.mjs';

let apiReady;
function youtubeAPI() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (apiReady) return apiReady;
  apiReady = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timeout = window.setTimeout(failed, 12000);
    function failed() {
      clearTimeout(timeout);
      script.remove();
      apiReady = null;
      reject(new Error('YouTube に接続できません。'));
    }
    window.onYouTubeIframeAPIReady = () => {
      clearTimeout(timeout);
      resolve(window.YT);
    };
    script.onerror = failed;
    script.src = 'https://www.youtube.com/iframe_api';
    document.head.append(script);
  });
  return apiReady;
}

const PLAYING = 1;
const PAUSED = 2;
const ENDED = 0;
const CUED = 5;
const errorText = {
  2: '動画 ID を確認してください。',
  5: 'この動画を再生できません。',
  100: '動画が削除されたか、非公開になっています。',
  101: 'この動画は埋め込み再生が無効です。',
  150: 'この動画は埋め込み再生が無効です。',
  153: 'YouTube が接続元を確認できませんでした。',
};

export class VideoSync {
  constructor(frame, callbacks) {
    this.frame = frame;
    this.callbacks = callbacks;
    this.offset = 0;
    this.serial = 0;
    this.rates = [];
  }

  async load(id, offset) {
    const serial = ++this.serial;
    this.player?.destroy();
    this.player = null;
    this.ready = false;
    this.rates = [];
    this.previous = null;
    this.lastEpoch = null;
    this.id = id;
    this.lastWant = false;
    this.expected = null;
    this.state = CUED;
    this.sentRate = null;
    this.nextPoll = 0;
    this.offset = offset;
    this.frame.replaceChildren();
    this.frame.hidden = !id;
    if (!id) {
      this.callbacks.status('動画を指定すると譜面と同期します。');
      return;
    }
    this.callbacks.status('YouTube に接続中…');
    try {
      const api = await youtubeAPI();
      if (serial !== this.serial) return;
      const slot = this.frame.appendChild(document.createElement('div'));
      this.player = new api.Player(slot, {
        width: '100%',
        height: '100%',
        videoId: id,
        playerVars: { playsinline: 1, rel: 0, origin: location.origin },
        events: {
          onReady: event => {
            if (serial !== this.serial) return;
            this.player = event.target;
            this.ready = true;
            this.refreshRates();
            this.callbacks.status('動画と同期中');
          },
          onStateChange: event => {
            if (serial === this.serial) this.stateChange(event.data);
          },
          onPlaybackRateChange: event => {
            if (serial !== this.serial || !this.ready) return;
            this.sentRate = event.data;
            this.callbacks.rate(event.data);
          },
          onError: event => {
            if (serial === this.serial) this.fail(errorText[event.data] ?? 'YouTube で再生エラーが起きました。');
          },
          onAutoplayBlocked: () => {
            if (serial === this.serial) this.callbacks.status('動画側の再生ボタンを押すと同期します。');
          },
        },
      });
    } catch (error) {
      if (serial === this.serial) this.fail(error.message);
    }
  }

  fail(message) {
    this.ready = false;
    this.rates = [];
    this.callbacks.status(message, true);
  }

  setOffset(seconds) {
    this.offset = seconds;
    this.lastEpoch = null;
  }

  refreshRates() {
    const available = this.player.getAvailablePlaybackRates();
    const allowed = available?.filter(rate => rate >= .25 && rate <= 1.25);
    if (allowed?.length) this.rates = allowed;
  }

  snap(rate) {
    return nearestRate(rate, this.rates);
  }

  seek(song, now, want) {
    const time = Math.max(0, videoFromSong(song, this.offset));
    if (want || this.state === PAUSED) {
      this.player.seekTo(time, true);
    } else {
      // YouTube starts playing if seekTo is called while a video is cued.
      this.player.cueVideoById({ videoId: this.id, startSeconds: time });
      this.sentRate = null;
    }
    this.previous = null;
    this.syncAfter = now + 620;
  }

  stateChange(state) {
    this.state = state;
    if (!this.ready) return;
    if (state === CUED || state === PLAYING) this.refreshRates();
    if (![PLAYING, PAUSED, ENDED].includes(state)) return;
    const now = performance.now();
    const playing = state === PLAYING;
    if (this.expected && now <= this.expected.until && state !== ENDED) {
      if (this.expected.playing === playing) this.expected = null;
      return;
    }
    this.expected = null;
    this.lastWant = playing;
    this.syncAfter = now + 170;
    this.callbacks.status(playing ? '動画と同期中' : '動画を一時停止中');
    this.callbacks.external(playing, songFromVideo(this.player.getCurrentTime(), this.offset), now);
  }

  drive(game, now) {
    if (!this.ready) return;
    const { transport, epoch } = game;
    const song = game.position(now);
    const videoTarget = videoFromSong(song, this.offset);
    const want = transport.state === 'playing' && videoTarget >= 0;
    const rate = this.snap(transport.rate);
    if (rate !== transport.rate) this.callbacks.rate(rate);
    if (rate !== this.sentRate) {
      this.sentRate = rate;
      this.player.setPlaybackRate(rate);
    }
    const changedEpoch = epoch !== this.lastEpoch;
    this.lastEpoch = epoch;
    const changedPlaying = want !== this.lastWant;
    if (changedPlaying) {
      this.lastWant = want;
      this.expected = { playing: want, until: now + 900 };
      if (!want) this.player.pauseVideo();
    }
    if (changedEpoch || (changedPlaying && want)) this.seek(song, now, want);
    if (changedPlaying && want) this.player.playVideo();
    if (now < (this.syncAfter ?? 0) || now < (this.nextPoll ?? 0) || videoTarget < -.01) return;
    this.nextPoll = now + 125;
    const actual = this.player.getCurrentTime();
    if (!Number.isFinite(actual)) return;
    const previous = this.previous;
    this.previous = { actual, now };
    const mapped = songFromVideo(actual, this.offset);
    const difference = mapped - song;
    if (want && this.state === PLAYING && Math.abs(difference) > .05) {
      const elapsed = previous ? (now - previous.now) / 1000 * rate : 0;
      const jumped = previous && Math.abs(actual - previous.actual - elapsed) > .42;
      this.callbacks.align(mapped, now, Boolean(jumped));
    } else if (!want && previous && Math.abs(actual - previous.actual) > .12 &&
               ['paused', 'stopped'].includes(transport.state)) {
      this.callbacks.align(mapped, now, true);
    }
  }

  adopted(epoch) {
    this.lastEpoch = epoch;
  }
}
