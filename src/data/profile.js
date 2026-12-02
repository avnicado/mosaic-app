// Profiles: what someone's friends see of their Mosaic.
//
// There is no bio to write. A profile is built from the record: a summary
// Mosaic writes, the Library mosaic, and how the quests and questions are going.
// The person picks how much each part shows (Outline · Topics · Questions ·
// Everything), can leave whole fields out, and can flag a summary line as wrong.
//
// It's off until they turn it on, and then only the friends they add can open it.
// The snapshot is built here, on their own device, from what they chose to share,
// so what they keep private never leaves it. It is published to /api/profile and
// kept current (debounced) as the record changes; turning it off takes it down.

import * as R from './record.js';
import { piecesFrom, spreadStats, UNSORTED } from '../ui/mosaic/model.js';
import { normalizeField } from '../media.js';
import { hashStr } from '../ui/mosaic/geometry.js';
import { callLLMJSON } from '../engine/llm.js';
import { hebrewProse, contentLang } from '../engine/lang.js';
import { currentUser } from '../session.js';
import { t, loc } from '../i18n/index.js';

export const LEVELS = [
  { key: 'outline', get name() { return t('Outline'); }, get blurb() { return t('Which fields you read in, and how much.'); } },
  { key: 'topics', get name() { return t('Topics'); }, get blurb() { return t('Adds the topics inside each field, what links them, and your quests.'); } },
  { key: 'questions', get name() { return t('Questions'); }, get blurb() { return t('Adds the questions you hold, each quest’s map, and what moved you.'); } },
  { key: 'everything', get name() { return t('Everything'); }, get blurb() { return t('Adds every item you read, watched or heard, and your notes on them.'); } },
];
export const PARTS = [
  { key: 'summary', get name() { return t('Summary'); } },
  { key: 'mosaic', get name() { return t('Mosaic'); } },
  { key: 'goals', get name() { return t('Goals'); } },
];

const DAY = 864e5;
const REWRITE_EVERY = 7 * DAY;
const fieldOfThread = (th) => normalizeField(th?.reading?.domain) || UNSORTED;
const listOf = (xs) => {
  try { return new Intl.ListFormat(loc(), { style: 'long', type: 'conjunction' }).format(xs); } catch { return xs.join(', '); }
};
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };

// ---- the record, as a profile can see it ---------------------------------------------
// Everything, unfiltered; the levels are applied in snapshotOf.
export function profileData() {
  const items = R.allItems();
  const threads = R.allThreads();
  const quests = R.allQuests();
  const byId = Object.fromEntries(items.map((i) => [i.id, i]));
  const pieces = piecesFrom(items, threads).map((p) => {
    const i = byId[p.id];
    const notes = (i?.notes || []).map((n) => n.text).filter(Boolean);
    return { ...p, note: notes[notes.length - 1] || '' };
  });
  const firsts = [...threads.map((x) => x.createdAt), ...quests.map((q) => q.createdAt), ...pieces.map((p) => p.ts)].filter(Boolean);
  return { pieces, threads, quests, items, since: firsts.length ? Math.min(...firsts) : null };
}

// The fields a profile could show, biggest first (for "Leave a field out").
export function profileFields(data = profileData()) {
  const n = new Map();
  const add = (f) => n.set(f, (n.get(f) || 0) + 1);
  data.pieces.forEach((p) => add(p.field));
  data.threads.forEach((th) => n.has(fieldOfThread(th)) || n.set(fieldOfThread(th), 0));
  return [...n.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f);
}

