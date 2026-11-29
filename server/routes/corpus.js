// GET /api/corpus → the Promenade corpus ({meta, items}), refreshed daily,
// plus any items a live search added to it for a thin lean (meta.found).
//
// Served from a cached copy; rebuilt (under 50s: Hacker News + RSS, scored
// several at a time by src/scoring.js inside a time budget, server/corpus.js) when the cache is missing or older than MAX_AGE, or when
// Vercel Cron calls with ?refresh=1. If a rebuild fails, the stale copy is
// served; if there is none, 503 — the client then falls back to the static
// /corpus.json committed in the repo.

import crypto from 'node:crypto';
import { requireAuth } from '../auth.js';
import { getBlob, setBlob } from '../store.js';
import { buildCorpus } from '../corpus.js';
import { readExtras, mergeExtras } from '../further.js';

const MAX_AGE_MS = 24 * 60 * 60 * 1000;

// Vercel Cron sends "Authorization: Bearer $CRON_SECRET" when CRON_SECRET is set.
function isCron(req) {
  const secret = process.env.CRON_SECRET;
  const got = req.headers?.authorization || '';
  const want = `Bearer ${secret}`;
  return !!secret && got.length === want.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

export default async function handler(req, res) {
  if (!isCron(req) && !(await requireAuth(req, res))) return;
  if (req.method !== 'GET') {
    res.status(405).json({ error: { type: 'method_not_allowed', message: 'GET only' } });
    return;
  }
  const force = req.query?.refresh === '1';
  let cached = null;
  try { cached = await getBlob('corpus'); } catch (e) { console.warn('[corpus] cache read failed:', e.message); }
  let corpus = null;
  if (cached) { try { corpus = JSON.parse(cached); } catch {} }
  const age = corpus?.meta?.generatedAt ? Date.now() - Date.parse(corpus.meta.generatedAt) : Infinity;

  if (force || age > MAX_AGE_MS) {
    try {
      // Its own few dozen lines (feeds, scoring, the total use) fit Vercel's
      // per-request log; per-call usage lines for the build are quiet (usage.js).
      const fresh = await buildCorpus({ log: (...a) => console.log(...a), warn: (...a) => console.warn(...a) });
      corpus = fresh;
      try { await setBlob('corpus', JSON.stringify(fresh)); } catch (e) { console.warn('[corpus] cache write failed:', e.message); }
    } catch (e) {
      console.warn('[corpus] rebuild failed:', e.message);
      if (!corpus) {
        res.status(503).json({ error: { type: 'corpus_unavailable', message: e.message } });
        return;
      }
    }
  }
  // Items a live search added to this day's pool for a thin lean
  // (server/further.js) ride along, so the next person gets them at once.
  let extras = [];
  try { extras = await readExtras(corpus.meta?.generatedAt); } catch (e) { console.warn('[corpus] extras read failed:', e.message); }
  const items = extras.length ? mergeExtras(corpus.items, extras) : corpus.items;
  res.setHeader('cache-control', 'private, no-store');
  res.status(200).json({ ...corpus, meta: { ...corpus.meta, found: items.length - corpus.items.length }, items });
}
