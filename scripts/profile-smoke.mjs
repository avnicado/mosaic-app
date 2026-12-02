// Headless check of profiles (opt-in, friends only), in-process, against a
// throwaway file store:   node scripts/profile-smoke.mjs
// Never touches the live record: MOSAIC_DATA_DIR forces files and ignores Upstash keys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.MOSAIC_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mosaic-profile-'));
process.env.APP_PASSWORD = 'owner-password-for-test';
process.env.OWNER_NAME = 'Owner';
delete process.env.VERCEL;

const { default: profileRoute } = await import('../server/routes/profile.js');
const { sessionCookie } = await import('../server/auth.js');
const { createInvite, joinWithInvite, removeUser, getFriends } = await import('../server/users.js');

let ipN = 0;
const call = async (cookie, method, body, query = {}) => {
  const req = { method, body, query, url: '/api/profile', headers: { cookie, 'x-forwarded-for': `10.0.1.${++ipN}` } };
  const out = { status: 200, json: null };
  const res = { setHeader() {}, status(c) { out.status = c; return res; }, json(o) { out.json = o; return res; } };
  await profileRoute(req, res);
  return out;
};
let failed = 0;
const check = (name, ok, extra = '') => { console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : extra); if (!ok) failed++; };

const ana = await joinWithInvite((await createInvite()).code, 'Ana Reyes', 'ana-password-1');
const ben = await joinWithInvite((await createInvite()).code, 'Ben Okafor', 'ben-password-1');
const cy = await joinWithInvite((await createInvite()).code, 'Cy Lund', 'cy-password-1');
const cookie = (u) => sessionCookie(u.id).split(';')[0];
const A = cookie(ana), B = cookie(ben), C = cookie(cy);
const snap = { v: 1, lv: { summary: 1, mosaic: 1, goals: 1 }, summary: { lines: ['Ana reads mostly in history.'] }, mosaic: { pieces: [{ id: 'p0', field: 'history', kind: 'kept', topics: ['archives'] }] }, goals: { quests: [], held: { count: 0 } } };

check('signed out is refused', (await call('', 'GET')).status === 401);
let r = await call(A, 'GET');
check('starts off with no friends and nothing up', r.status === 200 && r.json.friends.length === 0 && !r.json.published && r.json.shared.length === 0, JSON.stringify(r.json));

check('a profile that is not up is not found', (await call(B, 'GET', null, { id: ana.id })).status === 404);
check('publish', (await call(A, 'POST', { action: 'publish', snapshot: snap })).status === 200);
check('published, but nobody added: Ben cannot open it', (await call(B, 'GET', null, { id: ana.id })).status === 404);
check('Ana can open her own', (await call(A, 'GET', null, { id: ana.id })).status === 200);

check('add by unknown name fails', (await call(A, 'POST', { action: 'add-friend', name: 'Nobody Here' })).status === 404);
check('cannot add yourself', (await call(A, 'POST', { action: 'add-friend', name: 'ana reyes' })).status === 400);
r = await call(A, 'POST', { action: 'add-friend', name: '  ben okafor ' });
check('add a friend by name (any case)', r.status === 200 && r.json.friend.id === ben.id, JSON.stringify(r.json));
await call(A, 'POST', { action: 'add-friend', name: 'Ben Okafor' });
check('adding twice keeps one entry', (await getFriends(ana.id)).length === 1);

r = await call(B, 'GET', null, { id: ana.id });
check('Ben, now added, opens it', r.status === 200 && r.json.owner.name === 'Ana Reyes' && r.json.snapshot.summary.lines[0] === 'Ana reads mostly in history.', JSON.stringify(r.json));
check('Cy, not added, still cannot', (await call(C, 'GET', null, { id: ana.id })).status === 404);
r = await call(B, 'GET');
check("Ben's list shows Ana's profile", r.json.shared.length === 1 && r.json.shared[0].owner.id === ana.id, JSON.stringify(r.json));
check('one way only: Ana cannot open Ben (nothing up, not added)', (await call(A, 'GET', null, { id: ben.id })).status === 404);
r = await call(A, 'GET');
check("Ana's own GET lists Ben as a friend and her profile as up", r.json.friends[0]?.name === 'Ben Okafor' && r.json.published === true, JSON.stringify(r.json));

check('a bad snapshot is refused', (await call(A, 'POST', { action: 'publish', snapshot: [1] })).status === 400);
check('a huge snapshot is refused', (await call(A, 'POST', { action: 'publish', snapshot: { x: 'y'.repeat(700_000) } })).status === 413);

check('unpublish', (await call(A, 'POST', { action: 'unpublish' })).status === 200);
check('after unpublish Ben cannot open it', (await call(B, 'GET', null, { id: ana.id })).status === 404);
check("and it leaves Ben's list", (await call(B, 'GET')).json.shared.length === 0);

await call(A, 'POST', { action: 'publish', snapshot: snap });
check('remove a friend', (await call(A, 'POST', { action: 'remove-friend', id: ben.id })).status === 200);
check('removed friend cannot open it', (await call(B, 'GET', null, { id: ana.id })).status === 404);

// Removing a member clears their profile and takes them off other lists.
await call(A, 'POST', { action: 'add-friend', name: 'Cy Lund' });
await call(C, 'POST', { action: 'publish', snapshot: snap });
await call(C, 'POST', { action: 'add-friend', name: 'Ana Reyes' });
await removeUser(cy.id);
check("a removed member leaves others' friends lists", !(await getFriends(ana.id)).includes(cy.id));
check("a removed member's profile is gone", (await call(A, 'GET')).json.shared.length === 0);

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
