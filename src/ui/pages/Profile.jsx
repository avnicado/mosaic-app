// Profiles. #/profile is your own: who can open it, how much each part shows,
// and a live preview of exactly what your friends see. #/u/<userId> is a
// friend's, when they've added you. There's no bio: everything on a profile
// comes from the record (src/data/profile.js).

import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as R from '../../data/record.js';
import { useRecord } from '../../data/hooks.js';
import {
  LEVELS, PARTS, snapshotOf, profileData, profileFields, plainSummary, ensureSummary, summaryWriting, flagLine,
  subscribeProfiles, getProfilesVersion, getProfilesState, refreshProfiles, addFriend, removeFriend, fetchProfile,
  setAudience, setLevels, toggleField,
} from '../../data/profile.js';
import { fieldsFrom, fieldHue, topicSlug, UNSORTED } from '../mosaic/model.js';
import { tessera } from '../mosaic/geometry.js';
import { buildReadingMosaic } from '../mosaic/build.js';
import { currentUser } from '../../session.js';
import { profilePath } from '../router.js';
import { Icon } from '../icons.jsx';
import { t, tp, loc } from '../../i18n/index.js';
import '../mosaic/mosaic.css';
import './profile.css';

const useProfiles = () => { useSyncExternalStore(subscribeProfiles, getProfilesVersion); return getProfilesState(); };
const fieldName = (f) => (f === UNSORTED ? t('unsorted') : t(f));
const monthYear = (ts) => new Date(ts).toLocaleDateString(loc(), { month: 'long', year: 'numeric' });
const shortDate = (ts) => new Date(ts).toLocaleDateString(loc(), { month: 'short', day: 'numeric' });
const levelName = (l) => LEVELS[l]?.name || '';

// ---- your own profile -------------------------------------------------------------------
export default function Profile() {
  const me = currentUser();
  const name = me?.name || t('You');
  const settings = useRecord(() => R.getProfile());
  const snap = useRecord(() => snapshotOf());
  const fields = useRecord(() => profileFields(profileData()));
  const profiles = useProfiles();
  useEffect(() => { refreshProfiles(); }, []);
  useEffect(() => { ensureSummary(); }, [settings.lv.summary, settings.hidden.join('|')]);

  const on = settings.aud === 'friends';
  const banner = !on
    ? t('Your profile is off, so nobody else can open it. This is what your friends would see if you turned it on.')
    : profiles.friends.length
      ? tp(profiles.friends.length, 'Only the friend you’ve added can see this.', 'Only the {n} friends you’ve added can see this.')
      : t('Your profile is on, but you haven’t added anyone yet, so nobody else can open it.');
  const hidden = settings.hidden.map(fieldName);

  return (
    <div className="page prof-page">
      <div className="eyebrow">{t('Profile')}</div>
      <div className="prof-grid">
        <div className="prof-body">
          <ProfileHead name={name} snap={snap} />
          <p className="prof-banner">{banner}{hidden.length > 0 && ' ' + tp(hidden.length, '{fields} is left out.', '{fields} are left out.', { fields: new Intl.ListFormat(loc(), { type: 'conjunction' }).format(hidden) })}</p>
          <ProfileView snap={snap} name={name} own />
        </div>
        <aside className="prof-panel">
          <SharedWithYou shared={profiles.shared} />
          <Audience on={on} profiles={profiles} />
          <Levels lv={settings.lv} />
          <LeaveOut fields={fields} hidden={settings.hidden} />
        </aside>
      </div>
    </div>
  );
}

// Profiles friends have shared with you. Only shown when there's at least one.
function SharedWithYou({ shared }) {
  if (!shared?.length) return null;
  return (
    <div className="prof-card">
      <h3>{t('Friends’ profiles')}</h3>
      <ul className="prof-friends prof-shared">{shared.map((s) => (
        <li key={s.owner.id}>
          <a href={'#' + profilePath(s.owner.id)}>{s.owner.name}</a>
          {s.updatedAt && <span className="prof-meta">{t('updated {date}', { date: shortDate(s.updatedAt) })}</span>}
        </li>
      ))}</ul>
    </div>
  );
}

