// The record the demo starts from: a few threads held over weeks. All pieces
// are real (see fixtures.js); the threads, notes and judgements are samples.
const H = 3600e3, D = 24 * H;
const put = (k, v) => localStorage.setItem('m2:' + k, JSON.stringify(v));

// Field and topic tags, as the app's own tagging would give them.
const TAGS = {
  'ourworldindata.org/safest': ['environment', ['energy risk', 'nuclear power', 'death rates']],
  'ucs.org': ['environment', ['nuclear power', 'climate', 'nuclear waste']],
  'Availability_heuristic': ['psychology', ['risk perception', 'cognitive bias']],
  'news.mit.edu': ['engineering & design', ['nuclear waste', 'nuclear power']],
  'iea.org': ['economics', ['nuclear power', 'energy policy', 'cost']],
  'ieefa.org': ['economics', ['small reactors', 'cost', 'nuclear power']],
  'Experience_curve': ['economics', ['learning curves', 'cost']],
  'insideclimatenews': ['environment', ['nuclear power', 'construction delays', 'cost']],
  'who.int': ['medicine & health', ['vaccines', 'public health']],
  'statnews': ['medicine & health', ['vaccines', 'shared decisions', 'risk perception']],
  'Free-rider': ['economics', ['public goods', 'vaccines']],
  'cdc.gov': ['medicine & health', ['measles', 'public health']],
};
const tagsOf = (url) => { const k = Object.keys(TAGS).find((x) => url.includes(x)); return k ? { field: TAGS[k][0], topics: TAGS[k][1] } : {}; };

let n = 0;
function session(threadId, sid, { open, close, before, after, items, diff = null, note = '' }) {
  const ids = items.map(([slot, title, source, url, mediaType, why, extra = {}], i) => {
    const id = `${sid}i${i}`;
    put('item:' + id, {
      id, threadId, sessionId: sid, slot, title, source, url, mediaType, preview: '', why,
      provenance: 'search', linkCheck: 'ok', signal: null, kept: false, openedAt: null, rating: {}, notes: [],
      createdAt: open + i * 1000, ...tagsOf(url), ...extra,
    });
    n++;
    return id;
  });
  put('session:' + sid, { id: sid, threadId, openedAt: open, closedAt: close, articulationAtOpen: before, articulationAtClose: after, itemIds: ids, diff, note });
}
const done = (open, pct = 1, minutes = 12) => ({ openedAt: open, progress: { kind: 'read', ms: Math.round(minutes * 60e3 * pct), depth: pct, minutes, expectSec: minutes * 60, visits: 1, firstAt: open, lastAt: open } });

