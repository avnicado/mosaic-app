// The views, live path: a question mapped on the server. Open to every
// signed-in user, so it is capped: per person per hour, and in total per day
// (the owner is not capped), and every answer is cached so a question is only
// ever paid for once.
//
//   1 Groq call   maps the question (the views, who holds them, the points they split on)
//   ≤8 searches   one per view and one per split question (Tavily, real results only)
//   2 Groq calls  side by side: one picks, for each view, pieces written by people
//                 who hold it; one picks, for each split question, pieces arguing
//                 each answer. Each says in a line what a piece argues; URLs are
//                 never model-written
//   link check    every picked page is opened; one that doesn't load is dropped
//
// Store: m2:views-demo  "v:<hash>" → JSON map   "d:<day>" / "ip:<ip>:<hour>" → counts

import { handleLLM, tavilySearch, hasSearchKey, hasKey, exaSearch, hasExaKey } from './proxyCore.js';
import { claudeFallbackOn } from './claudeCli.js';
import { hashGet, hashUpdate, hashIncr } from './store.js';
import { safeResultUrl } from './further.js';
import { hashString } from './corpus.js';
import { parseJSON, suggestedWaitMs } from '../src/engine/llm.js';
import { MAP_SYSTEM, PICK_SYSTEM, RING_PICK_SYSTEM, mapPrompt, pickPrompt, ringPickPrompt, normalizeMap, hostOf, titleDenies, notAnArgument, dateOf } from '../src/engine/viewsDemo.js';

export const DEMO_PER_DAY = Number(process.env.VIEWS_DEMO_PER_DAY || 60);
export const DEMO_PER_HOUR_PER_IP = Number(process.env.VIEWS_DEMO_PER_HOUR || 8);
const HASH = 'm2:views-demo';
const CACHE_TTL_S = 90 * 24 * 3600;
const THIN_TTL_S = 10 * 60;
const DEADLINE_MS = 55_000; // the function may run 60s (vercel.json)
const fail = (status, type, message) => Object.assign(new Error(message), { status, type });
const norm = (s) => String(s || '').toLowerCase().replace(/[?!.\s]+/g, ' ').trim();

const MAX_TRIES = 3;
const DRAFT_TTL_S = 30 * 60;
const draftGet = (key) => hashGet(HASH, `draft:${key}`);
// The store's TTL is on the whole hash, not a field, so a short one would wipe
// every cached map with it. A draft carries its own expiry instead.
const draftSet = (key, val) => hashUpdate(HASH, val === null ? { del: [`draft:${key}`] } : { set: { [`draft:${key}`]: val }, ttlSeconds: CACHE_TTL_S })
  .catch((e) => console.warn('[views-demo] draft write failed:', e.message));

export const liveReady = () => (hasKey() || claudeFallbackOn()) && hasSearchKey();

async function groqJSON({ system, prompt, maxTokens, deadline, llm }) {
  let tokens = maxTokens, last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const { status, json } = await llm({
      model: 'openai/gpt-oss-120b', reasoning_effort: 'low', max_tokens: tokens,
      messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }],
    }, 'views-demo');
    if (status === 200) {
      const text = json?.choices?.[0]?.message?.content;
      if (text) { try { return parseJSON(text); } catch (e) { last = e; } } else last = new Error('No content in model response');
      tokens = Math.min(Math.round(tokens * 1.3), 2000);
      continue;
    }
    const msg = json?.error?.message || `LLM ${status}`;
    last = new Error(msg);
    const wait = status === 429 ? (suggestedWaitMs(msg) ?? 8000) + 500 : status >= 500 ? 1500 : null;
    if (wait === null || Date.now() + wait > deadline - 12_000) break;
    await new Promise((r) => setTimeout(r, wait));
  }
  // Not truncated: a rate-limit message ends in the numbers that say which
  // budget ran out, and cutting it at 160 characters turned "Limit 200000"
  // into "Limit 2000". That cost an afternoon of reading the wrong limit.
  console.warn('[views-demo] model gave up:', String(last?.message || '').slice(0, 400));
  const err = fail(502, 'views_model', 'The mapping model did not answer just now. Try again in a minute, or open a ready example.');
  err.busy = /rate.?limit|tokens per minute|TPM|429|Please try again in/i.test(String(last?.message || ''));
  throw err;
}