function Audience({ on, profiles }) {
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const add = async (e) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true); setErr('');
    try { await addFriend(name.trim()); setName(''); } catch (x) { setErr(x.status === 404 ? t('Nobody on this Mosaic goes by that name.') : x.message); }
    setBusy(false);
  };
  return (
    <section className="prof-card">
      <h3>{t('Who can open it')}</h3>
      <p className="prof-note">{t('There’s no bio to write: everything on your profile comes from your record.')}</p>
      <div className="prof-radio" role="radiogroup" aria-label={t('Who can open it')}>
        <label><input type="radio" name="aud" checked={!on} onChange={() => setAudience('none')} /> {t('Nobody')}</label>
        <label><input type="radio" name="aud" checked={on} onChange={() => setAudience('friends')} /> {t('Friends I’ve added')}</label>
      </div>
      <div className="prof-label">{t('Friends')}</div>
      {profiles.friends.length > 0
        ? <ul className="prof-friends">{profiles.friends.map((f) => (
          <li key={f.id}><span>{f.name}</span><button className="btn link" onClick={() => removeFriend(f.id)}>{t('remove')}</button></li>
        ))}</ul>
        : <p className="prof-note">{t('Nobody yet. Add someone by the name they use on Mosaic.')}</p>}
      <form className="prof-add" onSubmit={add}>
        <input className="field" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('Their Mosaic name')} aria-label={t('Their Mosaic name')} />
        <button className="btn small" type="submit" disabled={busy || !name.trim()}><Icon name="plus" size={14} /> {t('Add')}</button>
      </form>
      {err && <p className="prof-err">{err}</p>}
      <p className="prof-note">{t('Adding someone lets them open your profile. It doesn’t let you see theirs; they add you for that.')}</p>
    </section>
  );
}

function Levels({ lv }) {
  const all = Object.values(lv);
  const same = all.every((x) => x === all[0]);
  return (
    <section className="prof-card">
      <h3>{t('How much they see')}</h3>
      <div className="prof-lvls">
        {LEVELS.map((L, i) => (
          <button key={L.key} type="button" className={`prof-lv ${same && all[0] === i ? 'on' : ''}`} aria-pressed={same && all[0] === i}
            onClick={() => setLevels({ summary: i, mosaic: i, goals: i })}>
            <b>{L.name}</b><span>{L.blurb}</span>
          </button>
        ))}
      </div>
      <details className="prof-fine" open={!same}>
        <summary>{t('Set each part separately')}</summary>
        <div className="prof-fine-grid">
          {PARTS.map((P) => (
            <React.Fragment key={P.key}>
              <label htmlFor={'lv-' + P.key}>{P.name}</label>
              <select id={'lv-' + P.key} value={lv[P.key]} onChange={(e) => setLevels({ [P.key]: Number(e.target.value) })}>
                {LEVELS.map((L, i) => <option key={L.key} value={i}>{L.name}</option>)}
              </select>
            </React.Fragment>
          ))}
        </div>
      </details>
    </section>
  );
}

function LeaveOut({ fields, hidden }) {
  if (!fields.length) return null;
  const off = new Set(hidden);
  return (
    <section className="prof-card">
      <h3>{t('Leave a field out')}</h3>
      <div className="prof-chips">
        {fields.map((f) => (
          <button key={f} type="button" className={`prof-chip ${off.has(f) ? 'off' : ''}`} aria-pressed={off.has(f)} onClick={() => toggleField(f)}>{fieldName(f)}</button>
        ))}
      </div>
      <p className="prof-note">{t('Its stones, quests and questions drop out, and the summary is rewritten without it.')}</p>
    </section>
  );
}

