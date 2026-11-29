// Real token use of every model call, and what it cost. Server-side only.
//
// Each call that a backend answers writes one line to the function log
// (Vercel → the project → Logs, search "[llm-usage]"):
//   [llm-usage] {"backend":"anthropic","model":"claude-haiku-5-5","step":"feed-select","status":200,
//                "in":2310,"out":640,"cache_read":0,"cache_write":0,"usd":0.000551,"ms":2140}
// and adds to a running total in the store (Upstash when deployed, .data/
// locally), which GET /api/usage shows to the owner. Only counts are kept:
// never the prompt, the reply, the person or the key.

import { storeMode, hashIncrMany, hashGetAll } from './store.js';

const HASH = 'm2:llm-usage';
const KEEP_S = 400 * 24 * 3600; // the whole hash, refreshed on every write
const WRITE_TIMEOUT_MS = 1500;

// USD per million tokens. cacheRead / cacheWrite are the prompt-caching rates
// (5-minute writes). Claude Haiku 5.5 has a second, higher rate card for
// prompts over 100K tokens; Mosaic's prompts stay far below that, but the
// estimate follows it anyway. Models not listed get no cost (usd: null).
// Groq's free tier costs nothing.
const PRICES = {
  'claude-haiku-5-5': { input: 0.10, output: 0.50, cacheRead: 0.01, cacheWrite: 0.125, long: { above: 100_000, input: 0.50, output: 2.50, cacheRead: 0.05, cacheWrite: 0.625 } },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.10, cacheWrite: 2.5 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.20, cacheWrite: 2.5 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.20, cacheWrite: 5 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.50, cacheWrite: 6.25 },
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.20, cacheWrite: 10 },
};

export function estimateUsd(backend, t) {
  if (backend === 'groq') return 0;
  let p = PRICES[t.model];
  if (!p) return null;
  const prompt = t.input + t.cacheRead + t.cacheWrite;
  if (p.long && prompt > p.long.above) p = p.long;
  return (t.input * p.input + t.output * p.output + t.cacheRead * p.cacheRead + t.cacheWrite * p.cacheWrite) / 1e6;
}

// A short pipeline-step name, or null. Browser calls say which step they are
// ('feed-select', 'thread-read', …); server callers pass their own name.
export function cleanStep(s) {
  return typeof s === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(s) ? s : null;
}

// Steps that make hundreds of calls in one request get no line per call:
// Vercel keeps only 256 log lines per request, and the daily collection's
// per-call lines used them all before its own summary could be written.
// Their calls still count in the store, and in the running tally below,
// which the collection reads to log one total line and keep it in its meta.
const QUIET_STEPS = new Set(String(process.env.LLM_USAGE_QUIET_STEPS ?? 'corpus-build').split(',').map((x) => x.trim()).filter(Boolean));
const tallies = new Map(); // step → { calls, in, out, usd, byBackend }

// → this process's totals for a step since the last take, and resets them.
export function takeTally(step) {
  const t = tallies.get(step) || { calls: 0, in: 0, out: 0, usd: 0, byBackend: {} };
  tallies.delete(step);
  return { ...t, usd: Number(t.usd.toFixed(6)) };
}

function addTally(step, backend, t, usd) {
  const x = tallies.get(step) || { calls: 0, in: 0, out: 0, usd: 0, byBackend: {} };
  x.calls += 1; x.in += t.input || 0; x.out += t.output || 0; x.usd += usd || 0;
  x.byBackend[backend] = (x.byBackend[backend] || 0) + 1;
  tallies.set(step, x);
}

const day = (now) => new Date(now).toISOString().slice(0, 10); // UTC
const fieldSafe = (s) => String(s || 'unknown').replace(/[|\s]/g, '_').slice(0, 60);

