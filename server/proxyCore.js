// LLM proxy core — shared by the Vercel serverless function (api/llm.js)
// and the Vite dev-server middleware (vite.config.js).
//
// Two backends, chosen by which keys the server has:
// - Claude (server/anthropic.js), whenever ANTHROPIC_API_KEY is set. Groq is
//   then the backup, used when Claude errors, times out or declines. A few
//   server steps (GROQ_FIRST_DEFAULT below: the daily collection) ask Groq
//   first and keep Claude as their backup.
// - Groq's free tier (console.groq.com — no card required), when there is no
//   Anthropic key: an OpenAI-compatible chat-completions API.
// Either way the request/response shape here is OpenAI's: {model, messages,
// max_tokens} in, {choices[0].message.content} out; server/anthropic.js
// translates for Claude. Keys live only here, server-side. The browser talks
// to /api/llm; nothing key-shaped ever ships to the client.

import { claudeComplete, claudeForced, claudeFallbackOn, claudeModel } from './claudeCli.js';
import { anthropicComplete, hasAnthropicKey, anthropicModel } from './anthropic.js';
import { recordUsage, cleanStep } from './usage.js';

const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

// Only the models the demo actually uses are allowed through:
// - openai/gpt-oss-120b   — characterization, candidates, diff (plain text reasoning)
// - qwen/qwen3.8-27b      — vision, for image-artifact threads
// (groq/compound and llama-4-maverick were retired by Groq in 2026-09; web
// search now goes only through /api/search.)
const ALLOWED_MODELS = new Set([
  'openai/gpt-oss-120b',
  'qwen/qwen3.8-27b',
]);

const MAX_TOKENS_CAP = 2000;

// Basic per-IP rate limiting — this is a public demo, kept well inside Groq's
// free-tier rate limits (in the tens of RPM) rather than to guard against cost.
// In-memory and per-instance, adequate for a demo deploy; swap for a shared
// store (e.g. Upstash) if traffic ever outgrows a single instance.
const RATE_WINDOW_MS = 5 * 60 * 1000;
const RATE_MAX_REQUESTS = 300; // personal beta: a single feed costs ~12 calls (query + select per slot, retries), so 40 locked out one real user

const hits = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const entry = hits.get(ip);
  if (!entry || now - entry.windowStart > RATE_WINDOW_MS) {
    hits.set(ip, { windowStart: now, count: 1 });
    return false;
  }
  entry.count += 1;
  if (hits.size > 5000) {
    // Cheap cleanup so the map can't grow unbounded
    for (const [k, v] of hits) if (now - v.windowStart > RATE_WINDOW_MS) hits.delete(k);
  }
  return entry.count > RATE_MAX_REQUESTS;
}

const hasGroqKey = () => !!process.env.GROQ_API_KEY;

// Whether the server can answer model calls at all (Claude or Groq).
export function hasKey() {
  return hasAnthropicKey() || hasGroqKey();
}

// Which backend answers: 'anthropic' (Claude through the API), 'groq', or
// 'claude' (local `claude -p`, forced or as a fallback when the others are
// missing/down). Reported by /api/session.
export function llmBackends() {
  const cli = claudeFallbackOn() ? 'claude' : null;
  if (claudeForced()) return { primary: 'claude', fallback: null, claudeModel: claudeModel() };
  if (hasAnthropicKey()) {
    return { primary: 'anthropic', fallback: hasGroqKey() ? 'groq' : cli, anthropicModel: anthropicModel(), claudeModel: claudeModel() };
  }
  return {
    primary: hasGroqKey() ? 'groq' : (cli || 'none'),
    fallback: hasGroqKey() ? cli : null,
    claudeModel: claudeModel(),
  };
}

async function viaClaude(messages, why, step = null) {
  const t0 = Date.now();
  try {
    console.warn(`[llm] using claude -p (${claudeModel()}) — ${why}`);
    const json = await claudeComplete({ messages });
    // The local CLI reports no token counts; log the call alone.
    await recordUsage({ backend: 'claude-cli', step, parts: [{ model: claudeModel(), input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }], ms: Date.now() - t0 });
    return { status: 200, json };
  } catch (e) {
    console.error('[llm] claude -p failed:', e.message);
    return { status: 502, json: { error: { type: 'claude_cli_error', message: e.message } } };
  }
}

// Groq statuses that mean "Groq can't answer this right now" (not "your
// request is wrong"): auth/billing, rate limits, and server-side failures.
const GROQ_DOWN = (status) => status === 401 || status === 403 || status === 429 || status >= 500;

