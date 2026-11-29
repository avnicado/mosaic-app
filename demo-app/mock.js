// Stand-ins for Mosaic's server during the demo video. Model and search calls
// are answered from fixtures.js, each after a pause measured on the director's
// clock (window.__demoT, seconds), so a recording plays them at a natural pace
// however slowly frames are captured. Nothing leaves the browser.
import { LIVE } from './fixtures.js';
import { FURTHER } from './further.js';

const clock = () => (typeof window.__demoT === 'number' ? window.__demoT : performance.now() / 1000);
const wait = (sec) => { const end = clock() + sec; return new Promise((res) => { const tick = () => (clock() >= end ? res() : setTimeout(tick, 15)); tick(); }); };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const llm = (obj) => json({ choices: [{ message: { content: JSON.stringify(obj) } }] });
// Pauses per step, in seconds of video time. Slots arrive one after another.
export const PACE = { read: 1.4, query: { sharpen: 2.9, complicate: 3.5, bridge: 4.1, ground: 4.7 }, select: 0.5, movement: 1.6, further: 1.8 };
window.__mockLog = [];

const slotOf = (prompt) => (String(prompt).match(/\b(SHARPEN|COMPLICATE|BRIDGE|GROUND)\b/) || [])[1]?.toLowerCase();

async function answerLLM(body) {
  const step = body.step || '';
  const prompt = (body.messages || []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
  window.__mockLog.push({ step, at: clock() });
  if (step === 'thread-read') { await wait(PACE.read); return llm(LIVE.reading); }
  if (step === 'feed-query') { const slot = slotOf(prompt); await wait(PACE.query[slot] ?? 0.5); return llm({ query: `demo:${slot}` }); }
  if (step === 'feed-select') { const slot = slotOf(prompt); await wait(PACE.select); const it = LIVE.items[slot]; return llm({ ...it }); }
  if (step === 'movement') { await wait(PACE.movement); return llm(LIVE.diff); }
  if (step === 'tags') {
    const count = (prompt.match(/^\d+\. "/gm) || []).length;
    return llm({ tags: Array.from({ length: count }, (_, i) => ({ i: i + 1, field: 'psychology', topics: [], mediaType: '' })) });
  }
  console.warn('[demo mock] unexpected model step', step);
  return json({ error: { message: 'Demo: no model here' } }, 503);
}

export function installMocks() {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, opts = {}) => {
    const u = String(url);
    const body = (() => { try { return JSON.parse(opts.body || '{}'); } catch { return {}; } })();
    if (u.startsWith('/api/corpus')) {
      const c = await (await realFetch('/demo-app/corpus.json')).json();
      return json({ ...c, meta: { ...c.meta, generatedAt: new Date(new Date().setHours(6, 12, 0, 0)).toISOString(), found: 0 } });
    }
    if (u.startsWith('/api/session')) return json({ authed: true, mode: 'password', store: 'kv', user: { id: 'gil', name: 'Gil', role: 'member' } });
    if (u.startsWith('/api/llm')) return answerLLM(body);
    if (u.startsWith('/api/search')) {
      const slot = String(body.query || '').replace('demo:', '');
      const it = LIVE.items[slot];
      return json({ results: it ? [{ title: it.title, url: it.url, content: it.preview, score: 0.9 }] : [] });
    }
    if (u.startsWith('/api/checkurl')) return json({ ok: true, status: 200 });
    if (u.startsWith('/api/further')) { await wait(PACE.further); return json({ items: body.lean?.mood === 'complicate' ? FURTHER : [], searched: true }); }
    if (u.startsWith('/api/store')) return json({ ok: true });
    if (u.startsWith('/api/shared')) return json({ threads: [], others: [] });
    if (u.startsWith('/api/feedback')) return json({ items: [], unread: 0 });
    if (u.startsWith('/api/')) return json({ error: { message: 'Demo: no server' } }, 404);
    return realFetch(url, opts);
  };
}