const BAD_HOST = /(^|\.)(pinterest|facebook|instagram|tiktok|x|twitter|quora|amazon|ebay|linkedin|mapquest|yelp|yellowpages|tripadvisor|bbb|manta|zoominfo|crunchbase|glassdoor|indeed|reddit)\.(com|org)$/;
// A listing, map or directory page, not an argument: "…, Springfield, IL 62704 - MapQuest".
const LISTING_TITLE = /\b\d{5}(-\d{4})?\b.*\b(US|USA)\b|\b(MapQuest|Yelp|Yellow Pages|Phone Number)\b/i;
// notAnArgument: an encyclopaedia entry, a Q&A thread, a homework upload, a
// personal-platform post or a site's front page. A map's pieces are advocacy,
// and none of those can be anyone's argument. See src/engine/viewsDemo.js.
const usable = (r) => r?.url && safeResultUrl(r.url) && !BAD_HOST.test(hostOf(r.url)) && !notAnArgument(r.url) && (r.title || '').trim().length >= 8 && !LISTING_TITLE.test(r.title || '') && (r.snippet || '').trim().length >= 40;

// A page that debunks a claim states that claim before refuting it, and a
// search snippet carries both. The model read such a sentence as the page's own
// argument and cited National Geographic and TIME as arguing the moon landing
// was staged. So: when a page reads as a refutation, a pick from it is kept
// only if what it is said to argue reads as a refutation too. This drops some
// good mainstream sources as well; a wrong attribution costs more.
// Two lists, not one. The page side is broad, because on a settled question
// the topic words themselves ("hoax", "conspiracy") mark a page as being about
// the claim rather than for it. The line side must be narrow: those same topic
// words appear in a line that states the claim ("Hoax believers say the
// reflections come from studio lights"), and a shared list would wave it past.
const PAGE_REFUTES = /\b(debunk\w*|fact[- ]check\w*|conspiracy|conspiracies|hoax\w*|no evidence|false claim\w*|myth\w*|misleading|not true|disproven)\b/i;
const SAYS_REFUTES = /\b(debunk\w*|fact[- ]check\w*|no evidence|false claim\w*|not true|disproven|is a myth|was never)\b/i;
export function reportedNotArgued(result, says) {
  let path = '';
  try { path = new URL(result?.url || '').pathname.replace(/[-_/]+/g, ' '); } catch {}
  const page = `${result?.title || ''} ${result?.snippet || ''} ${path}`;
  return PAGE_REFUTES.test(page) && !SAYS_REFUTES.test(String(says || ''));
}

// A page whose title denies a claim, placed under the answer that makes the
// claim. The model read "Russia saw the enlargement of NATO as a threat to its
// security" in the snippet of an LSE piece titled "NATO enlargement is not to
// blame for Russia's war in Ukraine" and put it under "Yes, NATO provoked it":
// the snippet stated the view the page goes on to reject. So when the title
// denies something and the line it is cited for denies nothing, it is dropped.
// Like the guard above, this loses some good pages; a page on the wrong side
// costs more.
// (titleDenies lives in src/engine/viewsDemo.js: the page uses it too, on maps
// saved before it existed.)
// The model also says which answer the title alone argues; a page whose title
// argues the other answer is never placed under this one.
const titleAgainst = (p, side) => {
  const t = String(p?.title_side || '').trim().toUpperCase();
  return (side === 'left' && t === 'B') || (side === 'right' && t === 'A');
};
export const wrongSide = (p, r, side, says) => titleDenies(r, says) || titleAgainst(p, side);

// "The page states that X" → "X": a reason is the view's own point, not a note about a page.
export function tidyReason(v) {
  let t = String(v || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^(the|this) (page|article|study|review|report|piece|post|site|association|author|organi[sz]ation)\s+(states|says|argues|claims|shows|finds|notes|explains|suggests|contends)( that)?\s*/i, '');
  if (t) t = t[0].toUpperCase() + t.slice(1);
  return t.slice(0, 280);
}

async function searchAll(groups, search) {
  return Promise.all(groups.map(async (g) => {
    if (!g.search) return [];
    try {
      const rs = await search(g.search, { maxResults: 7, timeoutMs: 9000 });
      return rs.filter(usable).slice(0, 5);
    } catch (e) {
      console.warn('[views-demo] search failed:', e.message);
      return [];
    }
  }));
}

