// GET /api/usage[?days=30] → model calls and their estimated cost, for the
// owner only (server/usage.js). Open it in the browser while signed in.

import { requireOwner } from '../auth.js';
import { usageSummary } from '../usage.js';

export default async function handler(req, res) {
  const user = await requireOwner(req, res);
  if (!user) return;
  res.setHeader('cache-control', 'no-store');
  if (req.method !== 'GET') {
    res.status(405).json({ error: { type: 'method_not_allowed', message: 'GET only' } });
    return;
  }
  const days = Math.min(Math.max(Number(req.query?.days) || 30, 1), 400);
  try {
    res.status(200).json(await usageSummary({ days }));
  } catch (e) {
    res.status(e.status || 503).json({ error: { type: e.type || 'usage_error', message: e.message } });
  }
}