// ---- a friend's profile ---------------------------------------------------------------------
export function FriendProfile({ userId }) {
  const [got, setGot] = useState(null);
  const [err, setErr] = useState('');
  useEffect(() => {
    let live = true;
    fetchProfile(userId).then((j) => live && setGot(j)).catch((e) => live && setErr(e.status === 404 ? t('This profile isn’t shared with you.') : e.message));
    return () => { live = false; };
  }, [userId]);
  if (err) return <div className="page"><div className="eyebrow">{t('Profile')}</div><p className="muted">{err}</p></div>;
  if (!got) return <div className="page"><div className="eyebrow">{t('Profile')}</div><p className="muted">{t('Loading…')}</p></div>;
  return (
    <div className="page prof-page">
      <div className="eyebrow">{t('Profile')}</div>
      <div className="prof-body solo">
        <ProfileHead name={got.owner.name} snap={got.snapshot} updatedAt={got.updatedAt} />
        <ProfileView snap={got.snapshot} name={got.owner.name} />
      </div>
    </div>
  );
}

// ---- shared parts ------------------------------------------------------------------------------
function ProfileHead({ name, snap, updatedAt }) {
  const held = snap?.goals?.held?.count || 0;
  const quests = snap?.goals?.quests?.length || 0;
  const bits = [
    snap?.since && t('On Mosaic since {date}', { date: monthYear(snap.since) }),
    tp(held, '{n} question held', '{n} questions held'),
    tp(quests, '{n} quest', '{n} quests'),
    updatedAt && t('updated {date}', { date: shortDate(updatedAt) }),
  ].filter(Boolean);
  return (
    <header className="prof-head">
      <Avatar snap={snap} />
      <div>
        <h1>{name}</h1>
        <div className="prof-since">{bits.join(' · ')}</div>
      </div>
    </header>
  );
}

// Four stones in the colours of the biggest fields.
const STONES = ['M4,26 L9,8 L26,4 L29,24 L20,29 Z', 'M31,5 L50,7 L54,24 L33,28 Z', 'M5,31 L28,32 L30,53 L10,54 Z', 'M33,31 L53,29 L54,49 L37,54 L31,45 Z'];
function Avatar({ snap }) {
  const n = new Map();
  (snap?.mosaic?.pieces || []).forEach((p) => n.set(p.field, (n.get(p.field) || 0) + 1));
  const top = [...n.entries()].sort((a, b) => b[1] - a[1]).map(([f]) => f);
  return (
    <div className="prof-avatar" aria-hidden="true">
      <svg viewBox="0 0 58 58" width="58" height="58">
        {STONES.map((d, k) => <path key={k} d={d} fill={top.length ? tessera(fieldHue(top[k % top.length]), 0.6, 0) : 'var(--rule)'} stroke="var(--bg)" strokeWidth="1.6" />)}
      </svg>
    </div>
  );
}

export function ProfileView({ snap, name, own = false }) {
  if (!snap) return null;
  return (
    <>
      <Summary snap={snap} name={name} own={own} />
      <MosaicPart snap={snap} name={name} own={own} />
      <Goals snap={snap} own={own} />
    </>
  );
}

function PartHead({ title, part, snap, own }) {
  return (
    <div className="prof-shead">
      <h2>{title}</h2>
      {own && <span className="prof-lvtag">{t('Friends see: {level}', { level: levelName(snap.lv[part]) })}</span>}
    </div>
  );
}

// On a phone there's no hover to warn that a tap removes a line, so a tap only
// picks the line and a second button takes it out.
const touchOnly = () => typeof matchMedia === 'function' && matchMedia('(hover: none)').matches;