// Opens the page. Gone or broken (404, 410, 5xx, no answer) → false. A site
// that turns automated visitors away (401/403/429) is up, so it stays.
export async function linkLoads(url, { timeoutMs = 7000, fetchImpl = fetch } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      redirect: 'follow', signal: ctrl.signal,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; MosaicLinkCheck/1.0)', accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
    });
    try { await res.body?.cancel(); } catch {}
    return res.ok || [401, 403, 429].includes(res.status);
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

export async function mapLive(question, {
  ip = 'unknown', unlimited = false, now = Date.now(), llm = handleLLM,
  search = hasSearchKey() ? tavilySearch : null, check = linkLoads,
} = {}) {
  const q = String(question || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (q.length < 6) throw fail(400, 'bad_request', 'Type a question first.');
  const key = `v9:${hashString(norm(q))}`; // v9: a view gets only answers its own holders argue (v8: stakes, rings ordered shared to sharpest split)

  const cached = await hashGet(HASH, key).catch(() => null);
  if (cached) {
    try {
      const c = JSON.parse(cached);
      // A thin answer is held only briefly (see below).
      if (!c.thin || now - (c.at || 0) < THIN_TTL_S * 1000) return { ...c, cached: true };
    } catch {}
  }

  if (!search || !(hasKey() || claudeFallbackOn() || llm !== handleLLM)) {
    throw fail(503, 'live_off', 'Live mapping is not switched on here yet. The ready examples work.');
  }

  // A question part-way through (see the stages below) was already counted.
  let draft = null;
  try { draft = JSON.parse(await draftGet(key)); } catch {}
  if (draft && !(now - (draft.at || 0) < DRAFT_TTL_S * 1000)) draft = null;

  const hour = new Date(now).toISOString().slice(0, 13);
  if (!unlimited && !draft) {
    const mine = await hashIncr(HASH, `ip:${ip}:${hour}`, 1, CACHE_TTL_S).catch(() => 0);
    if (mine > DEMO_PER_HOUR_PER_IP) throw fail(429, 'views_rate', 'That’s a lot of new questions in an hour. Try again a little later, or open a ready example.');
    const used = await hashIncr(HASH, `d:${hour.slice(0, 10)}`, 1, CACHE_TTL_S).catch(() => 0);
    if (used > DEMO_PER_DAY) throw fail(429, 'views_daily_cap', 'Enough new questions have been mapped today. The ready examples still work.');
  }

  const deadline = now + DEADLINE_MS;
  // Stage one maps the question and searches; stage two picks the pages. The
  // Groq key has a small budget of tokens a minute (8K on gpt-oss-120b), shared
  // with everything else a new thread is doing, and the map and the two picks
  // together need more than that. Done in one request, the picks hit the limit
  // with too little time left to wait it out, so both were lost and contested
  // questions like Gaza or Ukraine came back "not enough articles". Now the
  // draft is kept, and when a pick can't run in time the answer is
  // { pending: true }: the client asks again and the picks get a fresh minute.
  if (!draft) {
    const raw = await groqJSON({ system: MAP_SYSTEM, prompt: mapPrompt(q), maxTokens: 2000, deadline, llm });
    const map = normalizeMap(raw, { question: q });
    const views = map.views.map((v) => ({ label: `"${v.name}": ${v.summary}`, search: v.search }));
    const rings = map.cruxes.map((c) => ({ search: `${c.question} ${map.question}`.slice(0, 200) }));
    const all = await searchAll([...views, ...rings], search);
    draft = { at: now, map, viewResults: all.slice(0, views.length), ringResults: all.slice(views.length), viewPicks: null, ringPicks: null, tries: 0 };
  }
  draft.tries += 1;
  const map = draft.map;
  const groups = map.views.map((v, i) => ({ label: `"${v.name}": ${v.summary}`, search: v.search, ref: v, results: draft.viewResults[i] || [] }));
  const rings = map.cruxes.map((c, i) => ({ crux: c, about: q, results: draft.ringResults[i] || [] }));
  const results = groups.map((g) => g.results);
  groups.forEach((g) => { g.ref.reasons = []; g.ref.sources = []; });
  rings.forEach((g) => { g.crux.reading = []; });
  // A quote counts only when every piece of it is in the result's own text. An
  // elided quote ("a … b") used to pass on its first 60 characters alone, which
  // let a made-up second half through.
  const quoteOf = (p, r) => {
    const quote = String(p?.quote || '').replace(/\s+/g, ' ').trim();
    if (!quote) return '';
    const hay = String(r.snippet || '').replace(/\s+/g, ' ');
    const parts = quote.split(/\s*(?:\.\.\.|…)\s*/).map((s) => s.trim()).filter((s) => s.length >= 8);
    return parts.length && parts.every((s) => hay.includes(s)) ? quote.slice(0, 200) : '';
  };
  const srcOf = (p, r) => ({
    title: String(r.title).slice(0, 200), url: r.url, outlet: String(p?.outlet || '').replace(/\s+/g, ' ').trim().slice(0, 80) || hostOf(r.url),
    author: '', date: dateOf(r), quote: quoteOf(p, r),
  });
  // A pick that could not run for lack of time or token budget, on a try that
  // can still be followed by another, leaves the draft waiting.
  let waiting = false;
  const lastTry = draft.tries >= MAX_TRIES;
  const timeLeft = () => Date.now() < deadline - 12_000;
  const runPick = async (field, enabled, call) => {
    if (draft[field] !== null || !enabled) { if (draft[field] === null && !enabled) draft[field] = []; return; }
    if (!timeLeft()) { if (lastTry) draft[field] = []; else waiting = true; return; }
    try {
      const out = await call();
      draft[field] = Array.isArray(out?.picks) ? out.picks : [];
    } catch (e) {
      console.warn(`[views-demo] ${field} failed (try ${draft.tries}):`, e.message);
      if (e.busy && !lastTry) waiting = true; else draft[field] = [];
    }
  };
  // One after the other, not side by side: run together they collided on the
  // Groq rate limit and one of the two was regularly lost.
  await runPick('viewPicks', results.some((r) => r.length), () => groqJSON({ system: PICK_SYSTEM, prompt: pickPrompt(groups), maxTokens: 1100, deadline, llm }));
  await runPick('ringPicks', rings.some((g) => g.results.length), () => groqJSON({ system: RING_PICK_SYSTEM, prompt: ringPickPrompt(rings), maxTokens: 1100, deadline, llm }));
  if (waiting) {
    await draftSet(key, JSON.stringify(draft));
    return { question: q, pending: true, at: now };
  }
  await draftSet(key, null);

  const picked = [];
  for (const p of draft.viewPicks) {
    const g = groups[Number(p?.group) - 1];
    const r = g?.results?.[Number(p?.result) - 1];
    if (!g || !r || g.ref.reasons.some((x) => x.sources[0].url === r.url) || g.ref.reasons.length >= 2) continue;
    const src = srcOf(p, r);
    const text = tidyReason(p.reason);
    if (reportedNotArgued(r, text || '') || titleDenies(r, text || '')) continue;
    g.ref.reasons.push({ text: text || (src.quote ? `“${src.quote}”` : `Makes the case at ${src.outlet}.`), sources: [src] });
    picked.push(src);
  }
  for (const p of draft.ringPicks) {
    const g = rings[Number(p?.group) - 1];
    const r = g?.results?.[Number(p?.result) - 1];
    const side = String(p?.side || '').trim().toUpperCase() === 'A' ? 'left' : String(p?.side || '').trim().toUpperCase() === 'B' ? 'right' : null;
    if (!g || !r || !side || g.crux.reading.some((x) => x.url === r.url) || g.crux.reading.filter((x) => x.side === side).length >= 2) continue;
    const says = tidyReason(p.says);
    if (!says || reportedNotArgued(r, says) || wrongSide(p, r, side, says)) continue;
    const src = { ...srcOf(p, r), side, says };
    g.crux.reading.push(src);
    picked.push(src);
  }
  // Every picked page must open.
  const ok = await Promise.all(picked.map((s) => check(s.url)));
  const dead = new Set(picked.filter((_, i) => !ok[i]).map((s) => s.url));
  for (const g of groups) g.ref.reasons = g.ref.reasons.filter((x) => !dead.has(x.sources[0].url));
  for (const g of rings) g.crux.reading = g.crux.reading.filter((x) => !dead.has(x.url));

  // Sourcing no longer decides which views survive. It used to: unsourced views
  // were dropped whenever two sourced ones remained and still split. That is
  // unsafe now that a picked page can be refused by the guard above. On a
  // settled question the mainstream view's sources are the ones most often
  // refused (a debunking page cited for it reads as a refutation), so the rule
  // could delete the consensus slice and leave only the denial views. An
  // unsourced view instead loses its "held by" line in the UI, and a map with
  // no source at all is thin.
  const cruxesFor = (vs) => {
    const ids = new Set(vs.map((v) => v.id));
    return map.cruxes
      .map((c) => ({ ...c, positions: Object.fromEntries(Object.entries(c.positions).filter(([id]) => ids.has(id))) }))
      .filter((c) => Object.values(c.positions).includes('left') && Object.values(c.positions).includes('right'));
  };
  const views = map.views.map(({ search: _s, ...v }) => v);
  const keep = new Set(views.map((v) => v.id));
  const cruxes = cruxesFor(views);

  let status = map.status;
  let thin = false;
  // A map with no source anywhere is the model's word and nothing else, so it
  // is not worth showing. It happened whenever both picking calls were lost.
  const anySource = views.some((v) => v.reasons.length) || cruxes.some((c) => c.reading.length);
  if (status === 'mapped' && (views.length < 2 || !cruxes.length || !anySource)) { status = 'none'; thin = true; }
  // The headline counts views; make it match the views that survived sourcing.
  const WORDS = ['', 'One', 'Two', 'Three', 'Four', 'Five'];
  const headline = String(map.headline || '').replace(/^(One|Two|Three|Four|Five|\d) main views/i, `${WORDS[views.length] || views.length} main views`);
  const out = {
    ...map, status, headline,
    views: status === 'mapped' ? views : [], cruxes: status === 'mapped' ? cruxes : [],
    wording: { ...map.wording, leansAwayFrom: map.wording.leansAwayFrom.filter((id) => keep.has(id)) },
    question: q, at: now, live: true, ...(thin ? { thin: true } : {}),
  };
  // A thin verdict is often a passing failure (a lost model call), so it is
  // held only briefly: long enough that a second click costs nothing, short
  // enough that trying again later still runs. That is checked on read; the
  // store's TTL covers the whole hash, and a short one here used to wipe every
  // cached map along with it.
  await hashUpdate(HASH, { set: { [key]: JSON.stringify(out) }, ttlSeconds: CACHE_TTL_S })
    .catch((e) => console.warn('[views-demo] cache write failed:', e.message));
  return out;
}

// What a ring's picking call is told on top of RING_PICK_SYSTEM. Shared by the
// first round and the second-chance round, so they cannot drift apart. The last
// two sentences come from the 2026-11-24 live test: on "Was it right for Israel
// to invade Gaza?" both pieces on the "it weakens Hamas" side were about
// Operation Cast Lead in 2008, and on "Should cities ban cars downtown?" a
// paper on banning petrol-engine sales after 2035 was placed under "Do bans
// significantly cut emissions?".
// A ring keeps up to RING_PER_ANSWER pieces an answer: each is a stone on the
// mandala, so a ring with more pieces reads as more laid (Gil, 2026-11-25:
// "we need more pieces, maybe the quality bar is too high"). The bar that
// stays is the one that kept wrong pages off: the right answer, the right
// event and period, and a page that argues rather than reports. What moved:
// more pieces an answer, a page may argue as part of a wider case, and more
// search results to choose from.
export const RING_PER_ANSWER = 4;
const PICK_EXTRA = `${RING_PICK_SYSTEM.replace('pick up to 2 results that argue answer A and up to 2 that argue answer B', `pick up to ${RING_PER_ANSWER} results that argue answer A and up to ${RING_PER_ANSWER} that argue answer B`)}

Pick every result that qualifies, up to that many: each one you pick is shown, and a side with more real pages is better. Never pick a page from a site that has nothing to do with the topic and only copies other outlets' articles. A news report of what someone decided or said argues that answer only if the page itself makes the case for it; a report that is critical of it, or only relays it, is not a pick. A page counts if it makes the case for that answer to the QUESTION, even as one part of a wider argument: it need not be wholly about this question. A page on a different question nearby (mild side effects, when the question is about serious ones) is not a pick. A page about a different event, a different war, a different policy or a different decade is not a pick either, however alike it reads: the QUESTION is about the one named in "About". If the page's own subject is not that one, pick none.`;

// ---- pieces on one ring's question, from each answer's side ----
// A ring tapped with too few checked articles: one search per answer
// ("<question> <answer>"), then one Groq call that keeps only results arguing
// answer A or B and says in a line what each argues (URLs never model-written),
// every kept page opened. Cached per (question, ring, answers), so a ring is
// paid for once. Capped per address and per day like the map itself.
export const RING_PER_DAY = Number(process.env.VIEWS_RING_PER_DAY || 300);
export const RING_PER_HOUR_PER_IP = Number(process.env.VIEWS_RING_PER_HOUR || 20);

// Exa matches a sentence that describes the page, so for each answer the model
// describes the article its advocates would write, not a string of keywords.
const EXA_QUERY_SYSTEM = 'You describe articles to find with a search engine that matches pages to a description. For one QUESTION with two opposite answers, A and B, describe for each answer the article that argues it: one sentence, as in "An op-ed arguing that…" or "A policy brief making the case that…", naming the specific claim that side makes, in that side\'s own terms. At most 25 words each. Name no person or organisation. Write TWO per answer: the first as above, and a second ("A2", "B2") describing a different kind of piece making the same case by another line of argument (another field, another kind of writer, another country\'s debate). Output ONLY valid JSON: {"A":"...","A2":"...","B":"...","B2":"..."}';

// engine: 'exa' (a search described in a sentence, answered with the passages
// that fit it) or 'tavily' (keyword search, opening snippet). Exa is the
// default wherever its key is set: on 5 rings of the 2026-11-25 test it found
// 36 pieces to Tavily's 21, with both answers filled on every ring and fewer
// weak picks. VIEWS_RING_SEARCH=tavily turns it back. When an Exa search
// fails, that one search is made on Tavily instead (fallback).
export async function ringSides(input, {
  ip = 'unknown', unlimited = false, now = Date.now(), llm = handleLLM,
  engine = process.env.VIEWS_RING_SEARCH !== 'tavily' && hasExaKey() ? 'exa' : 'tavily',
  search = engine === 'exa' ? (hasExaKey() ? exaSearch : null) : (hasSearchKey() ? tavilySearch : null),
  fallback = engine === 'exa' && hasSearchKey() ? tavilySearch : null, check = linkLoads,
} = {}) {
  const exa = engine === 'exa';
  const passage = exa ? 800 : 320;
  const s = (v, n) => String(v || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const q = s(input?.question, 300);
  const crux = { question: s(input?.crux?.question, 240), left: s(input?.crux?.left, 120), right: s(input?.crux?.right, 120) };
  // The views that give each answer, in their own words ("name: summary"):
  // what makes a search land on pages making that case rather than on the
  // most-read pages on the topic.
  const holders = (pos) => (Array.isArray(input?.holders?.[pos]) ? input.holders[pos] : []).slice(0, 3).map((h) => s(h, 160)).filter(Boolean).join(' ');
  if (q.length < 6 || crux.question.length < 6 || !crux.left || !crux.right) throw fail(400, 'bad_request', 'Missing the ring’s question or answers.');
  const have = new Set((Array.isArray(input?.have) ? input.have : []).slice(0, 20).map(String));
  // r12: up to four pieces an answer, a second search for any answer with
  // fewer than three. (r11: pages that cannot be anyone's argument dropped, and every piece
  // carries the standing of the page it came from.)
  const key = `r12${exa ? 'x' : ''}:${hashString([q, crux.question, crux.left, crux.right, holders('left'), holders('right')].map(norm).join('|'))}`;
  const cached = await hashGet(HASH, key).catch(() => null);
  if (cached) {
    try {
      const out = JSON.parse(cached);
      // A ring that found nothing is held only briefly. One in five rings comes
      // back empty after a full price of searches and model calls, and the
      // pop-up offers "Try again" in exactly that state, so a second tap used
      // to pay again. Long enough to make the retry free, short enough that
      // coming back tomorrow still looks.
      if (out.reading.length || now - (out.at || 0) < THIN_TTL_S * 1000) {
        return { ...out, reading: out.reading.filter((x) => !have.has(x.url)), cached: true };
      }
    } catch {}
  }
  if (!search || !(hasKey() || claudeFallbackOn() || llm !== handleLLM)) {
    throw fail(503, 'live_off', 'Finding pieces is not switched on here yet.');
  }
  const hour = new Date(now).toISOString().slice(0, 13);
  if (!unlimited) {
    const mine = await hashIncr(HASH, `rip:${ip}:${hour}`, 1, CACHE_TTL_S).catch(() => 0);
    if (mine > RING_PER_HOUR_PER_IP) throw fail(429, 'views_rate', 'That’s a lot of rings in an hour. Try again a little later.');
    const used = await hashIncr(HASH, `rd:${hour.slice(0, 10)}`, 1, CACHE_TTL_S).catch(() => 0);
    if (used > RING_PER_DAY) throw fail(429, 'views_daily_cap', 'Enough rings have been looked up today. Try again tomorrow.');
  }

  const deadline = now + DEADLINE_MS;
  // Content farms re-post others' articles under a "(2026)"-style title.
  const copied = (r) => /\((19|20)\d\d\)\s*$/.test(String(r.title || '').trim()) && !/\.(gov|edu)$/.test(hostOf(r.url));
  // A fact-check page states a claim to refute it, so it never argues an answer;
  // left in, it crowds out the pages that do on any contested side.
  const NOT_ARGUING = ['factcheck.org', 'factcheck.afp.com', 'snopes.com', 'politifact.com', 'fullfact.org', 'healthfeedback.org', 'science.feedback.org', 'leadstories.com', 'tavily.com'];
  // A search for the answer's bare words lands on the most-read pages on the
  // topic, which on a contested question mostly argue one side. So the model
  // first writes, for each answer, the search its own advocates' pages would
  // match, in their words (no names: a name finds pages about those people,
  // often fact-checks). On failure, the question and answer as they stand.
  let queries = {};
  try {
    const out = await groqJSON({
      system: exa ? EXA_QUERY_SYSTEM : 'You write web searches. For one QUESTION with two opposite answers, A and B, write for each answer the search that its own advocates\' articles, op-eds and reports would match. Search engines favour the most-read pages, which often argue only one side, so do not restate the answer or the question: use the specific terms, claims, data and examples that side\'s own writers use (the studies, datasets, harms, costs, cases or programs they cite). At most 10 words each. Name no person or organisation. Write TWO searches per answer: the first as above, and a second ("A2", "B2") that would find the same side through quite different words — another field\'s vocabulary, another kind of writer, another line of argument, another country\'s debate. The second must share no distinctive word with the first. Output ONLY valid JSON: {"A":"...","A2":"...","B":"...","B2":"..."}',
      prompt: `QUESTION: ${crux.question}\nAbout: ${q}\nA: ${crux.left}${holders('left') ? ` (held by: ${holders('left')})` : ''}\nB: ${crux.right}${holders('right') ? ` (held by: ${holders('right')})` : ''}`,
      maxTokens: 500, deadline, llm,
    });
    queries = { left: s(out?.A, 160), right: s(out?.B, 160), left2: s(out?.A2, 160), right2: s(out?.B2, 160) };
  } catch (e) {
    console.warn('[views-demo] ring queries failed:', e.message);
  }
  const sideSearch = async (answer, pos, alt = false) => {
    const written = queries[alt ? `${pos}2` : pos];
    const query = (written && written.length > 8 ? written : exa ? `An opinion piece arguing ${answer} on: ${crux.question}` : `${crux.question} ${answer}. ${holders(pos) || q}`).slice(0, 380);
    try {
      let rs;
      try {
        rs = await search(query, { maxResults: 10, timeoutMs: 9000, excludeDomains: NOT_ARGUING });
      } catch (e) {
        if (!fallback) throw e;
        console.warn('[views-demo] Exa search failed, using Tavily:', e.message);
        rs = await fallback(`${crux.question} ${answer}. ${holders(pos) || q}`.slice(0, 380), { maxResults: 10, timeoutMs: 9000, excludeDomains: NOT_ARGUING });
      }
      const hosts = new Set();
      return rs.filter(usable).filter((r) => !copied(r)).filter((r) => {
        const h = hostOf(r.url);
        if (hosts.has(h)) return false;
        hosts.add(h);
        return true;
      }).slice(0, 7);
    } catch (e) {
      console.warn('[views-demo] ring search failed:', e.message);
      return [];
    }
  };
  const [a, b] = await Promise.all([sideSearch(crux.left, 'left'), sideSearch(crux.right, 'right')]);
  // Both answers' results side by side in one list, each page once.
  const seen = new Set();
  const results = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    for (const r of [a[i], b[i]]) {
      if (r && !seen.has(r.url)) { seen.add(r.url); results.push(r); }
    }
  }
  const reading = [];
  // One page per URL, at most RING_PER_ANSWER per answer, and only for the answers asked
  // for. Returns how many it added.
  const takePicks = (picks, pool, sides) => {
    let added = 0;
    for (const p of Array.isArray(picks) ? picks : []) {
      const r = pool[Number(p?.result) - 1];
      const side = String(p?.side || '').trim().toUpperCase() === 'A' ? 'left' : String(p?.side || '').trim().toUpperCase() === 'B' ? 'right' : null;
      const says = tidyReason(p?.says);
      if (!r || !side || !sides.includes(side) || says.length < 12 || reportedNotArgued(r, says) || wrongSide(p, r, side, says)
        || reading.some((x) => x.url === r.url) || reading.filter((x) => x.side === side).length >= RING_PER_ANSWER) continue;
      const quote = String(p?.quote || '').replace(/\s+/g, ' ').trim();
      const hay = String(r.snippet || '').replace(/\s+/g, ' ');
      const parts = quote.split(/\s*(?:\.\.\.|…)\s*/).map((x) => x.trim()).filter((x) => x.length >= 8);
      reading.push({
        title: String(r.title).slice(0, 200), url: r.url,
        outlet: String(p?.outlet || '').replace(/\s+/g, ' ').trim().slice(0, 80) || hostOf(r.url),
        date: dateOf(r),
        quote: parts.length && parts.every((x) => hay.includes(x)) ? quote.slice(0, 200) : '',
        side, says,
      });
      added += 1;
    }
    return added;
  };
  if (results.length) {
    const out = await groqJSON({ system: PICK_EXTRA, prompt: ringPickPrompt([{ crux, about: q, results }], passage), maxTokens: 1000, deadline, llm });
    takePicks(out?.picks, results, ['left', 'right']);
  }
  // Both answers should have something. Half the rings in the 2026-11-24 run
  // came back with one answer carrying articles and the other carrying none,
  // which reads as a verdict on a page that makes none. So an answer left empty
  // gets one more go, with the second wording the query call wrote: different
  // words, another field's vocabulary, another country's debate. One more
  // search per empty answer and one more picking call, and only if there is
  // time left — never at the cost of what the first round already found.
  // Since stones are pieces, an answer with fewer than three gets the second
  // go too, not only an empty one.
  const emptySides = ['left', 'right'].filter((pos) => reading.filter((x) => x.side === pos).length < 3);
  if (emptySides.length && Date.now() < deadline - 16_000) {
    try {
      const more = await Promise.all(emptySides.map((pos) => sideSearch(pos === 'left' ? crux.left : crux.right, pos, true)));
      const pool = [];
      for (let i = 0; i < 7; i++) {
        for (const rs of more) {
          const r = rs[i];
          if (r && !seen.has(r.url)) { seen.add(r.url); pool.push(r); }
        }
      }
      if (pool.length && Date.now() < deadline - 13_000) {
        const second = await groqJSON({ system: `${PICK_EXTRA}\n\nOnly these answers still need pieces: ${emptySides.map((pos) => (pos === 'left' ? 'A' : 'B')).join(' and ')}. Pick nothing for any other answer. If none of these pages argues one of them, return an empty list: a side with fewer pieces is better than a page that does not argue it.`, prompt: ringPickPrompt([{ crux, about: q, results: pool }], passage), maxTokens: 900, deadline, llm });
        takePicks(second?.picks, pool, emptySides);
      }
    } catch (e) {
      console.warn('[views-demo] ring second pass failed:', e.message);
    }
  }
  const ok = await Promise.all(reading.map((x) => check(x.url)));
  const live = reading.filter((_, i) => ok[i]);
  const out = { reading: live, at: now };
  // An empty result is written too, and read back only for THIN_TTL_S above.
  await hashUpdate(HASH, { set: { [key]: JSON.stringify(out) }, ttlSeconds: CACHE_TTL_S }).catch((e) => console.warn('[views-demo] ring cache write failed:', e.message));
  return { ...out, reading: live.filter((x) => !have.has(x.url)) };
}
