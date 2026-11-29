// Corpus builder — shared by the build-time script (scripts/build-corpus.mjs,
// writes the committed public/corpus.json fallback) and the daily refresh
// (api/corpus.js, run by Vercel Cron), so the Promenade stays fresh without a
// redeploy. Same sources, same scoring rules (src/scoring.js) either way.

import { scoreItem, DOMAINS, SLOTS } from '../src/scoring.js';
import { handleLLM } from './proxyCore.js';
import { takeTally } from './usage.js';
import { lengthFromFeedHtml, measureMany } from './length.js';
import { withLength } from '../src/length.js';

const TARGET = Number(process.env.CORPUS_TARGET || 260); // ~200-400 per spec
// Hacker News is mostly technology, and its top stories used to be a third of
// the pool, so it set the whole Promenade's balance. It now has a fixed share;
// a lean that goes deeper into a technology part searches Hacker News for more
// (server/further.js), so tech readers still get depth.
const HN_MAX = Number(process.env.CORPUS_HN_MAX || 36);
const PER_FEED = Number(process.env.CORPUS_PER_FEED || 20); // read at most this many from each feed
const FEED_TIMEOUT_MS = Number(process.env.CORPUS_FEED_TIMEOUT_MS || 8000);
// Scoring runs this many model calls at once, and stops asking the model this
// long after the build started (what is left gets the keyword rules), so
// gather + scoring + saving fits inside Vercel's 60s.
const SCORE_CONCURRENCY = Math.max(1, Number(process.env.CORPUS_SCORE_CONCURRENCY || 24));
const SCORE_BUDGET_MS = Number(process.env.CORPUS_SCORE_BUDGET_MS || 45_000);
const CLASSIFY_TIMEOUT_MS = Number(process.env.CORPUS_CLASSIFY_TIMEOUT_MS || 15_000);
// English feed pieces first, then Hebrew, then Hacker News.
const rank = (it) => (it.source === 'Hacker News' ? 2 : it.lang === 'he' ? 1 : 0);
function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out`)), ms); })])
    .finally(() => clearTimeout(t));
}

// Deliberately spread sources — 6-10 topic areas with clean public feeds, so the
// diversity constraint has real spread to enforce. HN is the reliable backbone
// (real votes/comments); the RSS feeds pull the corpus off tech-only ground.
const RSS_SOURCES = [
  { url: 'https://www.quantamagazine.org/feed/', source: 'Quanta Magazine', hint: 'science' },
  { url: 'https://aeon.co/feed.rss', source: 'Aeon', hint: 'philosophy & ideas' },
  { url: 'https://nautil.us/feed/', source: 'Nautilus', hint: 'science' },
  { url: 'https://www.thisiscolossal.com/feed/', source: 'Colossal', hint: 'arts & culture' },
  { url: 'https://www.atlasobscura.com/feeds/latest', source: 'Atlas Obscura', hint: 'history' },
  { url: 'https://www.propublica.org/feed/main', source: 'ProPublica', hint: 'society & politics' },
  { url: 'https://feeds.arstechnica.com/arstechnica/science', source: 'Ars Technica Science', hint: 'science' },
  { url: 'https://www.smithsonianmag.com/rss/latest_articles/', source: 'Smithsonian', hint: 'history' },
  // Added 2026-11-29 for the fields that had one source or none. Each feed was
  // checked that day to load as RSS/Atom with recent, free-to-read posts.
  { url: 'https://aperiodical.com/feed/rss/', source: 'The Aperiodical', hint: 'math & abstraction' },
  { url: 'https://chalkdustmagazine.com/feed/', source: 'Chalkdust', hint: 'math & abstraction' },
  { url: 'https://www.lichess.org/@/lichess/blog.atom', source: 'Lichess', hint: 'sport & play' },
  { url: 'https://feeds.feedblitz.com/marginalrevolution', source: 'Marginal Revolution', hint: 'business & economics' },
  { url: 'https://conversableeconomist.com/feed/', source: 'Conversable Economist', hint: 'business & economics' },
  { url: 'https://econlib.org/?feed=rss', source: 'EconLog', hint: 'business & economics' },
  { url: 'https://makezine.com/feed/', source: 'Make:', hint: 'craft & making' },
  { url: 'https://www.mortiseandtenonmag.com/blogs/blog.atom', source: 'Mortise & Tenon', hint: 'craft & making' },
  { url: 'https://feeds.feedburner.com/core77/blog', source: 'Core77', hint: 'craft & making' },
  { url: 'https://psyche.co/feed', source: 'Psyche', hint: 'health & mind' },
  { url: 'https://www.knowablemagazine.org/rss', source: 'Knowable Magazine', hint: 'health & mind' },
  { url: 'https://news.mongabay.com/feed/', source: 'Mongabay', hint: 'nature & environment' },
  { url: 'https://e360.yale.edu/feed.xml', source: 'Yale Environment 360', hint: 'nature & environment' },
  // From ooh.directory's lists (exports Gil downloaded), checked the same way.
  { url: 'https://thonyc.wordpress.com/feed/', source: 'The Renaissance Mathematicus', hint: 'math & abstraction' },
  { url: 'https://statmodeling.stat.columbia.edu/feed/', source: 'Statistical Modeling, Causal Inference, and Social Science', hint: 'math & abstraction' },
  { url: 'https://johnquiggin.com/feed/', source: 'John Quiggin', hint: 'business & economics' },
  { url: 'https://kk.org/cooltools/feed/', source: 'Cool Tools', hint: 'craft & making' },
  { url: 'https://datacolada.org/feed', source: 'Data Colada', hint: 'health & mind' },
  { url: 'https://blog.zarfhome.com/feeds/posts/default', source: 'Zarf Updates', hint: 'sport & play' },
  { url: 'https://www.nordiclarp.org/feed/', source: 'Nordic Larp', hint: 'sport & play' },
  { url: 'https://www.johndcook.com/blog/feed/', source: 'John D. Cook', hint: 'math & abstraction' },
  { url: 'https://blog.tanyakhovanova.com/feed/', source: "Tanya Khovanova's Math Blog", hint: 'math & abstraction' },
  { url: 'https://string-or-nothing.com/feed/', source: 'String-Or-Nothing', hint: 'craft & making' },
];

// Personal blogs from Kagi's Small Web list (github.com/kagisearch/smallweb,
// about 44,600 hand-submitted, ad-free, one-author blogs). Tested 2026-11-29:
// of 625 feeds sampled, 560 parsed, 158 posted 3+ times in 90 days, and these
// were the ones whose recent posts a quality read (Claude Haiku) rated 4-5 of 5,
// leaving out most of the technology ones, since Hacker News covers that.
// A few are read each day, in turn, so they add voices without swamping the
// outlets above: SMALLWEB_DAILY feeds, at most SMALLWEB_PER_FEED recent posts
// each and SMALLWEB_MAX in all, inside the same TARGET.
const SMALLWEB_SOURCES = [
  { url: 'https://tritonstation.com/feed/', source: 'Triton Station', hint: 'science' },
  { url: 'https://jmcscientificconsulting.com/feed/', source: 'JMC Scientific Consulting', hint: 'science' },
  { url: 'https://reconnaissance.robincoenen.de/rss/', source: 'Reconnaissance', hint: 'arts & culture' },
  { url: 'https://transactionswithbeauty.com/home?format=rss', source: 'Transactions with Beauty', hint: 'arts & culture' },
  { url: 'https://silverscreenings.org/feed/', source: 'Silver Screenings', hint: 'arts & culture' },
  { url: 'https://frankonfraud.com/feed/', source: 'Frank on Fraud', hint: 'business & economics' },
  { url: 'https://www.plainfinance.net/rss/', source: 'Plain Finance', hint: 'craft & making' },
  { url: 'https://gamesbymason.com/feed.xml', source: 'Games by Mason', hint: 'craft & making' },
  { url: 'https://diyps.org/feed/', source: 'DIYPS', hint: 'health & mind' },
  { url: 'https://www.swantower.com/feed/', source: 'Swan Tower', hint: 'history' },
  { url: 'https://www.irwincollier.com/feed/', source: 'Economics in the Rear-view Mirror', hint: 'history' },
  { url: 'https://www.justinmath.com/feed.xml', source: 'Justin Math', hint: 'math & abstraction' },
  { url: 'https://avishek.net/feed.xml', source: 'avishek.net', hint: 'math & abstraction' },
  { url: 'https://robjhyndman.com/index.xml', source: 'Rob J Hyndman', hint: 'math & abstraction' },
  { url: 'https://datascienceconfidential.github.io/feed.xml', source: 'Data Science Confidential', hint: 'math & abstraction' },
  { url: 'https://urbannature.blog/feed/', source: 'Urban Nature', hint: 'nature & environment' },
  { url: 'https://www.autodidacts.io/rss/', source: 'The Autodidacts', hint: 'philosophy & ideas' },
  { url: 'https://serendipities.blog/feed/', source: 'Serendipities', hint: 'philosophy & ideas' },
  { url: 'https://www.geoffmulgan.com/blog?format=rss', source: 'Geoff Mulgan', hint: 'society & politics' },
  { url: 'https://leonfurze.com/feed/', source: 'Leon Furze', hint: 'society & politics' },
  { url: 'https://micahflee.com/rss/', source: 'Micah Lee', hint: 'technology' },
  { url: 'https://qsantos.fr/feed/', source: 'qsantos.fr', hint: 'technology' },
];
const SMALLWEB_DAILY = Number(process.env.SMALLWEB_DAILY || 12);
const SMALLWEB_PER_FEED = Number(process.env.SMALLWEB_PER_FEED || 3);
const SMALLWEB_MAX = Number(process.env.SMALLWEB_MAX || 24);
const SMALLWEB_RECENT_DAYS = Number(process.env.SMALLWEB_RECENT_DAYS || 45);
// Today's turn of the list: SMALLWEB_DAILY feeds, starting further along it
// each day, so every feed comes round every couple of days.
export function smallwebToday(now = Date.now(), list = SMALLWEB_SOURCES, n = SMALLWEB_DAILY) {
  if (!list.length || n <= 0) return [];
  const day = Math.floor(now / 864e5);
  const start = (day * n) % list.length;
  return Array.from({ length: Math.min(n, list.length) }, (_, i) => list[(start + i) % list.length]);
}

// Hebrew outlets, for readers who use Mosaic in Hebrew (the Promenade shows
// them first in Hebrew and never in English). Gathered on top of the English
// pool, with their own cap, so the English pool is the same as before.
// Each feed was checked by hand to be a working RSS feed of Hebrew pieces.
const HE_RSS_SOURCES = [
  { url: 'https://alaxon.co.il/feed/', source: 'אלכסון', hint: 'philosophy & ideas' },
  { url: 'https://hashiloach.org.il/feed/', source: 'השילוח', hint: 'philosophy & ideas' },
  { url: 'https://www.erev-rav.com/feed/', source: 'ערב רב', hint: 'arts & culture' },
  { url: 'https://www.zman.co.il/feed/', source: 'זמן ישראל', hint: 'society & politics' },
  { url: 'https://www.ha-makom.co.il/feed/', source: 'המקום הכי חם בגיהנום', hint: 'society & politics' },
];
const HE_PER_FEED = Number(process.env.CORPUS_HE_PER_FEED || 20);

// ---- fetch helpers ----------------------------------------------------------
const UA = { 'user-agent': 'MosaicCorpusBot/1.0 (+https://mosaic.example)' };
// Every fetch has a timeout, so one slow feed can't hold the build past the
// serverless limit.
const timed = (ms) => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined);
async function getJSON(url, ms = FEED_TIMEOUT_MS) {
  const res = await fetch(url, { headers: UA, signal: timed(ms) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}
async function getText(url, ms = FEED_TIMEOUT_MS) {
  const res = await fetch(url, { headers: UA, signal: timed(ms) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.text();
}

// ---- Hacker News ------------------------------------------------------------
async function pullHN(n) {
  const ids = await getJSON('https://hacker-news.firebaseio.com/v0/topstories.json');
  // A few spare, since some top stories are jobs or have no title.
  const slice = ids.slice(0, Math.ceil(n * 1.25));
  const items = [];
  // Modest concurrency to be polite to the API.
  const CHUNK = 15;
  for (let i = 0; i < slice.length && items.length < n; i += CHUNK) {
    const batch = slice.slice(i, i + CHUNK);
    const got = await Promise.all(batch.map((id) =>
      getJSON(`https://hacker-news.firebaseio.com/v0/item/${id}.json`, 5000).catch(() => null)));
    for (const it of got) {
      if (items.length >= n) break;
      if (!it || it.type !== 'story' || !it.title) continue;
      items.push({
        id: `hn-${it.id}`,
        title: decodeEntities(it.title),
        excerpt: it.text ? stripTags(decodeEntities(it.text)).slice(0, 400) : '',
        url: it.url || `https://news.ycombinator.com/item?id=${it.id}`,
        source: 'Hacker News',
        timestamp: (it.time || 0) * 1000,
        engagement: { votes: it.score || 0, comments: it.descendants || 0 },
        engagementModeled: false,
        _hint: 'technology', // source prior for title-only HN links
      });
    }
  }
  return items;
}

