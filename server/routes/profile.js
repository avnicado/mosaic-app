// Profiles: opt-in, and only for the friends each person adds.
//
// GET  /api/profile           → { friends:[{id,name}], published, shared:[{ owner:{id,name}, updatedAt }] }
//                               (my friends list, whether my profile is up, and whose profiles I can open)
// GET  /api/profile?id=<user> → { owner:{id,name}, snapshot, updatedAt } when that person has added me; else 404
// POST /api/profile { action: 'add-friend', name }   add someone by their exact Mosaic name
//                   { action: 'remove-friend', id }
//                   { action: 'publish', snapshot }  put up (or refresh) my profile
//                   { action: 'unpublish' }          take it down
//
// The snapshot is built on the owner's device and holds only what they chose
// to share, so nothing they keep private ever reaches the server through here.
// There is no list of members to browse: a friend is added by name.

import { requireAuth } from '../auth.js';
import { getUser, findByName, getFriends, setFriends, allFriends, getProfile, listProfileOwners, putProfile, dropProfile } from '../users.js';

const MAX_SNAPSHOT = 600_000;
const MAX_FRIENDS = 200;
const bad = (res, message, status = 400, type = 'bad_request') => res.status(status).json({ error: { type, message } });
const brief = (u) => ({ id: u.id, name: u.name });

export default async function handler(req, res) {
  const user = await requireAuth(req, res);
  if (!user) return;
  res.setHeader('cache-control', 'no-store');
  try {
    if (req.method === 'GET') {
      const id = req.query?.id || new URL(req.url, 'http://x').searchParams.get('id');
      if (id) {
        const allowed = id === user.id || (await getFriends(id)).includes(user.id);
        const p = allowed ? await getProfile(id) : null;
        const owner = p ? await getUser(id) : null;
        if (!p || !owner) { bad(res, 'No profile to show.', 404, 'not_found'); return; }
        res.status(200).json({ owner: brief(owner), snapshot: p.snapshot, updatedAt: p.updatedAt });
        return;
      }
      const friends = [];
      for (const fid of await getFriends(user.id)) { const u = await getUser(fid); if (u) friends.push(brief(u)); }
      const lists = await allFriends();
      const shared = [];
      for (const ownerId of await listProfileOwners()) {
        if (ownerId === user.id || !(lists[ownerId] || []).includes(user.id)) continue;
        const owner = await getUser(ownerId);
        const p = owner && await getProfile(ownerId);
        if (p) shared.push({ owner: brief(owner), updatedAt: p.updatedAt });
      }
      shared.sort((a, b) => a.owner.name.localeCompare(b.owner.name));
      res.status(200).json({ friends, published: !!(await getProfile(user.id)), shared });
      return;
    }
    if (req.method === 'POST') {
      const { action } = req.body || {};
      if (action === 'add-friend') {
        const name = String(req.body.name || '').trim();
        if (!name) { bad(res, 'Type their Mosaic name.'); return; }
        const other = await findByName(name);
        if (!other) { bad(res, 'Nobody on this Mosaic goes by that name.', 404, 'not_found'); return; }
        if (other.id === user.id) { bad(res, 'That’s you.'); return; }
        const ids = await getFriends(user.id);
        if (!ids.includes(other.id)) {
          if (ids.length >= MAX_FRIENDS) { bad(res, 'That’s as many friends as a profile can have.'); return; }
          await setFriends(user.id, [...ids, other.id]);
        }
        res.status(200).json({ ok: true, friend: brief(other) });
        return;
      }
      if (action === 'remove-friend') {
        const id = String(req.body.id || '');
        await setFriends(user.id, (await getFriends(user.id)).filter((x) => x !== id));
        res.status(200).json({ ok: true });
        return;
      }
      if (action === 'publish') {
        const { snapshot } = req.body;
        if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) { bad(res, 'snapshot required.'); return; }
        if (JSON.stringify(snapshot).length > MAX_SNAPSHOT) { bad(res, 'Profile too large to share.', 413, 'too_large'); return; }
        await putProfile(user.id, snapshot);
        res.status(200).json({ ok: true });
        return;
      }
      if (action === 'unpublish') { await dropProfile(user.id); res.status(200).json({ ok: true }); return; }
      bad(res, 'Unknown action.');
      return;
    }
    res.status(405).json({ error: { type: 'method_not_allowed', message: 'GET or POST' } });
  } catch (e) {
    res.status(e.status || 502).json({ error: { type: 'profile_error', message: e.message } });
  }
}