// parts: [{ model, input, output, cacheRead, cacheWrite }] (one per model that
// ran). Never throws: usage logging must not break a model call.
export async function recordUsage({ backend, step, parts, ms = null, status = 200, now = Date.now() }) {
  const counts = {};
  for (const t of parts || []) {
    const usd = estimateUsd(backend, t);
    addTally(step, backend, t, usd);
    if (!QUIET_STEPS.has(step)) try {
      console.log('[llm-usage] ' + JSON.stringify({
        backend, model: t.model, step, status,
        in: t.input, out: t.output, cache_read: t.cacheRead, cache_write: t.cacheWrite,
        usd: usd === null ? null : Number(usd.toFixed(8)), ms,
      }));
    } catch {}
    const k = [day(now), fieldSafe(backend), fieldSafe(t.model), fieldSafe(step)].join('|');
    const add = (m, v) => { if (v) counts[`${k}|${m}`] = (counts[`${k}|${m}`] || 0) + v; };
    add('calls', 1); add('in', t.input); add('out', t.output); add('cr', t.cacheRead); add('cw', t.cacheWrite);
  }
  if (!Object.keys(counts).length || storeMode() === 'none') return;
  let timer;
  try {
    await Promise.race([
      hashIncrMany(HASH, counts, KEEP_S),
      new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('usage write timed out')), WRITE_TIMEOUT_MS); }),
    ]);
  } catch (e) {
    console.warn('[llm-usage] total not saved:', e.message);
  } finally {
    clearTimeout(timer);
  }
}

const round = (x) => (x === null ? null : Number(x.toFixed(4)));

// → { since, totals, byDay, byModel, byStep } for the last `days` days,
// with cost estimated from the token counts at today's prices.
export async function usageSummary({ days = 30, now = Date.now() } = {}) {
  const raw = await hashGetAll(HASH);
  const cutoff = day(now - (days - 1) * 86400_000);
  const rows = new Map();
  for (const [field, v] of Object.entries(raw)) {
    const [d, backend, model, step, metric] = field.split('|');
    if (!metric || d < cutoff) continue;
    const key = [d, backend, model, step].join('|');
    const r = rows.get(key) || { day: d, backend, model, step, calls: 0, in: 0, out: 0, cr: 0, cw: 0 };
    r[metric] = (r[metric] || 0) + (Number(v) || 0);
    rows.set(key, r);
  }
  const blank = () => ({ calls: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, usd: 0, unpriced_calls: 0 });
  const totals = blank();
  const groups = { byDay: {}, byModel: {}, byStep: {} };
  for (const r of rows.values()) {
    const usd = estimateUsd(r.backend, { model: r.model, input: r.in, output: r.out, cacheRead: r.cr, cacheWrite: r.cw });
    const addTo = (g) => {
      g.calls += r.calls; g.input_tokens += r.in; g.output_tokens += r.out;
      g.cache_read_tokens += r.cr; g.cache_write_tokens += r.cw;
      if (usd === null) g.unpriced_calls += r.calls; else g.usd += usd;
    };
    addTo(totals);
    addTo(groups.byDay[r.day] ||= blank());
    addTo(groups.byModel[`${r.backend}:${r.model}`] ||= blank());
    addTo(groups.byStep[r.step] ||= blank());
  }
  const finish = (g) => ({ ...g, usd: round(g.usd) });
  const sorted = (obj, by) => Object.fromEntries(Object.entries(obj).sort(by).map(([k, g]) => [k, finish(g)]));
  return {
    since: cutoff,
    days,
    note: 'Counts of real calls; cost estimated in USD from list prices. Days are UTC.',
    totals: finish(totals),
    byDay: sorted(groups.byDay, ([a], [b]) => (a < b ? 1 : -1)),
    byModel: sorted(groups.byModel, ([, a], [, b]) => b.usd - a.usd || b.calls - a.calls),
    byStep: sorted(groups.byStep, ([, a], [, b]) => b.usd - a.usd || b.calls - a.calls),
  };
}
