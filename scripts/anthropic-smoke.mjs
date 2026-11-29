// Headless check of Claude as Mosaic's model (server/anthropic.js through
// server/proxyCore.js handleLLM). The Anthropic API and Groq are stubbed; any
// other network call fails the test. No key or network needed.
//   node scripts/anthropic-smoke.mjs

process.env.LLM_FALLBACK = 'off';
delete process.env.LLM_BACKEND; delete process.env.VERCEL;
delete process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_MODEL;
delete process.env.ANTHROPIC_EFFORT; delete process.env.ANTHROPIC_FALLBACKS;
delete process.env.ANTHROPIC_AUTH_TOKEN; delete process.env.APP_PASSWORD; delete process.env.ANTHROPIC_BASE_URL;
process.env.GROQ_API_KEY = 'test-groq';
// Usage totals go to a throwaway file store, never the real one.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const DATA_DIR = mkdtempSync(join(tmpdir(), 'mosaic-usage-'));
process.env.MOSAIC_DATA_DIR = DATA_DIR;
delete process.env.KV_REST_API_URL; delete process.env.UPSTASH_REDIS_REST_URL;

const KEY = 'sk-ant-test-0123456789-secret';

let failed = 0;
const check = (name, ok, extra = '') => { console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : extra); if (!ok) failed++; };

// Everything logged is kept, to prove the key never shows up in it.
const logged = [];
for (const k of ['log', 'warn', 'error']) {
  const orig = console[k];
  console[k] = (...a) => { logged.push(a.map(String).join(' ')); if (k !== 'warn') orig(...a); };
}

// ---- stubbed upstreams -------------------------------------------------------
const calls = { anthropic: [], groq: [], other: [] };
let claudeMode = 'ok';  // ok | down | overloaded | refusal | bad
let claudeText = '{"answer":"from claude"}';
let claudeIterations = null; // set to fake a server-side fallback's usage
const headerOf = (init, name) => {
  const h = init.headers;
  if (!h) return null;
  if (typeof h.get === 'function') return h.get(name);
  const k = Object.keys(h).find((x) => x.toLowerCase() === name);
  return k ? h[k] : null;
};
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.startsWith('https://api.anthropic.com/v1/messages')) {
    const body = JSON.parse(init.body);
    calls.anthropic.push({ url: u, body, key: headerOf(init, 'x-api-key') || String(headerOf(init, 'authorization') || '').replace(/^Bearer /, ''), beta: headerOf(init, 'anthropic-beta') });
    const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
    if (claudeMode === 'down') return json({ type: 'error', error: { type: 'api_error', message: 'Internal server error' } }, 500);
    if (claudeMode === 'overloaded') return json({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }, 529);
    if (claudeMode === 'bad') return json({ type: 'error', error: { type: 'invalid_request_error', message: 'bad thing' } }, 400);
    return json({
      id: 'msg_test', type: 'message', role: 'assistant', model: body.model,
      content: claudeMode === 'refusal' ? [] : [{ type: 'thinking', thinking: '', signature: 'x' }, { type: 'text', text: claudeText }],
      stop_reason: claudeMode === 'refusal' ? 'refusal' : 'end_turn',
      stop_details: claudeMode === 'refusal' ? { type: 'refusal', category: 'cyber', explanation: null } : null,
      usage: claudeIterations
        ? { input_tokens: 30, output_tokens: 20, cache_read_input_tokens: 0, iterations: claudeIterations }
        : { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 800, cache_creation_input_tokens: 100 },
    });
  }
  if (u === 'https://api.groq.com/openai/v1/chat/completions') {
    calls.groq.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ model: 'openai/gpt-oss-120b', choices: [{ index: 0, message: { role: 'assistant', content: '{"answer":"from groq"}' }, finish_reason: 'stop' }], usage: { prompt_tokens: 500, completion_tokens: 90 } }), { status: 200 });
  }
  calls.other.push(u);
  throw new Error('unexpected network call: ' + u);
};

const { handleLLM, hasKey, llmBackends } = await import('../server/proxyCore.js');
const { toAnthropicMessages, DEFAULT_ANTHROPIC_MODEL } = await import('../server/anthropic.js');
const { usageSummary, estimateUsd } = await import('../server/usage.js');
const usageLines = () => logged.filter((l) => l.startsWith('[llm-usage] {')).map((l) => JSON.parse(l.slice(12)));

const reset = () => { calls.anthropic.length = 0; calls.groq.length = 0; claudeMode = 'ok'; };
const req = (extra = {}) => ({
  model: 'openai/gpt-oss-120b', reasoning_effort: 'low', max_tokens: 900,
  messages: [{ role: 'system', content: 'You map views. Answer in JSON.' }, { role: 'user', content: 'Is nuclear power safe?' }],
  ...extra,
});
let ip = 0;
const call = (body) => handleLLM(body, `10.0.0.${++ip}`);
const textOf = (r) => r.json?.choices?.[0]?.message?.content;

