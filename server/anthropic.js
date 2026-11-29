// Claude (Anthropic Messages API) as Mosaic's model, used whenever
// ANTHROPIC_API_KEY is set on the server. server/proxyCore.js calls this for
// every model request and falls back to Groq when Claude can't answer.
//
// Everything above this module speaks the OpenAI chat-completions shape
// (that is what Groq takes): {model, max_tokens, messages, reasoning_effort}
// in, {choices[0].message.content} out. This module translates both ways, so
// the browser, the views, the corpus scorer and the smoke tests stay as they
// are. The key is read here, server-side only, and is never logged.
//
// Env:
//   ANTHROPIC_API_KEY      turns Claude on (Groq becomes the backup)
//   ANTHROPIC_MODEL        model id; default below
//   ANTHROPIC_EFFORT       low | medium | high | xhigh | max; overrides the
//                          per-request effort (default: the request's
//                          reasoning_effort, else "low")
//   ANTHROPIC_FALLBACKS    "off" turns off Anthropic's server-side refusal
//                          fallback (see fallbacksFor below)
//   ANTHROPIC_TIMEOUT_MS   per-request timeout (default 40000)

import Anthropic from '@anthropic-ai/sdk';

export const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-5-5';

export const hasAnthropicKey = () => !!process.env.ANTHROPIC_API_KEY;
export const anthropicModel = () => String(process.env.ANTHROPIC_MODEL || '').trim() || DEFAULT_ANTHROPIC_MODEL;

// The Vercel function may run 60s (vercel.json), and the views routes work to
// a 52s deadline. No SDK retries: when Claude errors, proxyCore goes straight
// to Groq, and the callers' own retry loops handle the rest.
const TIMEOUT_MS = Number(process.env.ANTHROPIC_TIMEOUT_MS) || 40_000;
const MAX_RETRIES = 0;

// Thinking can't be switched off on the current Claude models, and thinking
// tokens count against max_tokens. The callers size max_tokens for the answer
// alone (Groq's gpt-oss at "low" reasoning), so Claude gets this much extra
// room on top for its thinking. Only generated tokens are billed, not the cap.
const THINKING_HEADROOM = 4000;
const MAX_TOKENS_CEILING = 16000;

const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

let client = null;
let clientKey = null;
function getClient() {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!client || clientKey !== apiKey) {
    client = new Anthropic({
      apiKey,
      timeout: TIMEOUT_MS,
      maxRetries: MAX_RETRIES,
      // Resolved per call, so a stubbed globalThis.fetch (smoke tests) is used.
      fetch: (...args) => globalThis.fetch(...args),
    });
    clientKey = apiKey;
  }
  return client;
}

// Older Claude models (Haiku 4.5, Sonnet 4.5 and before) reject `effort`.
const takesEffort = (model) => !/claude-(3|haiku-4|sonnet-4-5|sonnet-4-0|opus-4-5|opus-4-1|opus-4-0)/.test(model);

// Server-side refusal fallback: if Claude's safety classifier declines a
// request, Anthropic re-runs it on another Claude model inside the same call
// ("default" picks that model by the kind of refusal). Only the newest models
// take it. A refusal that survives it still falls back to Groq in proxyCore.
function fallbacksFor(model) {
  if (process.env.ANTHROPIC_FALLBACKS === 'off') return null;
  return /^claude-(fable-5-2|fable-5-1|opus-5-5|opus-5|sonnet-5-5)$/.test(model) ? 'default' : null;
}