function questField(q, items) {
  const n = new Map();
  for (const i of items) if (i.questId === q.id) { const f = normalizeField(i.field); if (f) n.set(f, (n.get(f) || 0) + 1); }
  return [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || UNSORTED;
}

// ---- the snapshot friends see --------------------------------------------------------
export function snapshotOf(settings = R.getProfile(), data = profileData()) {
  const hidden = new Set(settings.hidden);
  const shown = (f) => !hidden.has(f);
  const { summary: LS, mosaic: LM, goals: LG } = settings.lv;

  const all = data.pieces.filter((p) => shown(p.field));
  // Ids are new and meaningless, so nothing in the snapshot points back to the record.
  const pieces = all.map((p, k) => {
    const out = { id: 'p' + k, field: p.field, kind: LM >= 2 ? p.kind : 'kept', topics: LM >= 1 ? p.topics : [] };
    if (LM >= 1) { out.mediaType = p.mediaType; out.length = p.length; }
    if (LM >= 2) out.fill = p.fill;
    if (LM >= 3) { out.title = p.title; out.source = p.source || ''; out.url = p.url || ''; if (p.note) out.note = clip(p.note, 400); }
    return out;
  });
  let stats = null;
  if (LM >= 1 && all.length) {
    const s = spreadStats(all.map((p) => ({ ...p, topics: [...p.topics] })), data.threads);
    stats = { breadth: s.breadth, overlap: s.overlap, trend: s.trend };
  }

  const threads = data.threads.filter((th) => shown(fieldOfThread(th)));
  const sessions = R.allSessions().filter((s) => s.closedAt);
  const sessionsOf = (id) => sessions.filter((s) => s.threadId === id);
  const realOf = (id) => sessionsOf(id).filter((s) => s.diff?.verdict === 'real').length;
  const held = {
    count: threads.length,
    sessions: threads.reduce((n, th) => n + sessionsOf(th.id).length, 0),
    real: threads.reduce((n, th) => n + realOf(th.id), 0),
    moved: threads.filter((th) => realOf(th.id) > 0).length,
  };
  if (LG >= 2) {
    held.list = [...threads].sort((a, b) => (b.touchedAt || b.createdAt) - (a.touchedAt || a.createdAt)).map((th) => {
      const ss = sessionsOf(th.id);
      const real = realOf(th.id);
      const out = {
        q: R.currentArticulation(th), field: fieldOfThread(th),
        sessions: ss.length, real, cosmetic: ss.filter((s) => s.diff?.verdict === 'cosmetic').length,
        since: th.createdAt, closedAt: th.status === 'closed' ? th.closedAt || null : null, quiet: R.isDormant(th),
      };
      if (LG >= 3) {
        const first = th.articulations?.[0]?.text;
        if (first && first !== out.q) out.began = first;
        if (th.synthesis) out.synthesis = clip(th.synthesis, 600);
      }
      return out;
    });
  }
  const quests = data.quests.filter((q) => q.status !== 'deleted').map((q) => {
    const field = questField(q, data.items);
    const qItems = data.items.filter((i) => i.questId === q.id);
    const out = { field, map: (q.map || []).map((b) => (LG >= 2 ? { status: b.status, title: b.title } : { status: b.status })) };
    if (LG >= 1) { out.title = q.title; out.works = qItems.length; out.landed = qItems.filter((i) => i.reaction === 'landed').length; }
    return out;
  }).filter((q) => shown(q.field));

  const summary = settings.summary && settings.summary.settingsKey === settingsKeyOf(settings) ? { lines: settings.summary.lines, at: settings.summary.at } : null;
  return {
    v: 1,
    lv: { summary: LS, mosaic: LM, goals: LG },
    since: data.since,
    summary,
    mosaic: { pieces, stats },
    goals: { quests, held },
  };
}

// ---- the summary Mosaic writes ---------------------------------------------------------
// Only what the summary's own level shares goes into the prompt.
export function summaryFacts(settings = R.getProfile(), data = profileData()) {
  const L = settings.lv.summary;
  const snap = snapshotOf({ ...settings, lv: { summary: L, mosaic: L, goals: L }, summary: null }, data);
  const ps = snap.mosaic.pieces;
  const byField = new Map();
  ps.forEach((p) => byField.set(p.field, (byField.get(p.field) || 0) + 1));
  const facts = {
    items: ps.length,
    fields: [...byField.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([f, n]) => `${f} (${n})`),
    questionsHeld: snap.goals.held.count,
    sessionsFinished: snap.goals.held.sessions,
    sessionsThatReallyMovedAQuestion: snap.goals.held.real,
    quests: snap.goals.quests.map((q) => {
      const done = q.map.filter((b) => b.status === 'done').length;
      return { ...(q.title ? { title: q.title } : { field: q.field }), regionsDone: `${done} of ${q.map.length}`, exploring: q.map.filter((b) => b.status === 'exploring').length };
    }),
  };
  if (snap.mosaic.stats) facts.direction = { spreading: 'spreading out into new fields and topics', narrowing: 'narrowing in', steady: 'steady', early: 'too early to tell' }[snap.mosaic.stats.trend];
  if (L >= 1) {
    const n = new Map();
    ps.forEach((p) => p.topics.forEach((x) => n.set(x, (n.get(x) || 0) + 1)));
    facts.topTopics = [...n.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([x]) => x);
    const tf = new Map();
    ps.forEach((p) => p.topics.forEach((x) => { if (!tf.has(x)) tf.set(x, new Set()); if (p.field !== UNSORTED) tf.get(x).add(p.field); }));
    facts.topicsThatCrossFields = [...tf.entries()].filter(([, fs]) => fs.size > 1).sort((a, b) => b[1].size - a[1].size).slice(0, 5).map(([x, fs]) => `${x}: ${[...fs].join(', ')}`);
  }
  if (L >= 2) {
    facts.questions = (snap.goals.held.list || []).slice(0, 8).map((q) => ({ question: q.q, sessions: q.sessions, reallyMoved: q.real, closed: !!q.closedAt, quiet: q.quiet }));
    facts.quests = snap.goals.quests.map((q) => ({ title: q.title, regions: q.map.map((b) => `${b.title}: ${b.status}`) }));
  }
  if (L >= 3) {
    facts.worksThatMovedThem = ps.filter((p) => p.kind === 'moved').slice(-8).map((p) => `${p.title}${p.source ? ' (' + p.source + ')' : ''}`);
    facts.notesTheyKept = ps.filter((p) => p.note).slice(-5).map((p) => clip(p.note, 160));
    facts.conclusions = (snap.goals.held.list || []).filter((q) => q.synthesis).slice(0, 3).map((q) => clip(q.synthesis, 240));
  }
  return facts;
}

// Changing what's shared, or flagging a line, calls for a rewrite straight away.
const settingsKeyOf = (s) => String(hashStr(JSON.stringify([s.lv.summary, [...s.hidden].sort(), s.wrong, contentLang()])));

export function summaryState(settings = R.getProfile(), data = profileData()) {
  const facts = summaryFacts(settings, data);
  const dataKey = String(hashStr(JSON.stringify(facts)));
  const settingsKey = settingsKeyOf(settings);
  const s = settings.summary;
  const stale = !s || s.settingsKey !== settingsKey || (s.dataKey !== dataKey && Date.now() - s.at > REWRITE_EVERY);
  return { facts, dataKey, settingsKey, stale, empty: !facts.items && !facts.questionsHeld && !facts.quests.length };
}

const SUMMARY_SYSTEM = `You write the short summary at the top of a person's profile on Mosaic, a reading and inquiry app. Their friends read it. It replaces a bio: the person can't edit it, so it must be fair, accurate and modest.

Write only from the facts given. Never guess at anything they don't show, and never at the person's health, money, relationships, beliefs or character. Don't praise or judge; describe what they read, what keeps coming back, and how their questions and quests are going. Refer to the person by their name or as "they", never "he" or "she". Plain, warm, specific sentences, no jargon, no mention of Mosaic's levels or settings.`;

export async function writeSummary(settings = R.getProfile(), data = profileData()) {
  const st = summaryState(settings, data);
  if (st.empty) return null;
  const name = currentUser()?.name || t('This person');
  const wrong = settings.wrong.length ? `\n\nThe person flagged these earlier lines as wrong. Don't repeat them or say the same thing:\n${settings.wrong.map((w) => `- ${w}`).join('\n')}` : '';
  const prompt = `Name: ${name}

Facts (all you may use):
${JSON.stringify(st.facts, null, 1)}${wrong}

Write 3 to 5 sentences. The first says where ${name} reads. Then what keeps coming back, if the facts show it. Then how the quests and questions are going: what has moved and what hasn't. Each sentence must stand alone, since the person can flag any one as wrong.

Reply with JSON only: {"lines": ["…", "…"]}${hebrewProse('the lines')}`;
  const out = await callLLMJSON({ system: SUMMARY_SYSTEM, prompt, maxTokens: 900, step: 'profile-summary' });
  const lines = (Array.isArray(out?.lines) ? out.lines : []).map((l) => clip(l, 320)).filter(Boolean).slice(0, 6);
  if (!lines.length) throw new Error('No summary came back.');
  const summary = { lines, at: Date.now(), dataKey: st.dataKey, settingsKey: st.settingsKey };
  R.setProfile({ summary });
  return summary;
}

// One line, written without the model, while the summary is being written (or when it can't be).
export function plainSummary(snap, name) {
  const n = new Map();
  snap.mosaic.pieces.forEach((p) => n.set(p.field, (n.get(p.field) || 0) + 1));
  const top = [...n.entries()].filter(([f]) => f !== UNSORTED).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([f]) => t(f));
  return top.length ? [t('{name} reads mostly in {fields}.', { name, fields: listOf(top) })] : [];
}

