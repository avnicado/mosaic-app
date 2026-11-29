// Small text helpers for what feeds and models hand back.
import { t } from './i18n/index.js';

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”',
  laquo: '«', raquo: '»', middot: '·', bull: '•', copy: '©', reg: '®', trade: '™', deg: '°',
};

function decodeOnce(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    const named = NAMED[body.toLowerCase()];
    return named ?? m;
  });
}

// Feeds often send titles with HTML entities left in, sometimes encoded twice
// ("&amp;#039;"), so decode until nothing changes, at most a few passes.
export function decodeEntities(s) {
  if (typeof s !== 'string' || !s.includes('&')) return s;
  let out = s;
  for (let i = 0; i < 3; i++) {
    const next = decodeOnce(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

// A provider's error is not for the reader: it can carry account and
// organisation ids. Show a plain reason instead; keep short, harmless errors.
export function friendlyError(e) {
  const msg = typeof e === 'string' ? e : (e?.message || String(e ?? ''));
  if (!msg) return '';
  if (/rate.?limit|\b429\b|tokens per minute|TPM|RPM|quota|too many requests/i.test(msg)) {
    return t('The model was busy just then. Try again in a minute.');
  }
  if (/\borg[_-][a-z0-9]{6,}|organization|api[_ ]?key|unauthori[sz]ed|\b401\b|\b403\b|`[^`]*\/[^`]*`/i.test(msg)) {
    return t('The model couldn’t answer just then. Try again in a minute.');
  }
  return msg.slice(0, 160);
}