function Summary({ snap, name, own }) {
  useSyncExternalStore(subscribeProfiles, getProfilesVersion);
  const [picked, setPicked] = useState(null);
  const lines = snap.summary?.lines?.length ? snap.summary.lines : plainSummary(snap, name);
  const writing = own && summaryWriting();
  const touch = own && touchOnly();
  const tap = (l) => (touch ? setPicked(picked === l ? null : l) : flagLine(l));
  return (
    <section className="prof-section">
      <PartHead title={t('In short')} part="summary" snap={snap} own={own} />
      <div className="prof-summary">
        {lines.length
          ? <p>{lines.map((l, k) => (own
            ? <button key={k} type="button" className={`prof-line${picked === l ? ' picked' : ''}`} title={touch ? undefined : t('Wrong? Click to have it rewritten.')} onClick={() => tap(l)}>{l}</button>
            : <span key={k} className="prof-line">{l}</span>)).reduce((acc, el, k) => (k ? [...acc, ' ', el] : [el]), [])}</p>
          : <p className="muted">{t('Nothing to summarise yet.')}</p>}
        {touch && picked && lines.includes(picked) && (
          <div className="prof-pick">
            <button type="button" className="btn" onClick={() => { flagLine(picked); setPicked(null); }}>{t('This line is wrong')}</button>
            <button type="button" className="btn link" onClick={() => setPicked(null)}>{t('Keep it')}</button>
          </div>
        )}
        <div className="prof-sumfoot">
          <span>{snap.summary ? t('Written by Mosaic from {name}’s record. Rewritten each week.', { name }) : t('Mosaic hasn’t written this summary yet.')}</span>
          {own && (writing
            ? <span className="prof-writing">{t('Writing…')}</span>
            : <span>{touch ? t('You can’t edit it. Tap a line that’s wrong and it’s rewritten without it.') : t('You can’t edit it. Click a line that’s wrong and it’s rewritten without it.')} <button className="btn link" onClick={() => ensureSummary({ force: true })}>{t('Rewrite now')}</button></span>)}
        </div>
      </div>
    </section>
  );
}

const KIND_LABEL = {
  get moved() { return t('✦ moved them'); },
  get kept() { return t('kept or noted'); },
  get read() { return t('opened'); },
  get closed() { return t('– closed a question down'); },
};