let writing = null;
let failedAt = 0;
export function ensureSummary({ force = false } = {}) {
  if (writing) return writing;
  const settings = R.getProfile();
  const st = summaryState(settings);
  if (st.empty || (!st.stale && !force)) return Promise.resolve(settings.summary);
  if (!force && Date.now() - failedAt < 10 * 60e3) return Promise.resolve(null); // don't hammer the model after a failure
  writing = writeSummary(settings)
    .then((s) => { failedAt = 0; return s; })
    .catch((e) => { failedAt = Date.now(); console.warn('[profile] summary', e.message); return null; })
    .finally(() => { writing = null; notify(); });
  notify();
  return writing;
}
export const summaryWriting = () => !!writing;

// Flagging a line takes it off the profile now and has the summary rewritten without it.
export function flagLine(line) {
  const p = R.getProfile();
  R.setProfile({
    wrong: [...p.wrong.filter((w) => w !== line), line].slice(-12),
    summary: p.summary ? { ...p.summary, lines: p.summary.lines.filter((l) => l !== line) } : null,
  });
  ensureSummary({ force: true });
}

// ---- server ------------------------------------------------------------------------------
let state = { loaded: false, friends: [], published: false, shared: [] };
const listeners = new Set();
let version = 0;
export const subscribeProfiles = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
export const getProfilesVersion = () => version;
export const getProfilesState = () => state;
const notify = () => { version++; for (const fn of listeners) fn(); };

