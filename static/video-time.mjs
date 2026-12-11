const ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com',
  'youtube-nocookie.com', 'www.youtube-nocookie.com']);

export function videoIdFrom(value) {
  const text = value.trim();
  if (ID.test(text)) return text;
  try {
    const url = new URL(text.includes('://') ? text : 'https://' + text);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    const [, path, token] = url.pathname.split('/');
    let id;
    if (url.hostname === 'youtu.be') id = path;
    else if (HOSTS.has(url.hostname)) {
      if (path === 'watch') id = url.searchParams.get('v');
      else if (['shorts', 'embed', 'live', 'v'].includes(path)) id = token;
    }
    return ID.test(id ?? '') ? id : null;
  } catch {
    return null;
  }
}

export const songFromVideo = (videoTime, offsetSec) => videoTime - offsetSec;
export const videoFromSong = (songTime, offsetSec) => songTime + offsetSec;

export function nearestRate(requested, available) {
  const rates = available.filter(rate => rate >= .25 && rate <= 1.25).sort((a, b) => a - b);
  return rates.reduce((closest, rate) => Math.abs(rate - requested) < Math.abs(closest - requested)
    ? rate : closest, rates[0] ?? requested);
}
