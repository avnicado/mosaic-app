// TEMP (remove before any merge): a preview-only probe for the Small Web /
// Marginalia trial. Previews sit behind Vercel sign-in; refuses on production.
import SAMPLE from '../probe-sw-sample.js';
import { pullRSS } from '../corpus.js';
import { marginaliaSearch, exaSearch, hasExaKey, tavilySearch, hasSearchKey } from '../proxyCore.js';

const DOCS = [
  'https://www.marginalia.nu/marginalia-search/api/',
  'https://about.marginalia-search.com/article/api/',
  'https://marginalia-search.com/',
  'https://kagi.com/smallweb',
  'https://github.com/kagisearch/smallweb/tree/main/app',
];
const strip = (s) => s.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
  .replace(/<a [^>]*href="([^"]+)"[^>]*>/gi, ' [$1] ').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

async function oneFeed(f) {
  const t = Date.now();
  try {
    const items = await pullRSS({ url: f.url, source: 'x', hint: '' }, 30);
    const now = Date.now();
    const ts = items.map((i) => i.timestamp).filter((x) => x && x <= now + 864e5);
    const newest = ts.length ? Math.max(...ts) : 0;
    const per90 = ts.filter((x) => now - x < 90 * 864e5).length;
    return {
      url: f.url, pick: f.pick, ok: true, ms: Date.now() - t, n: items.length,
      newestDays: newest ? Math.round((now - newest) / 864e5) : null, per90,
      full: items.filter((i) => i.minutes).length,
      posts: items.slice(0, 4).map((i) => ({ t: i.title.slice(0, 110), e: i.excerpt.slice(0, 140), m: i.minutes || null, u: i.url })),
    };
  } catch (e) {
    return { url: f.url, pick: f.pick, ok: false, ms: Date.now() - t, err: String(e?.message || e).slice(0, 80) };
  }
}

export default async function handler(req, res) {
  if (process.env.VERCEL_ENV === 'production') { res.status(404).json({ error: 'not here' }); return; }
  const q = req.query || {};
  const mode = String(q.mode || '');
  try {
    if (mode === 'docs') {
      const u = DOCS[Number(q.i) || 0];
      const r = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 MosaicProbe' }, signal: AbortSignal.timeout(10000) });
      const text = strip(await r.text());
      res.status(200).json({ u, status: r.status, text: text.slice(Number(q.from) || 0, (Number(q.from) || 0) + 9000) });
      return;
    }
    if (mode === 'mraw') {
      const urls = {
        v2: `https://api2.marginalia-search.com/search?query=${encodeURIComponent(q.q || 'woodworking')}&count=5`,
        v1: `https://api.marginalia.nu/public/search/${encodeURIComponent(q.q || 'woodworking')}?count=5`,
      };
      const out = {};
      for (const [k, u] of Object.entries(urls)) {
        try {
          const r = await fetch(u, { headers: { 'API-Key': 'public', accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
          out[k] = { status: r.status, headers: Object.fromEntries([...r.headers].filter(([h]) => /rate|limit|retry|content-type/i.test(h))), body: (await r.text()).slice(0, 2500) };
        } catch (e) { out[k] = { err: String(e?.message || e) }; }
      }
      res.status(200).json(out);
      return;
    }
    if (mode === 'search') {
      const query = String(q.q || '').slice(0, 300);
      const n = Number(q.n) || 8;
      const want = String(q.engines || 'marginalia,exa').split(',');
      const out = {};
      await Promise.all(want.map(async (e) => {
        const t = Date.now();
        try {
          const fn = e === 'marginalia' ? marginaliaSearch : e === 'exa' ? (hasExaKey() ? exaSearch : null) : (hasSearchKey() ? tavilySearch : null);
          if (!fn) { out[e] = { off: true }; return; }
          const r = await fn(query, { maxResults: n, passageChars: 160 });
          out[e] = { ms: Date.now() - t, results: r.map((x) => ({ title: x.title.slice(0, 100), url: x.url, snip: x.snippet.slice(0, 160), published: x.published })) };
        } catch (err) { out[e] = { ms: Date.now() - t, err: String(err?.message || err), status: err?.status }; }
      }));
      res.status(200).json({ query, out });
      return;
    }
    if (mode === 'feeds') {
      const all = SAMPLE;
      const from = Number(q.from) || 0;
      const list = all.slice(from, from + (Number(q.n) || 50));
      const out = new Array(list.length);
      let i = 0;
      const t0 = Date.now();
      await Promise.all(Array.from({ length: 25 }, async () => {
        while (i < list.length) { const k = i++; out[k] = await oneFeed(list[k]); }
      }));
      res.status(200).json({ from, ms: Date.now() - t0, total: all.length, feeds: out });
      return;
    }
    res.status(400).json({ error: 'mode?' });
  } catch (e) {
    res.status(500).json({ error: String(e?.message || e) });
  }
}