async function api(body) {
  const res = await fetch('/api/profile', body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : { cache: 'no-store' });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(j?.error?.message || `Profile request failed (${res.status})`), { status: res.status });
  return j;
}

export async function refreshProfiles() {
  try {
    const j = await api();
    state = { loaded: true, friends: j.friends || [], published: !!j.published, shared: j.shared || [] };
    notify();
  } catch { /* offline, or signed out */ }
}

export async function addFriend(name) {
  const j = await api({ action: 'add-friend', name });
  if (!state.friends.some((f) => f.id === j.friend.id)) state = { ...state, friends: [...state.friends, j.friend] };
  notify();
  return j.friend;
}
export async function removeFriend(id) {
  await api({ action: 'remove-friend', id });
  state = { ...state, friends: state.friends.filter((f) => f.id !== id) };
  notify();
}

export async function fetchProfile(userId) {
  const res = await fetch(`/api/profile?id=${encodeURIComponent(userId)}`, { cache: 'no-store' });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(j?.error?.message || 'No profile to show.'), { status: res.status });
  return j;
}

// ---- keeping the published profile current ----------------------------------------------
let lastSent = null;
let timer = null;
let started = false;
async function publish() {
  timer = null;
  if (!state.loaded) return;
  const settings = R.getProfile();
  try {
    if (settings.aud !== 'friends') {
      if (state.published) { await api({ action: 'unpublish' }); state = { ...state, published: false }; lastSent = null; notify(); }
      return;
    }
    if (summaryState(settings).stale) ensureSummary(); // once it's written, the record changes and this runs again
    const json = JSON.stringify(snapshotOf(settings));
    if (json === lastSent && state.published) return;
    await api({ action: 'publish', snapshot: JSON.parse(json) });
    lastSent = json;
    if (!state.published) { state = { ...state, published: true }; notify(); }
  } catch (e) { console.warn('[profile]', e.message); }
}
const schedule = () => { clearTimeout(timer); timer = setTimeout(publish, 2500); };

export function startProfiles() {
  if (started) return;
  started = true;
  refreshProfiles().then(schedule);
  R.subscribe(schedule);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshProfiles(); });
}

export const setAudience = (aud) => R.setProfile({ aud: aud === 'friends' ? 'friends' : 'none' });
export const setLevels = (lv) => R.setProfile({ lv: { ...R.getProfile().lv, ...lv } });
export function toggleField(f) {
  const h = new Set(R.getProfile().hidden);
  h.has(f) ? h.delete(f) : h.add(f);
  R.setProfile({ hidden: [...h] });
}