// ---- 1. No Anthropic key: Groq only, as before -------------------------------
{
  reset();
  const r = await call(req());
  check('without ANTHROPIC_API_KEY, Groq answers', r.status === 200 && textOf(r) === '{"answer":"from groq"}' && calls.anthropic.length === 0 && calls.groq.length === 1);
  check('without ANTHROPIC_API_KEY, /api/session reports groq', llmBackends().primary === 'groq');
}

process.env.ANTHROPIC_API_KEY = KEY;

// ---- 2. Key set: Claude answers, in the OpenAI shape the callers read -------
{
  reset();
  const r = await call(req());
  const sent = calls.anthropic[0];
  check('with ANTHROPIC_API_KEY, Claude answers and Groq is not called', r.status === 200 && textOf(r) === '{"answer":"from claude"}' && calls.anthropic.length === 1 && calls.groq.length === 0, JSON.stringify({ status: r.status, calls }));
  check('reply carries backend "anthropic" and only the text (no thinking)', r.json.backend === 'anthropic' && r.json.choices[0].finish_reason === 'stop');
  check('default model is Claude Haiku 5.5', DEFAULT_ANTHROPIC_MODEL === 'claude-haiku-5-5' && sent?.body.model === 'claude-haiku-5-5', sent?.body.model);
  check('the key is sent as the request credential', sent?.key === KEY);
  check('system message becomes a cached system block', sent?.body.system?.[0]?.text === 'You map views. Answer in JSON.' && sent.body.system[0].cache_control?.type === 'ephemeral' && sent.body.messages.every((m) => m.role !== 'system'));
  check('max_tokens leaves room for thinking on top of the answer', sent?.body.max_tokens === 900 + 4000, sent?.body.max_tokens);
  check('reasoning_effort low becomes effort low', sent?.body.output_config?.effort === 'low');
  check('no thinking or sampling params are sent', !('thinking' in sent.body) && !('temperature' in sent.body) && !('reasoning_effort' in sent.body));
  check('Haiku gets no server-side fallback (it has none; Groq catches refusals)', !('fallbacks' in sent.body) && !String(sent?.beta || '').includes('server-side-fallback') && sent?.url === 'https://api.anthropic.com/v1/messages', JSON.stringify({ f: sent?.body.fallbacks, b: sent?.beta }));
  check('hasKey() is true with only a Claude key', (() => { const g = process.env.GROQ_API_KEY; delete process.env.GROQ_API_KEY; const v = hasKey(); process.env.GROQ_API_KEY = g; return v; })());
  const b = llmBackends();
  check('/api/session reports anthropic, with groq as the backup', b.primary === 'anthropic' && b.fallback === 'groq' && b.anthropicModel === 'claude-haiku-5-5', JSON.stringify(b));
}

// ---- 3. Token cap: the proxy's 2000 cap still applies to the answer ---------
{
  reset();
  await call(req({ max_tokens: 50000 }));
  check('requested max_tokens is capped at 2000 (+ thinking room)', calls.anthropic[0]?.body.max_tokens === 2000 + 4000, calls.anthropic[0]?.body.max_tokens);
}

// ---- 4. Vision: an image thread goes to Claude as a base64 image block ------
{
  reset();
  const r = await call({
    model: 'qwen/qwen3.8-27b', max_tokens: 800,
    messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }, { type: 'text', text: 'What is this?' }] }],
  });
  const c = calls.anthropic[0]?.body.messages?.[0]?.content || [];
  check('vision request goes to Claude', r.status === 200 && calls.groq.length === 0);
  check('data: URL becomes an image block, text stays text', c[0]?.type === 'image' && c[0].source?.type === 'base64' && c[0].source.media_type === 'image/png' && c[0].source.data === 'iVBORw0KGgo=' && c[1]?.type === 'text' && c[1].text === 'What is this?', JSON.stringify(c));
  check('no reasoning_effort → effort low', calls.anthropic[0]?.body.output_config?.effort === 'low');
}

// ---- 5. Translation edge cases --------------------------------------------
{
  const t = toAnthropicMessages([
    { role: 'system', content: 'A' }, { role: 'system', content: 'B' },
    { role: 'assistant', content: 'stray opener' },
    { role: 'user', content: 'q1' }, { role: 'assistant', content: 'a1' }, { role: 'user', content: 'q2' },
    { role: 'assistant', content: 'prefill' },
  ]);
  check('several system messages join; a leading or trailing assistant turn is dropped', t.system === 'A\n\nB' && t.messages.length === 3 && t.messages[0].role === 'user' && t.messages[2].content === 'q2', JSON.stringify(t));
}

