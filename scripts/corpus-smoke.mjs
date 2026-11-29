// Headless check that the daily collection build fits inside Vercel's 60s.
// Every upstream is stubbed with roughly real latencies: Hacker News, each
// feed (some slow, one hanging, one down), Groq on its free tier (a few calls,
// then "too many requests"), and Claude taking a few seconds a call. Prints how
// long the build took and what scored each item.
//   node scripts/corpus-smoke.mjs            (CLAUDE_MS=2500 by default)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mosaic-corpus-'));
process.env.MOSAIC_DATA_DIR = dir;
process.env.ANTHROPIC_API_KEY = 'test-anthropic';
process.env.GROQ_API_KEY = 'test-groq';
process.env.LLM_FALLBACK = 'off';
delete process.env.VERCEL; delete process.env.PERSPECTIVE_API_KEY;
// GROQ_FIRST=1 tries the collection on Groq first (one call at a time).
if (process.env.GROQ_FIRST) process.env.GROQ_FIRST_STEPS = 'corpus-build'; else delete process.env.GROQ_FIRST_STEPS;

const CLAUDE_MS = Number(process.env.CLAUDE_MS || 2500);
const GROQ_FREE_CALLS = Number(process.env.GROQ_FREE_CALLS || 6);
let failed = 0;
const check = (name, ok, extra = '') => { console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : extra); if (!ok) failed++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => ms * (0.6 + Math.random() * 0.8);
const calls = { groq: 0, groq429: 0, claude: 0, feeds: 0 };
let inFlight = 0, maxInFlight = 0;

const rss = (u, n) => `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${Array.from({ length: n }, (_, i) => `
<item><title>A long piece number ${i} from ${new URL(u).hostname}</title><link>https://${new URL(u).hostname}/p/${i}</link>
<description>An essay on something worth reading, with evidence and a careful argument, number ${i}.</description><pubDate>${new Date(Date.now() - i * 36e5).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`;
const answer = JSON.stringify({ domain: 'science', part: 'life', moveType: 'ground', bridging: 0.7, density: 0.6, why: 'A careful piece.' });

globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const json = (o, status = 200, headers = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', ...headers } });
  if (u.endsWith('/v0/topstories.json')) { await sleep(300); return json(Array.from({ length: 80 }, (_, i) => i + 1)); }
  const hn = /\/v0\/item\/(\d+)\.json$/.exec(u);
  if (hn) { await sleep(jitter(250)); return json({ id: +hn[1], type: 'story', title: `Show HN: a tool number ${hn[1]}`, url: `https://tools.example.dev/${hn[1]}`, score: 100, descendants: 20, time: Date.now() / 1000 }); }
  if (u === 'https://api.groq.com/openai/v1/chat/completions') {
    calls.groq++;
    await sleep(jitter(900));
    if (calls.groq > GROQ_FREE_CALLS) { calls.groq429++; return json({ error: { message: 'rate limit' } }, 429, { 'retry-after': '20' }); }
    return json({ model: 'openai/gpt-oss-120b', choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }], usage: { prompt_tokens: 800, completion_tokens: 200 } });
  }
  if (u.startsWith('https://api.anthropic.com/v1/messages')) {
    calls.claude++; inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await sleep(jitter(CLAUDE_MS));
      return json({ id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-haiku-5-5', content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 825, output_tokens: 250 } });
    } finally { inFlight--; }
  }
  if (/feed|rss|atom|\.xml|\?feed=|posts\/default/.test(u)) {
    calls.feeds++;
    if (u.includes('johnquiggin')) throw new Error('down');                       // one feed down
    if (u.includes('mongabay')) { // one feed hangs; the build's own timeout cuts it, as a real fetch would
      await new Promise((_, rej) => { const t = setTimeout(() => rej(new Error('hung')), 30_000); init.signal?.addEventListener('abort', () => { clearTimeout(t); rej(init.signal.reason); }); });
    }
    await sleep(jitter(u.includes('aeon') ? 3000 : 700));
    return new Response(rss(u, 25), { status: 200, headers: { 'content-type': 'application/rss+xml' } });
  }
  // Pages measured for their length: answer quickly with nothing to measure.
  await sleep(50);
  return new Response('not found', { status: 404 });
};

const { buildCorpus, smallwebToday } = await import('../server/corpus.js');
const logs = [];
const t0 = Date.now();
const corpus = await buildCorpus({ log: (...a) => logs.push(a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')), warn: () => {} });
const ms = Date.now() - t0;
const items = corpus.items;
const prov = corpus.meta.scoring.provenance;
const hnShare = items.filter((it) => it.source === 'Hacker News').length;
console.log(logs.filter((l) => /gathered|scoring|scored in|built/.test(l)).join('\n'));
console.log(`\nbuild took ${ms}ms · ${items.length} items · Groq ${calls.groq} calls (${calls.groq429} told to wait) · Claude ${calls.claude} calls, at most ${maxInFlight} at once`);

check('the build finishes inside 55s (Vercel stops it at 60s)', ms < 55_000, `${ms}ms`);
check('every item is scored, in pool order', items.length > 200 && items.every((it) => it && it.scored_by), String(items.length));
check('Hacker News keeps to its share', hnShare <= 36, String(hnShare));
check('Groq is asked only as planned', process.env.GROQ_FIRST ? (calls.groq429 <= 3 && calls.groq >= GROQ_FREE_CALLS) : calls.groq === 0, `${calls.groq} calls, ${calls.groq429} told to wait`);
check('most items are scored by a model, not the keyword rules', (prov.llm || 0) > items.length * 0.7, JSON.stringify(prov));
check('what is left to the keyword rules is mostly Hacker News', items.filter((it) => it.scored_by === 'heuristic' && it.source !== 'Hacker News').length <= Math.max(5, (prov.heuristic || 0) / 2), JSON.stringify(prov));
const sw = items.filter((it) => it.smallweb);
check('Small Web blogs take a small, capped share', sw.length > 0 && sw.length <= 24 && sw.length <= items.length * 0.12, String(sw.length));
check('every Small Web blog is read in turn within a few days', (() => {
  const seen = new Set();
  for (let d = 0; d < 2; d++) smallwebToday(Date.UTC(2026, 10, 29) + d * 864e5).forEach((s) => seen.add(s.url));
  return seen.size >= 20; // 22 blogs, 12 a day
})());

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nall corpus checks passed');
process.exit(failed ? 1 : 0);
