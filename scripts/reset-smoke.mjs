// Headless check of the owner-made password reset link, in-process, against a
// throwaway file store:   node scripts/reset-smoke.mjs
// Never touches the live record: MOSAIC_DATA_DIR forces files and ignores Upstash keys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.MOSAIC_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mosaic-reset-'));
process.env.APP_PASSWORD = 'owner-password-for-test';
delete process.env.VERCEL;

const { default: usersRoute } = await import('../server/routes/users.js');
const { default: resetRoute } = await import('../server/routes/reset.js');
const { sessionCookie, checkLogin, currentUser } = await import('../server/auth.js');
const { createInvite, joinWithInvite, getUser } = await import('../server/users.js');
const { hashUpdate, hashGetAll, recordHash } = await import('../server/store.js');

let ipN = 0;
const call = async (route, cookie, method, body, query = {}) => {
  const req = { method, body, query, headers: { cookie, 'x-forwarded-for': `10.0.0.${++ipN}` } };
  const out = { status: 200, json: null, cookie: null };
  const res = {
    setHeader(k, v) { if (k === 'set-cookie') out.cookie = v; },
    status(c) { out.status = c; return res; },
    json(o) { out.json = o; return res; },
  };
  await route(req, res);
  return out;
};
let failed = 0;
const check = (name, ok, extra = '') => { console.log(ok ? 'ok  ' : 'FAIL', name, ok ? '' : extra); if (!ok) failed++; };

const inv = await createInvite();
const member = await joinWithInvite(inv.code, 'Test Member', 'old-password-1');
const other = await joinWithInvite((await createInvite()).code, 'Other Member', 'other-password-1');
await hashUpdate(recordHash(member.id), { set: { 'm2:threads': JSON.stringify([{ id: 't1', q: 'kept?' }]) } });
const ownerCookie = sessionCookie('owner').split(';')[0];
const memberCookie = sessionCookie(member.id).split(';')[0];

// Only the owner can make a link.
check('signed-out cannot make a reset', (await call(usersRoute, '', 'POST', { action: 'reset', id: member.id })).status === 401);
check('a member cannot make a reset', (await call(usersRoute, memberCookie, 'POST', { action: 'reset', id: other.id })).status === 403);
check('no reset for the owner', (await call(usersRoute, ownerCookie, 'POST', { action: 'reset', id: 'owner' })).status === 404);
check('no reset for an unknown id', (await call(usersRoute, ownerCookie, 'POST', { action: 'reset', id: 'nope' })).status === 404);

const first = await call(usersRoute, ownerCookie, 'POST', { action: 'reset', id: member.id });
check('owner makes a reset link', first.status === 200 && first.json.reset?.code && first.json.reset.userId === member.id, JSON.stringify(first.json));
const made = await call(usersRoute, ownerCookie, 'POST', { action: 'reset', id: member.id });
const code = made.json.reset.code;
let list = await call(usersRoute, ownerCookie, 'GET');
check('a new link replaces the old one', list.json.resets.length === 1 && list.json.resets[0].code === code, JSON.stringify(list.json.resets));
check('the old link is dead', (await call(resetRoute, '', 'GET', null, { code: first.json.reset.code })).json.valid === false);
check('the listing carries no password data', !JSON.stringify(list.json).includes('salt'));

const look = await call(resetRoute, '', 'GET', null, { code });
check('the link is valid and names the member', look.json.valid === true && look.json.name === 'Test Member', JSON.stringify(look.json));
check('a made-up code is not valid', (await call(resetRoute, '', 'GET', null, { code: 'made-up' })).json.valid === false);
check('a short password is refused', (await call(resetRoute, '', 'POST', { code, password: 'short' })).status === 400);
check('a refused try leaves the link usable', (await call(resetRoute, '', 'GET', null, { code })).json.valid === true);

const done = await call(resetRoute, '', 'POST', { code, password: 'new-password-1' });
check('the reset signs them in', done.status === 200 && done.json.user?.id === member.id && /m2_session=/.test(done.cookie || ''), JSON.stringify(done));
const signedIn = await currentUser({ headers: { cookie: done.cookie.split(';')[0] } });
check('the new cookie is the member', signedIn?.id === member.id);
check('the new password works', (await checkLogin('Test Member', 'new-password-1', '10.9.9.1')).ok);
check('the old password no longer works', !(await checkLogin('Test Member', 'old-password-1', '10.9.9.2')).ok);
check('the other member is untouched', (await checkLogin('Other Member', 'other-password-1', '10.9.9.3')).ok);
const after = await getUser(member.id);
check('name and id stay the same', after.name === 'Test Member' && after.id === member.id && after.createdAt === member.createdAt);
const rec = await hashGetAll(recordHash(member.id));
check('their record is untouched', JSON.parse(rec['m2:threads'] || '[]')[0]?.q === 'kept?');
check('the link works only once', (await call(resetRoute, '', 'POST', { code, password: 'another-password' })).status === 410);
check('a used link drops off the list', (await call(usersRoute, ownerCookie, 'GET')).json.resets.length === 0);

// Revoke an unused link.
const r2 = (await call(usersRoute, ownerCookie, 'POST', { action: 'reset', id: other.id })).json.reset.code;
check('owner can revoke an unused link', (await call(usersRoute, ownerCookie, 'POST', { action: 'revoke-reset', code: r2 })).status === 200);
check('a revoked link is dead', (await call(resetRoute, '', 'POST', { code: r2, password: 'whatever-123' })).status === 410);

// An expired link.
const r3 = (await call(usersRoute, ownerCookie, 'POST', { action: 'reset', id: other.id })).json.reset;
const all = await hashGetAll('m2:resets');
await hashUpdate('m2:resets', { set: { [r3.code]: JSON.stringify({ ...JSON.parse(all[r3.code]), expiresAt: Date.now() - 1 }) } });
check('an expired link is dead', (await call(resetRoute, '', 'POST', { code: r3.code, password: 'whatever-123' })).status === 410);

// Removing a member drops their open link.
const r4 = (await call(usersRoute, ownerCookie, 'POST', { action: 'reset', id: other.id })).json.reset.code;
await call(usersRoute, ownerCookie, 'POST', { action: 'remove', id: other.id });
check('removing a member drops their link', !(await hashGetAll('m2:resets'))[r4]);

fs.rmSync(process.env.MOSAIC_DATA_DIR, { recursive: true, force: true });
console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