// ---- 6. Hebrew passes through untouched --------------------------------------
{
  reset();
  claudeText = '{"תשובה":"כוח גרעיני בטוח יחסית"}';
  const he = 'האם כוח גרעיני בטוח? ענה בעברית.';
  const r = await call(req({ messages: [{ role: 'system', content: 'ענה ב-JSON.' }, { role: 'user', content: he }] }));
  check('Hebrew prompt reaches Claude unchanged and the Hebrew reply comes back intact', calls.anthropic[0]?.body.messages[0].content === he && calls.anthropic[0].body.system[0].text === 'ענה ב-JSON.' && textOf(r) === claudeText);
  claudeText = '{"answer":"from claude"}';
}

// ---- 7. Claude can't answer → Groq ------------------------------------------
for (const mode of ['down', 'overloaded', 'refusal', 'bad']) {
  reset(); claudeMode = mode;
  const r = await call(req());
  check(`Claude ${mode} → Groq answers`, r.status === 200 && textOf(r) === '{"answer":"from groq"}' && calls.anthropic.length === 1 && calls.groq.length === 1, JSON.stringify({ status: r.status, json: r.json, a: calls.anthropic.length, g: calls.groq.length }));
}

// ---- 8. Claude down and no Groq key → the error is passed on ---------------
{
  reset(); claudeMode = 'overloaded';
  const g = process.env.GROQ_API_KEY; delete process.env.GROQ_API_KEY;
  const r = await call(req());
  process.env.GROQ_API_KEY = g;
  check('Claude down with no Groq key → its status and message come back', r.status === 529 && r.json?.error?.type === 'anthropic_error' && /Overloaded/.test(r.json.error.message) && calls.groq.length === 0, JSON.stringify(r));
  check('with no Groq key, /api/session reports no backup', (() => { delete process.env.GROQ_API_KEY; const b = llmBackends(); process.env.GROQ_API_KEY = g; return b.primary === 'anthropic' && b.fallback === null; })());
}

// ---- 9. Model and effort overrides ------------------------------------------
{
  reset();
  process.env.ANTHROPIC_MODEL = 'claude-sonnet-5-5';
  process.env.ANTHROPIC_EFFORT = 'medium';
  await call(req());
  const s = calls.anthropic[0]?.body;
  check('ANTHROPIC_MODEL and ANTHROPIC_EFFORT are honoured; Sonnet 5.5 gets the refusal fallback', s?.model === 'claude-sonnet-5-5' && s.output_config?.effort === 'medium' && s.fallbacks === 'default' && String(calls.anthropic[0]?.beta || '').includes('server-side-fallback-2026-07-01'));
  reset();
  process.env.ANTHROPIC_MODEL = 'claude-haiku-4-5';
  await call(req());
  const h = calls.anthropic[0];
  check('an older model gets no effort and no fallbacks (it would reject them)', h?.body.model === 'claude-haiku-4-5' && !h.body.output_config && !('fallbacks' in h.body) && !String(h.beta || '').includes('server-side-fallback'), JSON.stringify(h?.body));
  reset();
  process.env.ANTHROPIC_MODEL = 'claude-opus-5-5';
  process.env.ANTHROPIC_FALLBACKS = 'off';
  await call(req());
  check('ANTHROPIC_FALLBACKS=off sends no fallbacks', !('fallbacks' in (calls.anthropic[0]?.body || {})) && calls.anthropic[0]?.url === 'https://api.anthropic.com/v1/messages');
  delete process.env.ANTHROPIC_MODEL; delete process.env.ANTHROPIC_EFFORT; delete process.env.ANTHROPIC_FALLBACKS;
}

// ---- 10. Allowlist and validation still run before any model call -----------
{
  reset();
  const r = await call(req({ model: 'gpt-4o' }));
  check('a model outside the allowlist is still refused, nothing sent', r.status === 400 && calls.anthropic.length === 0 && calls.groq.length === 0);
}

