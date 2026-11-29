// A member's one-time password reset link (the owner makes it in Settings → People).
// GET  /api/reset?code=… → { valid, name }
// POST /api/reset { code, password } → sets the new password and signs them in.
// Only the member's salt and hash change; their threads and Desk stay as they are.

import { sessionCookie, clientIp, loginBlocked, noteFailure } from '../auth.js';
import { checkReset, resetPassword, publicUser } from '../users.js';

export default async function handler(req, res) {
  res.setHeader('cache-control', 'no-store');
  const ip = clientIp(req);
  if (loginBlocked(ip)) { res.status(429).json({ error: { type: 'rate_limited', message: 'Too many attempts — wait 15 minutes.' } }); return; }
  try {
    if (req.method === 'GET') {
      const found = await checkReset(req.query?.code);
      if (!found) noteFailure(ip);
      res.status(200).json(found ? { valid: true, name: found.user.name } : { valid: false });
      return;
    }
    if (req.method === 'POST') {
      const { code, password } = req.body || {};
      const user = await resetPassword(code, password);
      res.setHeader('set-cookie', sessionCookie(user.id));
      res.status(200).json({ ok: true, user: publicUser(user) });
      return;
    }
    res.status(405).json({ error: { type: 'method_not_allowed', message: 'GET or POST' } });
  } catch (e) {
    if (e.status === 410) noteFailure(ip);
    res.status(e.status || 502).json({ error: { type: 'reset_failed', message: e.message } });
  }
}