const textOf = (content) => (typeof content === 'string'
  ? content
  : (Array.isArray(content) ? content : []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n'));

// One OpenAI content part → one Claude content block (or null to drop it).
function toBlock(part) {
  if (typeof part === 'string') return part ? { type: 'text', text: part } : null;
  if (part?.type === 'text') return part.text ? { type: 'text', text: String(part.text) } : null;
  if (part?.type === 'image_url') {
    const url = String(part.image_url?.url || '');
    const data = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(url);
    if (data) return { type: 'image', source: { type: 'base64', media_type: data[1] === 'image/jpg' ? 'image/jpeg' : data[1], data: data[2] } };
    if (/^https?:\/\//i.test(url)) return { type: 'image', source: { type: 'url', url } };
  }
  return null;
}

// OpenAI-shaped messages → {system, messages} for the Messages API.
export function toAnthropicMessages(messages) {
  const system = messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).filter(Boolean).join('\n\n');
  const out = [];
  for (const m of messages) {
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    const content = typeof m.content === 'string'
      ? m.content
      : (Array.isArray(m.content) ? m.content.map(toBlock).filter(Boolean) : []);
    if (!content.length) continue;
    out.push({ role: m.role, content });
  }
  // The Messages API needs a user turn first, and the current models refuse
  // a trailing assistant turn (prefill). Mosaic sends neither, but guard.
  while (out.length && out[0].role !== 'user') out.shift();
  while (out.length && out[out.length - 1].role !== 'user') out.pop();
  return { system, messages: out };
}

// Billed tokens per model for one response, for the usage log. When a
// server-side fallback ran, each model's share comes from usage.iterations;
// otherwise it is the top-level usage, billed at the model that answered.
// Thinking tokens are part of output_tokens.
const tokensOf = (u, model) => ({
  model,
  input: Number(u?.input_tokens) || 0,
  output: Number(u?.output_tokens) || 0,
  cacheRead: Number(u?.cache_read_input_tokens) || 0,
  cacheWrite: Number(u?.cache_creation_input_tokens) || 0,
});
function usageParts(res, requested) {
  const its = Array.isArray(res.usage?.iterations) ? res.usage.iterations : [];
  if (its.some((it) => it?.type === 'fallback_message')) {
    return its.filter((it) => it?.type === 'message' || it?.type === 'fallback_message')
      .map((it) => tokensOf(it, it.model || requested));
  }
  return [tokensOf(res.usage, res.model || requested)];
}

const FINISH = { end_turn: 'stop', stop_sequence: 'stop', max_tokens: 'length', refusal: 'content_filter' };

// → { ok: true, json } in the OpenAI completion shape, or
//   { ok: false, status, message } when Claude can't answer.
export async function anthropicComplete({ messages, max_tokens, reasoning_effort }) {
  const model = anthropicModel();
  const { system, messages: convo } = toAnthropicMessages(messages);
  if (!convo.length) return { ok: false, status: 400, message: 'No user message to send to Claude.' };

  const answerTokens = Math.max(Number(max_tokens) || 1000, 1);
  const params = {
    model,
    max_tokens: Math.min(answerTokens + THINKING_HEADROOM, MAX_TOKENS_CEILING),
    messages: convo,
  };
  // The system prompts repeat across calls (one per pipeline step), so mark
  // them for caching; prefixes below the model's minimum simply don't cache.
  if (system) params.system = [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];

  const effort = EFFORTS.has(process.env.ANTHROPIC_EFFORT) ? process.env.ANTHROPIC_EFFORT
    : EFFORTS.has(reasoning_effort) ? reasoning_effort : 'low';
  if (takesEffort(model)) params.output_config = { effort };

  const fallbacks = fallbacksFor(model);
  try {
    const api = getClient();
    const res = fallbacks
      ? await api.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks })
      : await api.messages.create(params);

    const usage = usageParts(res, model);
    if (res.stop_reason === 'refusal') {
      const why = res.stop_details?.category ? ` (${res.stop_details.category})` : '';
      return { ok: false, status: 422, message: `Claude declined this request${why}.`, usage };
    }
    const text = (res.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
    return {
      ok: true,
      json: {
        id: res.id,
        object: 'chat.completion',
        model: res.model,
        backend: 'anthropic',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: FINISH[res.stop_reason] || 'stop' }],
        usage: {
          prompt_tokens: res.usage?.input_tokens ?? 0,
          completion_tokens: res.usage?.output_tokens ?? 0,
          cache_read_tokens: res.usage?.cache_read_input_tokens ?? 0,
          cache_write_tokens: res.usage?.cache_creation_input_tokens ?? 0,
        },
      },
      usage,
    };
  } catch (e) {
    if (e instanceof Anthropic.APIConnectionTimeoutError) return { ok: false, status: 504, message: 'Claude timed out.' };
    if (e instanceof Anthropic.APIConnectionError) return { ok: false, status: 502, message: `Claude unreachable: ${e.message}` };
    if (e instanceof Anthropic.APIError) {
      const message = e.error?.error?.message || e.message || `Claude error ${e.status}`;
      return { ok: false, status: e.status || 502, message };
    }
    return { ok: false, status: 502, message: e?.message || 'Claude request failed.' };
  }
}