function MosaicPart({ snap, name, own }) {
  const L = snap.lv.mosaic;
  const pieces = snap.mosaic.pieces;
  const [sel, setSel] = useState(null);
  const [focus, setFocus] = useState(null);
  const canvas = useRef(null);
  const svg = useMemo(() => {
    const ps = pieces.map((p) => ({ ...p, title: p.title || '', topics: p.topics || [], mediaType: p.mediaType || '', ts: 0 }));
    let s = buildReadingMosaic(fieldsFrom(ps));
    if (L < 1) s = s.replace(/<title>[\s\S]*?<\/title>/g, '');
    else if (L < 3) s = s.replace(/(<g class="rm-piece[^>]*>)<title>[\s\S]*?<\/title>/g, '$1');
    return s;
  }, [pieces, L]);
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    c.querySelectorAll('.on,.sel').forEach((el) => el.classList.remove('on', 'sel'));
    c.classList.toggle('hl', !!focus);
    if (focus) c.querySelectorAll(`[data-t~="${topicSlug(focus)}"]`).forEach((el) => el.classList.add('on'));
    if (sel) c.querySelector(`[data-item="${sel}"]`)?.classList.add('sel');
  }, [svg, sel, focus]);

  if (!pieces.length) {
    return (
      <section className="prof-section">
        <PartHead title={t('Mosaic')} part="mosaic" snap={snap} own={own} />
        <p className="rm-empty">{t('Nothing read yet. Each thing read, watched or heard becomes a stone here.')}</p>
      </section>
    );
  }
  const topicN = new Map();
  pieces.forEach((p) => (p.topics || []).forEach((x) => topicN.set(x, (topicN.get(x) || 0) + 1)));
  const fieldsN = new Set(pieces.map((p) => p.field)).size;
  const p = pieces.find((x) => x.id === sel);
  const chip = (x, n) => (
    <button key={x} type="button" className={`prof-chip ${focus === x ? 'on' : ''}`} onClick={() => setFocus(focus === x ? null : x)}>{x}{n != null && <i>{n}</i>}</button>
  );
  const st = snap.mosaic.stats;
  const trend = st && { spreading: t('Spreading out'), narrowing: t('Narrowing in'), steady: t('Steady'), early: t('Too early to tell') }[st.trend];
  const kept = L >= 3 ? pieces.filter((x) => x.note) : [];

  return (
    <section className="prof-section">
      <PartHead title={t('Mosaic')} part="mosaic" snap={snap} own={own} />
      <div className="rm-count">{[tp(pieces.length, '{n} item read or seen', '{n} items read or seen'), tp(fieldsN, '{n} field', '{n} fields'), L >= 1 && tp(topicN.size, '{n} topic', '{n} topics')].filter(Boolean).join(' · ')}</div>
      <div className="rm-canvas-wrap">
        <div ref={canvas} className={`rm-canvas prof-canvas lv-${L}`} dangerouslySetInnerHTML={{ __html: svg }}
          onClick={(e) => {
            if (L === 0) return;
            const id = e.target.closest('[data-item]')?.getAttribute('data-item');
            setSel(id || null);
            if (!id) setFocus(null);
          }} />
      </div>
      {!p || L === 0
        ? <p className="rm-hint" data-scroll-hint={t('Scroll the floor sideways. ')}>{L === 0 ? t('At Outline, each stone is one item, but nothing about it is shown.') : L === 3 ? t('Click a stone to see the item. Click a topic to light up everything that shares it.') : t('Click a stone to see its topics. Titles stay private at this level.')}</p>
        : (
          <div className="rm-detail">
            <div className="rm-detail-body">
              {L === 3
                ? <>
                  <div className="rm-detail-title">{p.url ? <a href={p.url} target="_blank" rel="noopener noreferrer">{p.title}</a> : p.title}</div>
                  <div className="rm-detail-meta">{[p.source, fieldName(p.field), KIND_LABEL[p.kind]].filter(Boolean).join(' · ')}</div>
                  {p.note && <p className="rm-note">{p.note}</p>}
                </>
                : <>
                  <div className="rm-detail-title">{L === 2 ? t('An item that {kind}', { kind: KIND_LABEL[p.kind] }) : t('One item')}</div>
                  <div className="rm-detail-meta">{fieldName(p.field)} · {t('title kept private')}</div>
                </>}
              {(p.topics || []).length > 0 && <div className="prof-chips">{p.topics.map((x) => chip(x))}</div>}
            </div>
            <button className="rm-x" aria-label={t('Close')} onClick={() => setSel(null)}><Icon name="x" size={14} /></button>
          </div>
        )}
      {L >= 1 && topicN.size > 0 && (
        <>
          <div className="prof-label">{t('Most-visited topics')}</div>
          <div className="prof-chips">{[...topicN.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([x, n]) => chip(x, n))}</div>
        </>
      )}
      {st && (
        <div className="prof-stats">
          <div><b>{(st.breadth || 1).toFixed(1)}</b><span>{t('fields’ worth')}</span></div>
          {st.overlap != null && <div><b>{Math.round(st.overlap * 100)}%</b><span>{t('familiar ground')}</span></div>}
          <div><b className="w">{trend}</b><span>{t('direction')}</span></div>
        </div>
      )}
      {kept.length > 0 && (
        <>
          <div className="prof-label">{t('Kept, with a note')}</div>
          <ul className="prof-kept">{kept.slice(-8).reverse().map((x) => (
            <li key={x.id}><b>{x.title}</b>{x.source && <span className="muted"> · {x.source}</span>}<q>{x.note}</q></li>
          ))}</ul>
        </>
      )}
      {own && L < 3 && <p className="prof-note">{t('{name}, your own titles are hidden here too, so you see exactly what friends see.', { name })}</p>}
    </section>
  );
}