// Steps that ask Groq first and use Claude only as the backup. None by
// default: Claude scores the daily collection too (a few cents a rebuild).
// Setting GROQ_FIRST_STEPS=corpus-build moves the collection to Groq first;
// its free tier answers only a few calls a minute, though.
// GROQ_FIRST_STEPS (comma-separated) replaces the list when set.
const GROQ_FIRST_DEFAULT = [];
const groqFirst = (step) => (process.env.GROQ_FIRST_STEPS != null
  ? process.env.GROQ_FIRST_STEPS.split(',').map((x) => x.trim()).filter(Boolean)
  : GROQ_FIRST_DEFAULT).includes(step);

// After Groq says "too many requests", don't ask it again until it said to
// (retry-after), so a build scoring many items at once goes straight to the
// backup instead of paying a wasted round trip on every item.
let groqRestUntil = 0;
const groqResting = () => Date.now() < groqRestUntil;
// Groq's free tier answers only a few calls a minute, so at most this many go
// to it at once; a call that finds Groq busy goes straight to Claude rather
// than waiting. (GROQ_FIRST_CONCURRENCY raises it on a paid Groq tier.)
const GROQ_FIRST_CONCURRENCY = Math.max(1, Number(process.env.GROQ_FIRST_CONCURRENCY || 1));
let groqInFlight = 0;
const groqBusy = () => groqInFlight >= GROQ_FIRST_CONCURRENCY;
function noteGroqLimit(res) {
  const s = Number(res.headers?.get?.('retry-after'));
  groqRestUntil = Date.now() + (Number.isFinite(s) && s > 0 ? Math.min(s, 120) * 1000 : 20_000);
}