export function seed() {
  const now = Date.now();

  // ---- nuclear: held for five weeks, moved twice ----
  const NQ0 = 'How safe is nuclear power, really?';
  const NQ1 = 'Is nuclear’s real risk in the plants, or in the waste we haven’t solved?';
  const NQ2 = 'Is nuclear’s real risk in the plants, or in how slowly we build them?';
  put('thread:tn', {
    id: 'tn', articulations: [{ text: NQ0, at: now - 36 * D, sessionId: null }, { text: NQ1, at: now - 22 * D, sessionId: 'sn1' }, { text: NQ2, at: now - 6 * D, sessionId: 'sn2' }],
    reading: { domain: 'science', questionType: 'evaluative', mode: 'question', register: 'plain',
      presuppositions: ['That “safe” means fewer accidents', 'That the risks are mostly in the reactors'],
      absent: ['The risks of the alternatives it would replace', 'Cost and time as kinds of risk'], openingMove: '' },
    readAt: now - 36 * D, corrections: { rejected: [], added: [], note: '' }, status: 'active', synthesis: '', closedAt: null,
    parentId: null, spawnAnchor: null, seed: null, image: null, createdAt: now - 36 * D, touchedAt: now - 6 * D,
  });
  session('tn', 'sn1', {
    open: now - 36 * D, close: now - 22 * D, before: NQ0, after: NQ1,
    items: [
      ['sharpen', 'What are the safest and cleanest sources of energy?', 'Our World in Data', 'https://ourworldindata.org/safest-sources-of-energy', 'article', 'Deaths per unit of energy, for every source side by side.', { signal: 'moved', kept: true, ...done(now - 35 * D), notes: [{ text: 'Fewer deaths per terawatt-hour than wind. Did not expect that.', at: now - 35 * D }] }],
      ['complicate', 'Nuclear Power & Global Warming', 'Union of Concerned Scientists', 'https://www.ucs.org/resources/nuclear-power-global-warming', 'article', 'Low carbon, yes, but with safety and waste risks it says are underplayed.', { signal: 'neutral', ...done(now - 34 * D, 0.7) }],
      ['bridge', 'Availability heuristic', 'Wikipedia', 'https://en.wikipedia.org/wiki/Availability_heuristic', 'reference', 'From psychology: why a rare, vivid disaster feels riskier than a common, quiet one.', { signal: 'moved', ...done(now - 33 * D, 1, 6) }],
      ['ground', '3 Questions: Putting nuclear waste into perspective', 'MIT News', 'https://news.mit.edu/2026/3-questions-putting-nuclear-waste-into-perspective-0915', 'article', 'A concrete look at how much waste there is and where it sits today.', { ...done(now - 30 * D, 0.4, 8) }],
    ],
    diff: { verdict: 'real', why: 'You stopped asking about safety in general and named where you think the risk lives.', moves: [{ label: 'Scope narrowed', content: 'From nuclear safety in general to two places the risk might be.' }, { label: 'Presupposition abandoned', content: 'Accidents are no longer the whole of “safe”.' }] },
  });
  session('tn', 'sn2', {
    open: now - 20 * D, close: now - 6 * D, before: NQ1, after: NQ2,
    items: [
      ['sharpen', 'The Path to a New Era for Nuclear Energy: Executive summary', 'International Energy Agency', 'https://www.iea.org/reports/the-path-to-a-new-era-for-nuclear-energy/executive-summary', 'paper', 'What it would take, in cost and time, for nuclear to grow again.', { signal: 'moved', kept: true, ...done(now - 19 * D, 0.9, 25) }],
      ['complicate', 'Small modular reactors are still too expensive, too slow, and too risky', 'IEEFA', 'https://ieefa.org/articles/small-modular-reactors-are-still-too-expensive-too-slow-and-too-risky', 'article', 'The new small reactors were meant to fix cost and speed. It argues they haven’t.', { signal: 'moved', ...done(now - 18 * D) }],
      ['bridge', 'Experience curve effects', 'Wikipedia', 'https://en.wikipedia.org/wiki/Experience_curve_effects', 'reference', 'From economics: things get cheaper the more of them you build, unless you keep starting over.', { ...done(now - 16 * D, 1, 7) }],
      ['ground', 'Two Years After Completion, Plant Vogtle Still Looms Over the Nuclear Debate', 'Inside Climate News', 'https://insideclimatenews.org/news/10052026/plant-vogtle-nuclear-debate-two-years-after-completion/', 'article', 'One plant, years late and billions over: the case everyone argues from.', { signal: 'moved', kept: true, ...done(now - 12 * D), notes: [{ text: 'The delay is the risk. Every late year is another year of coal.', at: now - 12 * D }] }],
    ],
    diff: { verdict: 'real', why: 'Waste fell away; the question now treats time itself as the risk.', moves: [{ label: 'Frame shifted', content: 'From what could go wrong in a plant to what goes wrong while we wait for one.' }] },
  });

  // ---- vaccines: quiet for six weeks ----
  const VQ0 = 'How much of a vaccine’s value is in the shot, and how much in everyone getting it?';
  put('thread:tv', {
    id: 'tv', articulations: [{ text: VQ0, at: now - 58 * D, sessionId: null }],
    reading: { domain: 'medicine & health', questionType: 'conceptual', mode: 'question', register: 'plain', presuppositions: ['That value can be split between person and public'], absent: ['How it differs by disease'], openingMove: '' },
    readAt: now - 58 * D, corrections: { rejected: [], added: [], note: '' }, status: 'active', synthesis: '', closedAt: null,
    parentId: null, spawnAnchor: null, seed: null, image: null, createdAt: now - 58 * D, touchedAt: now - 44 * D,
  });
  session('tv', 'sv1', {
    open: now - 57 * D, close: now - 44 * D, before: VQ0, after: VQ0,
    items: [
      ['sharpen', 'Global immunization efforts have saved at least 154 million lives over the past 50 years', 'World Health Organization', 'https://www.who.int/news/item/24-04-2024-global-immunization-efforts-have-saved-at-least-154-million-lives', 'article', 'The biggest number there is for what vaccines have done.', { signal: 'neutral', ...done(now - 56 * D) }],
      ['complicate', 'Shared decision-making on vaccines is not the enemy', 'STAT', 'https://www.statnews.com/2026/01/26/shared-decision-making-vaccines/', 'essay', 'Argues the choice can sit with each family without losing the public good.', { signal: 'moved', ...done(now - 55 * D) }],
      ['bridge', 'Free-rider problem', 'Wikipedia', 'https://en.wikipedia.org/wiki/Free-rider_problem', 'reference', 'From economics: what happens to anything everyone shares and anyone can skip.', { kept: true }],
      ['ground', 'Measles Cases and Outbreaks', 'CDC', 'https://www.cdc.gov/measles/data-research', 'article', 'This year’s cases, state by state.', {}],
    ],
    diff: { verdict: 'cosmetic', why: 'Same question, put the same way.', moves: [{ label: 'Unchanged', content: 'The session ended where it started.' }] },
  });

  // ---- a new one, no session yet ----
  put('thread:tw', {
    id: 'tw', articulations: [{ text: 'Why do some cities feel walkable and others never do?', at: now - 3 * D, sessionId: null }],
    reading: null, readAt: null, corrections: { rejected: [], added: [], note: '' }, status: 'active', synthesis: '', closedAt: null,
    parentId: null, spawnAnchor: null, seed: null, image: null, createdAt: now - 3 * D, touchedAt: now - 3 * D,
  });

  put('settings', { ratings: false });
  localStorage.setItem('m2:whatsnew-seen', '0.10.0');
}