const STATUS = {
  done: { cls: 'done', get label() { return t('done for now'); } },
  exploring: { cls: 'exploring', get label() { return t('exploring'); } },
  open: { cls: 'open', get label() { return t('not yet'); } },
  'set aside': { cls: 'aside', get label() { return t('set aside'); } },
};

function Goals({ snap, own }) {
  const L = snap.lv.goals;
  const { quests, held } = snap.goals;
  return (
    <section className="prof-section">
      <PartHead title={t('Goals')} part="goals" snap={snap} own={own} />
      {quests.length
        ? <div className="prof-quests">{quests.map((q, k) => {
          const c = (s) => q.map.filter((b) => b.status === s).length;
          const pct = (s) => (q.map.length ? (100 * c(s)) / q.map.length : 0);
          return (
            <div key={k} className="prof-card prof-quest">
              <div className="prof-label">{t('Quest · {field}', { field: fieldName(q.field) })}</div>
              <h3>{q.title || t('A quest in {field}', { field: fieldName(q.field) })}</h3>
              {L >= 2
                ? <ul className="prof-regions">{q.map.map((b, i) => <li key={i}><span>{b.title}</span><span className="muted">{STATUS[b.status]?.label || b.status}</span></li>)}</ul>
                : <div className="prof-stones">{q.map.map((b, i) => <i key={i} className={`prof-st ${STATUS[b.status]?.cls || 'open'}`} />)}</div>}
              <div className="prof-prog"><i style={{ width: pct('done') + '%', background: 'var(--sage)' }} /><i style={{ width: pct('exploring') + '%', background: 'var(--gold)' }} /></div>
              <div className="prof-meta">
                {q.map.length ? tp(q.map.length, '{done} of {n} region done for now', '{done} of {n} regions done for now', { done: c('done') }) : t('No map yet')}
                {L >= 1 && q.works > 0 && ' · ' + t('{landed} of {n} works landed', { landed: q.landed, n: q.works })}
              </div>
            </div>
          );
        })}</div>
        : <p className="muted">{t('No quests to show.')}</p>}
      {quests.length > 0 && (
        <div className="prof-legend">{['done', 'exploring', 'open', 'set aside'].map((s) => <span key={s}><i className={`prof-st ${STATUS[s].cls}`} />{STATUS[s].label}</span>)}</div>
      )}
      <h3 className="prof-sub">{t('Questions held')}</h3>
      <p className="prof-counts">
        {tp(held.count, 'Holding {n} question.', 'Holding {n} questions.')}{' '}
        {held.sessions > 0 && tp(held.sessions, 'Of {n} finished session, {real} really moved a question; {moved} of the {held} have moved at least once.', 'Of {n} finished sessions, {real} really moved a question; {moved} of the {held} have moved at least once.', { real: held.real, moved: held.moved, held: held.count })}
      </p>
      {L >= 2 && held.list?.length > 0 && (
        <ul className="prof-threads">{held.list.map((q, k) => (
          <li key={k}>
            <span className={`prof-dot ${q.real ? 'real' : ''}`} />
            <div>
              <div className="prof-q">{q.q}</div>
              <div className="prof-meta">{[
                tp(q.sessions, '{n} session', '{n} sessions'),
                t('{n} real', { n: q.real }), t('{n} cosmetic', { n: q.cosmetic }),
                t('since {date}', { date: shortDate(q.since) }),
                q.closedAt && t('closed {date}', { date: shortDate(q.closedAt) }),
                q.quiet && t('quiet'),
              ].filter(Boolean).join(' · ')}</div>
              {q.began && <div className="prof-meta">{t('Began as:')} <i>{q.began}</i></div>}
              {q.synthesis && <p className="prof-synth">{q.synthesis}</p>}
            </div>
          </li>
        ))}</ul>
      )}
    </section>
  );
}