async function viaGroq({ model, max_tokens, messages, reasoning_effort }, step) {
  // Forward only the fields the demo needs — nothing else passes through.
  const forward = {
    model,
    max_completion_tokens: Math.min(Number(max_tokens) || 1000, MAX_TOKENS_CAP),
    messages,
  };
  // gpt-oss-120b spends completion tokens on its own chain-of-thought before
  // producing an answer; "low" keeps that overhead small so the tight 8K
  // TPM free-tier budget goes to the actual JSON output, not reasoning.
  if (reasoning_effort && ['openai/gpt-oss-120b'].includes(model)) {
    forward.reasoning_effort = reasoning_effort;
  }
  const t0 = Date.now();
  try {
    const res = await fetch(GROQ_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${process.env.GROQ_API_KEY}`,
      },
      body: JSON.stringify(forward),
    });
    const json = await res.json().catch(() => ({ error: { message: `Groq returned ${res.status} with a non-JSON body` } }));
    if (res.status === 429) noteGroqLimit(res);
    if (res.ok && json?.usage) {
      await recordUsage({
        backend: 'groq', step, ms: Date.now() - t0,
        parts: [{ model: json.model || model, input: Number(json.usage.prompt_tokens) || 0, output: Number(json.usage.completion_tokens) || 0, cacheRead: 0, cacheWrite: 0 }],
      });
    }
    return { status: res.status, json, down: GROQ_DOWN(res.status) };
  } catch (e) {
    console.error('[llm upstream error]', e?.name, e?.message, e?.cause?.code || e?.cause?.message || '');
    return { status: 502, json: { error: { type: 'upstream_error', message: e.message } }, down: true };
  }
}

async function viaAnthropic({ max_tokens, messages, reasoning_effort }, step) {
  const t0 = Date.now();
  const r = await anthropicComplete({ messages, max_tokens: Math.min(Number(max_tokens) || 1000, MAX_TOKENS_CAP), reasoning_effort });
  // Billed whether it answered or declined; errors and timeouts bill nothing.
  if (r.usage) await recordUsage({ backend: 'anthropic', step, parts: r.usage, ms: Date.now() - t0, status: r.ok ? 200 : r.status });
  return r;
}

// handleLLM(body, caller): `caller` is the client IP for /api/llm (rate
// limit) or a server caller's name ('views', 'corpus-build', …). The usage
// log's step is the browser's body.step, else the server caller's name.
export async function handleLLM(body, ip) {
  // (IP addresses never pass cleanStep; 'unknown' is the no-IP placeholder.)
  const serverCaller = ip !== 'unknown' && cleanStep(ip);
  const step = cleanStep(body?.step) || serverCaller || 'browser';
  // The per-address limit guards the public endpoint; the server's own
  // callers (a build scoring a few hundred items) have their own budgets.
  if (!serverCaller && rateLimited(ip)) {
    return {
      status: 429,
      json: { error: { type: 'rate_limited', message: 'Too many requests from this address — try again in a few minutes.' } },
    };
  }

  const { model, messages } = body || {};

  if (typeof model !== 'string' || !ALLOWED_MODELS.has(model)) {
    return { status: 400, json: { error: { type: 'model_not_allowed', message: `Model not allowed: ${model}` } } };
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return { status: 400, json: { error: { type: 'bad_request', message: 'messages must be a non-empty array.' } } };
  }

  if (claudeForced()) return viaClaude(messages, 'LLM_BACKEND=claude', step);

  // Groq first for the steps that prefer it, while Groq isn't resting after a
  // rate limit; Claude answers whatever Groq can't.
  if (hasGroqKey() && hasAnthropicKey() && groqFirst(step)) {
    if (!groqResting() && !groqBusy()) {
      groqInFlight++;
      let g;
      try { g = await viaGroq(body, step); } finally { groqInFlight--; }
      // (An empty answer, as when its reasoning used up the tokens, goes to Claude too.)
      if (g.status === 200 && g.json?.choices?.[0]?.message?.content) return { status: 200, json: g.json };
    }
    const r = await viaAnthropic(body, step);
    if (r.ok) return { status: 200, json: r.json };
    if (claudeFallbackOn()) return viaClaude(messages, `Groq busy, Claude API ${r.status}: ${String(r.message).slice(0, 80)}`, step);
    return { status: r.status, json: { error: { type: 'anthropic_error', message: r.message } } };
  }

  // Claude first when the server has an Anthropic key; Groq (then the local
  // CLI) only when Claude can't answer this one.
  if (hasAnthropicKey()) {
    const r = await viaAnthropic(body, step);
    if (r.ok) return { status: 200, json: r.json };
    if (hasGroqKey()) {
      console.warn(`[llm] Claude ${r.status}, using Groq: ${String(r.message).slice(0, 160)}`);
    } else if (claudeFallbackOn()) {
      return viaClaude(messages, `Claude API ${r.status}: ${String(r.message).slice(0, 80)}`, step);
    } else {
      return { status: r.status, json: { error: { type: 'anthropic_error', message: r.message } } };
    }
  }

  if (!hasGroqKey()) {
    if (claudeFallbackOn()) return viaClaude(messages, 'no GROQ_API_KEY', step);
    return {
      status: 503,
      json: { error: { type: 'no_api_key', message: 'GROQ_API_KEY is not configured on the server.' } },
    };
  }

  const g = await viaGroq(body, step);
  if (g.down && claudeFallbackOn()) return viaClaude(messages, `Groq ${g.status}: ${g.json?.error?.message?.slice(0, 80) || ''}`, step);
  return { status: g.status, json: g.json };
}

// --- Web search (Tavily) — retrieve→select slot filling ---------------------
// The slot pipeline was inverted 2026-07-14: instead of asking an LLM to
// produce an item WITH a URL (which confabulates URLs — they're arbitrary
// strings, not memorable structure), a real search API returns real results
// and the LLM only SELECTS among them and writes the marginalia. The key
// lives server-side in TAVILY_API_KEY; free tier ≈ 1000 searches/month.

const TAVILY_URL = 'https://api.tavily.com/search';

export function hasSearchKey() {
  return !!process.env.TAVILY_API_KEY;
}

export async function handleSearch(body, ip) {
  if (!hasSearchKey()) {
    return {
      status: 503,
      json: { error: { type: 'no_search_key', message: 'TAVILY_API_KEY is not configured on the server.' } },
    };
  }
  if (rateLimited(ip)) {
    return {
      status: 429,
      json: { error: { type: 'rate_limited', message: 'Too many requests from this address — try again in a few minutes.' } },
    };
  }
  const query = typeof body?.query === 'string' ? body.query.slice(0, 400) : '';
  if (!query.trim()) {
    return { status: 400, json: { error: { type: 'bad_request', message: 'query is required.' } } };
  }
  const maxResults = Math.min(Math.max(Number(body?.maxResults) || 6, 1), 10);

  try {
    const res = await fetch(TAVILY_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${process.env.TAVILY_API_KEY}`,
      },
      body: JSON.stringify({
        query,
        max_results: maxResults,
        search_depth: 'basic',
        include_answer: false,
        include_raw_content: false,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      return { status: res.status, json: { error: { type: 'search_upstream', message: data?.detail || data?.error || `Tavily error ${res.status}` } } };
    }
    // Normalize to the only fields the client needs. URLs pass through
    // VERBATIM — the whole point is that they were never model-generated.
    const results = (data.results || []).map((r) => ({
      title: r.title || '',
      url: r.url || '',
      snippet: (r.content || '').slice(0, 400),
    })).filter((r) => r.url);
    return { status: 200, json: { results } };
  } catch (e) {
    return { status: 502, json: { error: { type: 'search_upstream', message: e.message } } };
  }
}

// Raw Tavily call for server-side callers (the Promenade's "looking further",
// server/further.js), which keep their own limits. Same key, same verbatim
// URLs. → [{ title, url, snippet, score, published }]; throws on failure.
// `include_published_date` is what makes `published_date` come back at all.
// Without it Tavily returns the field only for topic "news", so every result
// here arrived with no date: the views could not weigh a 1997 transcript
// against a 2026 question, and server/further.js stamped every searched item
// with "now". It is the documented flag for a general search, and beta, so a
// null date stays normal and every caller must cope with one.
// startDate / endDate / timeRange filter on the publish date, server side.
export async function tavilySearch(query, {
  maxResults = 8, excludeDomains = [], timeoutMs = 10_000,
  startDate = null, endDate = null, timeRange = null,
} = {}) {
  if (!hasSearchKey()) throw Object.assign(new Error('TAVILY_API_KEY is not configured on the server.'), { type: 'no_search_key' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(TAVILY_URL, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.TAVILY_API_KEY}` },
      body: JSON.stringify({
        query: String(query).slice(0, 400),
        max_results: Math.min(Math.max(Number(maxResults) || 8, 1), 10),
        search_depth: 'basic',
        include_answer: false,
        include_raw_content: false,
        include_published_date: true,
        ...(excludeDomains.length ? { exclude_domains: excludeDomains } : {}),
        ...(startDate ? { start_date: startDate } : {}),
        ...(endDate ? { end_date: endDate } : {}),
        ...(timeRange ? { time_range: timeRange } : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.detail?.error || data?.detail || data?.error || `Tavily error ${res.status}`);
    return (data.results || []).map((r) => ({
      title: String(r.title || ''),
      url: String(r.url || ''),
      snippet: String(r.content || '').slice(0, 600),
      score: Number(r.score) || 0,
      published: r.published_date || null,
    })).filter((r) => r.url);
  } finally {
    clearTimeout(timer);
  }
}

// Exa: a search you describe in a sentence ("an op-ed arguing that…"), which
// answers with the passages of each page that fit the search, not only its
// opening lines. Same result shape as tavilySearch, so the ring lookup can use
// either. The key lives server-side in EXA_API_KEY.
const EXA_URL = 'https://api.exa.ai/search';

export function hasExaKey() {
  return !!process.env.EXA_API_KEY;
}

export async function exaSearch(query, {
  maxResults = 8, excludeDomains = [], timeoutMs = 10_000, passageChars = 900,
} = {}) {
  if (!hasExaKey()) throw Object.assign(new Error('EXA_API_KEY is not configured on the server.'), { type: 'no_search_key' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(EXA_URL, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': process.env.EXA_API_KEY },
      body: JSON.stringify({
        query: String(query).slice(0, 400),
        type: 'auto',
        numResults: Math.min(Math.max(Number(maxResults) || 8, 1), 10),
        ...(excludeDomains.length ? { excludeDomains } : {}),
        contents: { highlights: { maxCharacters: passageChars } },
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || data?.message || `Exa error ${res.status}`);
    return (data.results || []).map((r) => ({
      title: String(r.title || ''),
      url: String(r.url || ''),
      snippet: (Array.isArray(r.highlights) ? r.highlights : []).map((h) => String(h).replace(/\s+/g, ' ').trim()).filter(Boolean).join(' … ').slice(0, passageChars),
      score: Number(r.score) || 0,
      published: r.publishedDate || null,
    })).filter((r) => r.url);
  } finally {
    clearTimeout(timer);
  }
}

// Marginalia: a search engine built to favour small, independent,
// non-commercial sites (personal blogs, hobby pages, old-web essays) over the
// big commercial pages that keyword search ranks first. Same result shape as
// tavilySearch/exaSearch. MARGINALIA_API_KEY is optional: without one the
// shared "public" key is used, which Marginalia rate-limits across all its
// anonymous users, so a busy hour can answer 503/429. Marginalia gives free
// keys for non-commercial use by email. MARGINALIA_API_URL overrides the host.
const MARGINALIA_URL = () => (process.env.MARGINALIA_API_URL || 'https://api2.marginalia-search.com').replace(/\/$/, '');
export const marginaliaKey = () => process.env.MARGINALIA_API_KEY || 'public';
export function hasMarginalia() {
  return process.env.MARGINALIA_SEARCH !== 'off';
}

export async function marginaliaSearch(query, { maxResults = 8, timeoutMs = 8_000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const n = Math.min(Math.max(Number(maxResults) || 8, 1), 20);
    const url = `${MARGINALIA_URL()}/search?query=${encodeURIComponent(String(query).slice(0, 300))}&count=${n}`;
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'API-Key': marginaliaKey(), accept: 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data?.error || data?.message || `Marginalia error ${res.status}`), { status: res.status });
    return (data.results || []).map((r) => ({
      title: String(r.title || ''),
      url: String(r.url || ''),
      snippet: String(r.description || '').replace(/\s+/g, ' ').trim().slice(0, 600),
      score: Number(r.quality) || 0,
      published: null,
    })).filter((r) => /^https?:\/\//.test(r.url));
  } finally {
    clearTimeout(timer);
  }
}

// --- URL liveness check (shared by api/checkurl.js and the dev server) ------
// A feed item whose link 404s is worse than no item: the marginalia invariant
// promises the reader can inspect the source. LLM-produced URLs (especially
// from the knowledge fallback) are checked here before the item is accepted.

const CHECK_TIMEOUT_MS = 6000;

function extractYouTubeIdServer(url) {
  const patterns = [
    /youtube\.com\/watch\?v=([a-zA-Z0-9_-]{11})/,
    /youtu\.be\/([a-zA-Z0-9_-]{11})/,
    /youtube\.com\/embed\/([a-zA-Z0-9_-]{11})/,
    /youtube\.com\/shorts\/([a-zA-Z0-9_-]{11})/,
  ];
  for (const re of patterns) {
    const m = url.match(re);
    if (m) return m[1];
  }
  return null;
}

async function fetchWithTimeout(url, opts = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), CHECK_TIMEOUT_MS);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal, redirect: 'follow' });
  } finally {
    clearTimeout(t);
  }
}

export async function checkUrl(url) {
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) {
    return { ok: false, status: 0, reason: 'not_a_url' };
  }

  // DEADNESS REQUIRES STRONG EVIDENCE. This check runs from datacenter IPs,
  // where half the web answers with bot-wall statuses (400/401/403/406/429/
  // 5xx) for pages that open fine in a real browser. Rejecting an item costs
  // a slot; serving an unconfirmed link costs only an honest "link
  // unconfirmed" label. So: dead = HTTP 404/410 or a hard DNS/cert failure.
  // Everything else ambiguous = assumed alive, disclosed as unconfirmed.
  const DEAD_STATUSES = new Set([404, 410]);

  try {
    // YouTube: HEAD on a watch page returns 200 even for deleted videos, so
    // use oEmbed. oEmbed 404 = video gone (dead). oEmbed 401/403 = the video
    // EXISTS but disables embedding — alive, and common; never reject those.
    const ytId = extractYouTubeIdServer(url);
    if (ytId) {
      const res = await fetchWithTimeout(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${ytId}`)}&format=json`
      );
      if (res.ok) return { ok: true, status: res.status, reason: 'oembed_ok' };
      if (res.status === 404) return { ok: false, status: 404, reason: 'oembed_404' };
      return { ok: true, status: res.status, reason: 'oembed_ambiguous_assumed_alive' };
    }

    // Everything else: HEAD, then a GET second opinion before any dead
    // verdict (some origins 404 HEAD requests they'd happily GET).
    const ua = {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
    };
    let res = await fetchWithTimeout(url, { method: 'HEAD', headers: ua });
    if (!res.ok) {
      res = await fetchWithTimeout(url, { method: 'GET', headers: ua });
    }
    if (res.ok) return { ok: true, status: res.status, reason: 'ok' };
    if (DEAD_STATUSES.has(res.status)) {
      return { ok: false, status: res.status, reason: 'http_' + res.status };
    }
    return { ok: true, status: res.status, reason: 'bot_blocked_assumed_alive' };
  } catch (e) {
    // Network failure/timeout: DNS failure is a strong dead signal; a timeout
    // on a real site is not. Be conservative only about clearly-dead hosts.
    const msg = e?.cause?.code || e?.message || '';
    if (/ENOTFOUND|ECONNREFUSED|CERT|certificate/i.test(msg)) {
      return { ok: false, status: 0, reason: 'unreachable' };
    }
    return { ok: true, status: 0, reason: 'check_inconclusive' };
  }
}