// ---- RSS / Atom (dependency-free parse) -------------------------------------
function decodeEntities(s = '') {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&#x27;/g, "'")
    .replace(/&nbsp;/g, ' ').replace(/&#8217;/g, '’').replace(/&#8216;/g, '‘')
    .replace(/&#8220;/g, '“').replace(/&#8221;/g, '”').replace(/&hellip;/g, '…');
}
function stripTags(s = '') { return s.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(); }
function firstTag(block, tag) {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  if (!m) return '';
  return decodeEntities(m[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')).trim();
}
function atomLink(block) {
  const m = /<link[^>]*href="([^"]+)"[^>]*\/?>/i.exec(block);
  return m ? m[1] : '';
}

async function pullRSS({ url, source, hint }, cap = 20) {
  const xml = await getText(url);
  const isAtom = /<feed[\s>]/i.test(xml) && !/<rss[\s>]/i.test(xml);
  const blocks = isAtom
    ? xml.split(/<entry[\s>]/i).slice(1)
    : xml.split(/<item[\s>]/i).slice(1);
  const items = [];
  for (const b of blocks.slice(0, cap)) {
    const title = firstTag(b, 'title');
    const link = isAtom ? atomLink(b) : firstTag(b, 'link');
    if (!title || !link) continue;
    const desc = stripTags(firstTag(b, isAtom ? 'summary' : 'description')
      || firstTag(b, 'content') || firstTag(b, 'content:encoded'));
    // A feed that carries the whole piece tells us its length for free.
    const full = lengthFromFeedHtml(firstTag(b, 'content:encoded') || (isAtom ? firstTag(b, 'content') : ''));
    const dateStr = firstTag(b, 'pubDate') || firstTag(b, 'updated') || firstTag(b, 'published');
    const ts = dateStr ? Date.parse(dateStr) : Date.now();
    const id = `rss-${hashString(link)}`;
    items.push({
      id,
      title,
      // Drop WordPress feed boilerplate ("The post X appeared first on Y.").
      excerpt: desc.replace(/\s*The (post|article) .{0,300}? appeared first on .{0,120}$/i, '').replace(/\s*(הפוסט|הכתבה|המאמר) .{0,300}? הופיע(ה)? לראשונה ב.{0,120}$/, '').replace(/\s*Do stories and artists like this matter to you\?.*$/i, '').trim().slice(0, 400),
      url: link,
      source,
      timestamp: Number.isNaN(ts) ? Date.now() : ts,
      // RSS feeds don't expose votes/comments. To make the engagement column
      // realistic (and the contrast honest), model a plausible popularity from a
      // deterministic hash + recency. Flagged so the page can disclose it.
      engagement: modelEngagement(id, ts),
      engagementModeled: true,
      ...(full || {}),
      _hint: hint,
    });
  }
  return items;
}

export function modelEngagement(seed, ts) {
  const h = hashString(seed);
  const ageDays = Math.max(0, (Date.now() - (ts || Date.now())) / 8.64e7);
  const freshness = Math.max(0.2, 1 - ageDays / 21);
  return {
    votes: Math.round((20 + (h % 380)) * freshness),
    comments: Math.round((3 + (h % 90)) * freshness),
  };
}

export function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return Math.abs(h);
}

// ---- LLM classifier transport ------------------------------------------------
// Goes through the SAME proxy every other LLM call on the site uses
// (server/proxyCore.js: Claude, with Groq as the backup) instead of a
// separate Groq-only key check — so corpus scoring
// works wherever the rest of the site's LLM calls already work, with no
// extra env flag to remember. In-process call (no HTTP hop): this module
// already runs inside the same serverless function as /api/llm.
// classifyWithLLM() in scoring.js already catches a throw here and falls
// back to the deterministic heuristic per item, so a backend outage never
// stops the corpus from building — it just scores heuristically that day.
export function makeClassifier(caller = 'corpus-build') {
  return async (prompt) => {
    const { status, json } = await handleLLM({
      model: 'openai/gpt-oss-120b',
      reasoning_effort: 'low',
      max_tokens: 400, // room for the part field as well as the reasoning
      messages: [{ role: 'user', content: prompt }],
    }, caller);
    if (status !== 200) throw new Error(json?.error?.message || `LLM proxy ${status}`);
    return json.choices?.[0]?.message?.content || '';
  };
}

// ---- main -------------------------------------------------------------------
export async function buildCorpus({ log = console.log, warn = console.warn } = {}) {
  const apiKey = process.env.PERSPECTIVE_API_KEY || null;
  const classify = makeClassifier();
  log(`[corpus] scoring path: bridging=${apiKey ? 'Perspective' : 'LLM proxy, falling back to heuristic per item'}; actual per-item provenance is logged below`);

  // ---- gather: Hacker News and every feed at once, each with a timeout ----
  const t0 = Date.now();
  // (The Hebrew feeds are asked at the same time; they join the pool below.)
  const heGather = Promise.allSettled(HE_RSS_SOURCES.map((src) => pullRSS(src, HE_PER_FEED)));
  const swSources = smallwebToday();
  const swGather = Promise.allSettled(swSources.map((src) => pullRSS(src, SMALLWEB_PER_FEED * 2)));
  const [hnRes, ...feedRes] = await Promise.allSettled([
    pullHN(HN_MAX),
    ...RSS_SOURCES.map((src) => pullRSS(src, PER_FEED)),
  ]);
  let hn = [];
  if (hnRes.status === 'fulfilled') { hn = hnRes.value; log(`[corpus] Hacker News: ${hn.length} items`); }
  else warn(`[corpus] HN failed: ${hnRes.reason?.message}`);
  const perSource = feedRes.map((r, i) => {
    const src = RSS_SOURCES[i];
    if (r.status === 'fulfilled') { log(`[corpus] ${src.source}: ${r.value.length} items`); return r.value; }
    warn(`[corpus] ${src.source} failed: ${r.reason?.message}`);
    return [];
  });
  log(`[corpus] gathered in ${Date.now() - t0}ms`);

  // Fill the pool a piece from each feed in turn (newest first within a feed),
  // so a feed that posts ten times a day can't crowd out one that posts
  // weekly, then add Hacker News's fixed share. Deduped by URL.
  const seen = new Set();
  const pool = [];
  const add = (it) => {
    if (!it.url || seen.has(it.url)) return false;
    seen.add(it.url); pool.push(it); return true;
  };
  // Today's Small Web blogs: their recent posts only, a few from each in turn,
  // at most SMALLWEB_MAX. They take their places before the outlets fill the rest.
  const swRecent = Date.now() - SMALLWEB_RECENT_DAYS * 864e5;
  const swLists = (await swGather).map((r, i) => {
    const src = swSources[i];
    if (r.status !== 'fulfilled') { warn(`[corpus] ${src.source} (Small Web) failed: ${r.reason?.message}`); return []; }
    const recent = r.value.filter((it) => it.timestamp >= swRecent).slice(0, SMALLWEB_PER_FEED);
    log(`[corpus] ${src.source}: ${recent.length} items (Small Web)`);
    return recent;
  });
  let swAdded = 0;
  for (let round = 0; round < SMALLWEB_PER_FEED && swAdded < SMALLWEB_MAX; round++) {
    for (const list of swLists) {
      if (swAdded >= SMALLWEB_MAX) break;
      if (list[round] && add({ ...list[round], smallweb: true })) swAdded++;
    }
  }
  const feedTarget = Math.max(0, TARGET - Math.min(HN_MAX, hn.length));
  for (let round = 0, more = true; more && pool.length < feedTarget; round++) {
    more = false;
    for (const list of perSource) {
      if (round >= list.length) continue;
      more = true;
      add(list[round]);
      if (pool.length >= feedTarget) break;
    }
  }
  for (const it of hn) { if (pool.length >= TARGET) break; add(it); }

  if (pool.length < 40) {
    throw new Error(`Only ${pool.length} items gathered — network likely blocked.`);
  }

  // Hebrew pieces, on top of the English pool (not counted against TARGET).
  const heRes = await heGather;
  heRes.forEach((r, i) => {
    const src = HE_RSS_SOURCES[i];
    if (r.status !== 'fulfilled') { warn(`[corpus] ${src.source} failed: ${r.reason?.message}`); return; }
    let added = 0;
    for (const it of r.value) if (add({ ...it, lang: 'he' })) added++;
    log(`[corpus] ${src.source}: ${added} items (Hebrew)`);
  });

  // ---- lengths: measure the pages the feeds didn't cover, alongside scoring,
  // inside a fixed budget so it never holds the build up for long. What
  // isn't measured gets an estimate (src/length.js), marked as one.
  const measuring = measureMany(pool, { budgetMs: Number(process.env.CORPUS_LENGTH_BUDGET_MS || 9000) }).catch(() => 0);

  // ---- score every item ONCE through the shared module ----
  // Several at a time, inside a time budget counted from the start of the
  // build, so the whole rebuild stays well under the 60s serverless limit.
  // One model call takes a few seconds, so scoring one after another (as it
  // used to) ran past the limit and the day's build was lost. Feed pieces go
  // first and Hacker News last: whatever the budget leaves over is scored by
  // the keyword rules, and those cost least on Hacker News, whose links are
  // mostly technology anyway. scored[i] always belongs to pool[i].
  const order = pool.map((_, i) => i).sort((a, b) => rank(pool[a]) - rank(pool[b]));
  takeTally('corpus-build'); // start the count from zero for this build
  log(`[corpus] scoring ${pool.length} items, ${SCORE_CONCURRENCY} at a time, until ${SCORE_BUDGET_MS}ms…`);
  const scored = new Array(pool.length);
  const perspAttrsUsed = new Set();
  const provenance = { perspective: 0, llm: 0, heuristic: 0 };
  let next = 0, done = 0, outOfTime = 0;
  const timedClassify = (prompt) => {
    const left = SCORE_BUDGET_MS - (Date.now() - t0);
    if (left < 1500) { outOfTime++; return Promise.reject(new Error('scoring budget spent')); }
    return withTimeout(classify(prompt), Math.min(CLASSIFY_TIMEOUT_MS, left), 'classify');
  };
  async function worker() {
    while (next < order.length) {
      const i = order[next++];
      const s = await scoreItem(pool[i], { apiKey, classify: timedClassify });
      if (s.perspectiveAttributes) s.perspectiveAttributes.forEach((a) => perspAttrsUsed.add(a));
      provenance[s.scored_by] = (provenance[s.scored_by] || 0) + 1;
      // Drop the internal hint before persisting.
      delete s._hint;
      scored[i] = s;
      if (++done % 50 === 0) log(`[corpus]   …${done}/${pool.length} (${Date.now() - t0}ms)`);
    }
  }
  await Promise.all(Array.from({ length: Math.min(SCORE_CONCURRENCY, pool.length) }, worker));
  log(`[corpus] scored in ${Date.now() - t0}ms from the start; ${outOfTime} not sent to the model because time had run out`, provenance);

  const measured = await measuring;
  const lengthBy = {};
  scored.forEach((s, i) => {
    const raw = pool[i];
    if (raw.minutes && !s.minutes) { s.minutes = raw.minutes; s.length_by = raw.length_by; }
    Object.assign(s, withLength(s));
    lengthBy[s.length_by] = (lengthBy[s.length_by] || 0) + 1;
  });
  log(`[corpus] lengths: ${measured} pages measured`, lengthBy);

  const usage = takeTally('corpus-build');

  const domainCounts = {};
  const slotCounts = {};
  for (const s of scored) {
    domainCounts[s.domain] = (domainCounts[s.domain] || 0) + 1;
    slotCounts[s.slot] = (slotCounts[s.slot] || 0) + 1;
  }

  const corpus = {
    meta: {
      generatedAt: new Date().toISOString(),
      count: scored.length,
      sources: ['Hacker News', ...RSS_SOURCES.map((s) => s.source)],
      sourcesSmallWeb: swSources.map((s) => s.source), // today's turn of the Kagi Small Web list
      sourcesHe: HE_RSS_SOURCES.map((s) => s.source),
      domains: DOMAINS,
      slots: SLOTS,
      domainCounts,
      slotCounts,
      scoring: {
        bridgingFloor: 0.35,
        provenance,
        usage, // model calls this build made: { calls, in, out, usd, byBackend }
        lengths: lengthBy,
        perspectiveAttributesUsed: [...perspAttrsUsed],
        note:
          'Bridging scores come from Perspective when a key is present, else the LLM classifier, else a deterministic heuristic (scored_by records which per item). ' +
          'The LLM/heuristic fallback is the deliberate Perspective-sunset migration path, not a stopgap. ' +
          'Non-Hacker-News engagement counts are modeled from recency + a deterministic hash (engagementModeled=true); HN counts are real.',
      },
    },
    items: scored,
  };

  log(`[corpus] built ${scored.length} items in ${Date.now() - t0}ms`, JSON.stringify({ provenance, usage }));
  return corpus;
}