// ---- 11. Usage log: one line per call, counts only, plus a running total -----
{
  reset();
  const before = usageLines().length;
  const secret = 'PROMPT-TEXT-SHOULD-NOT-BE-LOGGED';
  await call(req({ step: 'feed-select', messages: [{ role: 'system', content: 'sys ' + secret }, { role: 'user', content: secret }] }));
  const [line] = usageLines().slice(before);
  // 1200 in, 300 out, 800 cache read, 100 cache write at Haiku 5.5 list prices
  const want = (1200 * 0.10 + 300 * 0.50 + 800 * 0.01 + 100 * 0.125) / 1e6;
  check('a Claude call logs model, step, tokens, cache tokens, cost and time', line?.backend === 'anthropic' && line.model === 'claude-haiku-5-5' && line.step === 'feed-select'
    && line.in === 1200 && line.out === 300 && line.cache_read === 800 && line.cache_write === 100 && Math.abs(line.usd - want) < 1e-9 && typeof line.ms === 'number', JSON.stringify(line));
  check('the usage line holds no prompt text and no address', !logged.some((l) => l.startsWith('[llm-usage]') && (l.includes(secret) || /10\.0\.0\./.test(l))));

  reset();
  const b2 = usageLines().length;
  await handleLLM(req(), 'views');
  check('a server caller is logged under its own name', usageLines().slice(b2)[0]?.step === 'views');
  const b3 = usageLines().length;
  await call(req({ step: 'Bad Step!' }));
  check('an unrecognised step is logged as "browser"', usageLines().slice(b3)[0]?.step === 'browser');

  reset(); claudeMode = 'refusal';
  const b4 = usageLines().length;
  await call(req({ step: 'thread-read' }));
  const ls = usageLines().slice(b4);
  check('a refusal is billed and logged, then Groq is logged at $0', ls.length === 2 && ls[0].backend === 'anthropic' && ls[0].status === 422 && ls[1].backend === 'groq' && ls[1].in === 500 && ls[1].out === 90 && ls[1].usd === 0, JSON.stringify(ls));

  reset(); claudeMode = 'overloaded';
  const b5 = usageLines().length;
  await call(req());
  check('an API error bills nothing, so only the Groq call is logged', usageLines().slice(b5).map((l) => l.backend).join() === 'groq');

  reset();
  process.env.ANTHROPIC_MODEL = 'claude-opus-5-5';
  claudeIterations = [
    { type: 'message', model: 'claude-opus-5-5', input_tokens: 1000, output_tokens: 10 },
    { type: 'fallback_message', model: 'claude-sonnet-5-5', input_tokens: 1000, output_tokens: 400 },
  ];
  const b6 = usageLines().length;
  await call(req({ step: 'quest-guide' }));
  const fb = usageLines().slice(b6);
  check('a server-side fallback logs each model at its own price', fb.length === 2 && fb[0].model === 'claude-opus-5-5' && fb[1].model === 'claude-sonnet-5-5'
    && Math.abs(fb[1].usd - (1000 * 2 + 400 * 10) / 1e6) < 1e-9, JSON.stringify(fb));
  claudeIterations = null; delete process.env.ANTHROPIC_MODEL;

  check('Haiku over 100K prompt tokens uses the long-prompt price', Math.abs(estimateUsd('anthropic', { model: 'claude-haiku-5-5', input: 150_000, output: 1000, cacheRead: 0, cacheWrite: 0 }) - (150_000 * 0.5 + 1000 * 2.5) / 1e6) < 1e-9);
  check('an unknown model gets no cost rather than a wrong one', estimateUsd('anthropic', { model: 'claude-mystery', input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }) === null);

  const sum = await usageSummary({ days: 1 });
  const fs = sum.byStep['feed-select'];
  check('running totals add up by step', fs?.calls === 1 && fs.input_tokens === 1200 && fs.output_tokens === 300 && fs.cache_read_tokens === 800 && fs.cache_write_tokens === 100 && Math.abs(fs.usd - Number(want.toFixed(4))) < 1e-9, JSON.stringify(fs));
  const hk = sum.byModel['anthropic:claude-haiku-5-5'];
  const gq = sum.byModel['groq:openai/gpt-oss-120b'];
  check('running totals split by model, Groq at $0', hk?.calls >= 5 && gq?.calls >= 6 && gq.usd === 0 && sum.totals.calls === Object.values(sum.byDay).reduce((n, d) => n + d.calls, 0), JSON.stringify({ hk, gq, t: sum.totals }));
}

// ---- 12. /api/usage is for the owner only ------------------------------------
{
  const { default: usageRoute } = await import('../server/routes/usage.js');
  const res = { code: 0, body: null, headers: {}, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; }, setHeader(k, v) { this.headers[k] = v; } };
  const pw = process.env.APP_PASSWORD; process.env.APP_PASSWORD = 'test-password';
  await usageRoute({ method: 'GET', headers: {}, query: {} }, res);
  if (pw === undefined) delete process.env.APP_PASSWORD; else process.env.APP_PASSWORD = pw;
  check('GET /api/usage without a signed-in owner is refused', res.code === 401 && !res.body?.totals, String(res.code));
}

// ---- 13. The key never reaches a log line or a reply -------------------------
check('the Anthropic key appears in no log line', !logged.some((l) => l.includes(KEY)));
check('no other network calls were made', calls.other.length === 0, calls.other.join(', '));

rmSync(DATA_DIR, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
