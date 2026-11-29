// The whole-app demo video's director: a scripted camera, pointer, captions
// and effects over the real app, stepped one frame at a time by capture.mjs
// (window.__demo.frame(t)). Adapted from demo-video/director.js (the Views
// video). Demo-only: none of this ships.
//
// Everything is a pure function of the time t, except the clicks, typing and
// page changes, which drive the real app once, in order, when their time comes.
// The app's own waits (model answers, the Promenade's pause before it looks
// further) run on this clock too, so the film plays at a natural pace however
// slowly its frames are taken.
import '../demo-video/director.css';
import './demo.css';
import { LIVE } from './fixtures.js';

const W = 1920, H = 1080;
const params = new URLSearchParams(location.search);
const OPTS = { captions: params.get('captions') !== '0' };

// ---------- the clock ----------
window.__demoT = 0;
// Timers of a quarter second or more wait on the film's clock, not the wall's.
const realSetTimeout = window.setTimeout.bind(window), realClearTimeout = window.clearTimeout.bind(window);
let fakeId = 1e6;
const virtual = new Map();
window.setTimeout = (fn, ms, ...args) => {
  if (!(ms >= 250) || typeof fn !== 'function') return realSetTimeout(fn, ms, ...args);
  const id = ++fakeId, end = window.__demoT + ms / 1000;
  const tick = () => { if (!virtual.has(id)) return; if (window.__demoT >= end) { virtual.delete(id); fn(...args); } else virtual.set(id, realSetTimeout(tick, 12)); };
  virtual.set(id, realSetTimeout(tick, 12));
  return id;
};
window.clearTimeout = (id) => { if (virtual.has(id)) { realClearTimeout(virtual.get(id)); virtual.delete(id); } else realClearTimeout(id); };

// ---------- maths ----------
const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(b, x));
const lerp = (a, b, e) => a + (b - a) * e;
const prog = (t, a, b) => clamp((t - a) / (b - a));
const E = {
  linear: (x) => x,
  inOut: (x) => (x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2),
  inOutSine: (x) => -(Math.cos(Math.PI * x) - 1) / 2,
  out: (x) => 1 - Math.pow(1 - x, 3),
  outQuint: (x) => 1 - Math.pow(1 - x, 5),
  outBack: (x) => { const c1 = 1.5, c3 = c1 + 1; return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2); },
};
function rng(seed) {
  let a = seed >>> 0 || 1;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const windowW = (t, a, b, fin = 0.35, fout = 0.3) => Math.min(E.inOutSine(prog(t, a, a + fin)), 1 - E.inOutSine(prog(t, b - fout, b)));

// ---------- the stage ----------
const html = document.documentElement;
html.classList.add('demo');
const root = document.getElementById('root');
const layer = document.createElement('div');
layer.id = 'demo-layer';
document.body.appendChild(layer);
const mk = (cls, inner = '', parent = layer) => { const d = document.createElement('div'); d.className = cls; d.innerHTML = inner; parent.appendChild(d); return d; };

// ---------- camera ----------
let cam = { x: W / 2, y: H / 2, s: 1 };
let applied = null;
function applyCam(c) {
  cam = c;
  const key = `${c.x.toFixed(3)},${c.y.toFixed(3)},${c.s.toFixed(5)}`;
  if (key === applied) return;
  applied = key;
  root.style.transform = `translate(${(W / 2 - c.x * c.s).toFixed(3)}px, ${(H / 2 - c.y * c.s).toFixed(3)}px) scale(${c.s.toFixed(5)})`;
}
const toScreen = (p) => ({ x: W / 2 + (p.x - cam.x) * cam.s, y: H / 2 + (p.y - cam.y) * cam.s });
function crect(el) {
  if (!el) return { x: W / 2, y: H / 2, w: 1, h: 1, cx: W / 2, cy: H / 2 };
  const r = el.getBoundingClientRect();
  const x = (r.left - W / 2) / cam.s + cam.x, y = (r.top - H / 2) / cam.s + cam.y;
  return { x, y, w: r.width / cam.s, h: r.height / cam.s, cx: x + r.width / cam.s / 2, cy: y + r.height / cam.s / 2 };
}
const $ = (sel, i = 0) => () => document.querySelectorAll(sel)[i];
const $find = (sel, text, within) => () => [...(within?.() || document).querySelectorAll(sel)].find((e) => e.textContent.includes(text));

// Camera targets, each resolved once, when the move toward it starts.
const at = (x, y, s) => () => ({ x, y, s });
const look = (get, s, ox = 0, oy = 0) => () => { const r = crect(get()); return { x: r.cx - ox / s, y: r.cy - oy / s, s }; };
const topOf = (get, s, ox = 0, top = 60) => () => { const r = crect(get()); return { x: r.cx - ox / s, y: r.y + (540 - top) / s, s }; };
const fit = (get, w, h, ox = 0, oy = 0) => () => { const r = crect(get()); const s = Math.min(w / r.w, h / r.h); return { x: r.cx - ox / s, y: r.cy - oy / s, s }; };
// Several elements framed together: their union fills a w×h box.
const fitAll = (gets, w, h, ox = 0, oy = 0, maxS = 3) => () => {
  const rs = gets.map((g) => crect(g()));
  const x0 = Math.min(...rs.map((r) => r.x)), y0 = Math.min(...rs.map((r) => r.y));
  const x1 = Math.max(...rs.map((r) => r.x + r.w)), y1 = Math.max(...rs.map((r) => r.y + r.h));
  const s = Math.min(maxS, w / (x1 - x0), h / (y1 - y0));
  return { x: (x0 + x1) / 2 - ox / s, y: (y0 + y1) / 2 - oy / s, s };
};

function track(keys, mix) {
  keys.sort((a, b) => a.t - b.t);
  const val = [];
  const get = (i) => (val[i] ??= (typeof keys[i].to === 'function' ? keys[i].to() : keys[i].to));
  return (t) => {
    if (t <= keys[0].t) return get(0);
    let i = 0;
    while (i + 1 < keys.length && keys[i + 1].t <= t) i++;
    if (i === keys.length - 1) return get(i);
    const a = get(i), next = keys[i + 1];
    const t0 = next.from ?? keys[i].t;
    if (t < t0) return a;
    const b = get(i + 1);
    const e = (E[next.ease] || E.inOut)(prog(t, t0, next.t));
    return mix(a, b, e, next);
  };
}
const camMix = (a, b, e) => {
  const s = Math.exp(lerp(Math.log(a.s), Math.log(b.s), e));
  const wa = (1 - e) / a.s, wb = e / b.s, k = wa + wb ? wb / (wa + wb) : e;
  const ee = lerp(e, k, 0.6);
  return { x: lerp(a.x, b.x, ee), y: lerp(a.y, b.y, ee), s };
};
const ptMix = (a, b, e, key) => {
  const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
  const bow = (key.bow ?? 0.1) * d * Math.sin(Math.PI * e);
  return { x: lerp(a.x, b.x, e) - (dy / (d || 1)) * bow, y: lerp(a.y, b.y, e) + (dx / (d || 1)) * bow };
};

// ---------- driving the page ----------
const settle = () => new Promise((r) => realSetTimeout(r, 30));
async function click(el) {
  if (!el) { console.warn('[director] nothing to click'); return; }
  const keep = root.style.transform;
  root.style.transform = 'none';
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const o = { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, button: 0, pointerId: 1, pointerType: 'mouse', isPrimary: true, view: el.ownerDocument.defaultView };
  const PE = el.ownerDocument.defaultView.PointerEvent, ME = el.ownerDocument.defaultView.MouseEvent;
  el.dispatchEvent(new PE('pointerdown', o));
  el.dispatchEvent(new ME('mousedown', o));
  if (el.focus && /^(INPUT|TEXTAREA)$/.test(el.tagName)) el.focus({ preventScroll: true });
  el.dispatchEvent(new PE('pointerup', o));
  el.dispatchEvent(new ME('mouseup', o));
  el.dispatchEvent(new ME('click', o));
  await settle(); await settle();
  root.style.transform = keep;
  applied = null;
}
function typeInto(el, text) {
  if (!el) return;
  const W_ = el.ownerDocument.defaultView;
  const proto = el.tagName === 'TEXTAREA' ? W_.HTMLTextAreaElement.prototype : W_.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
  el.dispatchEvent(new W_.Event('input', { bubbles: true }));
}
async function route(hash, waitFor) {
  location.hash = hash;
  for (let i = 0; i < 200 && waitFor && !document.querySelector(waitFor); i++) await settle();
  for (let i = 0; i < 6; i++) await settle();
}
// The Promenade's "about 0 min in all" (the app can't yet print a total of a
// day or more) is kept off screen in the film.
function hideZeroTotal(doc) {
  for (const el of doc.querySelectorAll('.tm-count')) el.style.visibility = / 0 min in all/.test(el.textContent) ? 'hidden' : '';
}

// ---------- CSS animations on the film's clock ----------
const animStart = new WeakMap();
function stepAnimations(t, doc = document) {
  for (const a of doc.getAnimations()) {
    if (a.effect?.target && layer.contains(a.effect.target)) continue;
    if (!animStart.has(a)) { animStart.set(a, t); a.pause(); }
    const local = (t - animStart.get(a)) * 1000;
    try { a.currentTime = local; } catch {}
    const end = a.effect?.getComputedTiming?.().endTime;
    if (Number.isFinite(end) && local >= end) { try { a.finish(); } catch {} }
  }
}

// ---------- the layer's parts ----------
const spot = mk('dm-spot');
const phones = mk('dm-phones');
const flash = mk('dm-flash');
const cap = mk('dm-cap', '<span class="dm-cap-in"><span class="dm-cap-eye"></span><span class="dm-cap-text"></span></span>');
const opening = mk('dm-card');
const ending = mk('dm-card');
const ripple = mk('dm-ripple');
const cursor = mk('dm-cursor', `<svg viewBox="0 0 24 24"><path d="M3.2 1.6 L3.2 19.4 L7.9 15 L11 22 L14.2 20.6 L11.2 13.8 L17.6 13.6 Z" fill="#1a1612" stroke="#fbf6ee" stroke-width="1.5" stroke-linejoin="round"/></svg>`);

// ---------- effects ----------
const effects = [];
function effect(t0, t1, fx) { effects.push({ t0, t1, ...fx, state: 'idle' }); }
function runEffects(t) {
  for (const f of effects) {
    const armAt = f.armAt ?? f.t0;
    if (t < armAt || f.state === 'done') continue;
    if (f.state === 'idle') { f.arm?.(t); f.state = 'on'; }
    if (t <= f.t1) f.apply?.(t);
    else { f.apply?.(f.t1); f.finish?.(); f.state = 'done'; }
  }
}

// A quiet frame around one thing on screen.
function spotlight(t0, t1, get, { pad = 10, dim = 0.3 } = {}) {
  effect(t0, t1, {
    apply(t) {
      const el = get(); if (!el) return;
      const r = el.getBoundingClientRect();
      Object.assign(spot.style, { left: `${r.left - pad}px`, top: `${r.top - pad}px`, width: `${r.width + pad * 2}px`, height: `${r.height + pad * 2}px` });
      spot.style.opacity = windowW(t, t0, t1, 0.4, 0.4).toFixed(3);
      spot.style.boxShadow = `0 0 0 4000px rgba(26, 22, 18, ${dim})`;
    },
    finish() { spot.style.opacity = 0; },
  });
}
// A cut between pages: the paper comes up, the page changes under it, the paper goes.
function cut(tc, fn, { fin = 0.28, fout = 0.4 } = {}) {
  events.push({ t: tc - 0.02, fn, done: false });
  effect(tc - fin, tc + fout, {
    apply(t) { flash.style.opacity = (t < tc ? E.inOutSine(prog(t, tc - fin, tc)) : 1 - E.inOutSine(prog(t, tc + 0.06, tc + fout))).toFixed(3); },
    finish() { flash.style.opacity = 0; },
  });
}
// Fade some of the page up, after it lands.
function reveal(t0, t1, parts) {
  let els = [];
  effect(t0, t1, {
    arm() { els = parts.map(([sel, a, b]) => ({ list: [...document.querySelectorAll(sel)], a, b })); },
    apply(t) {
      for (const { list, a, b } of els) {
        const p = E.out(prog(t, a, b));
        for (const el of list) { el.style.opacity = p; el.style.transform = p < 1 ? `translateY(${(14 * (1 - p)).toFixed(2)}px)` : ''; }
      }
    },
    finish() { for (const { list } of els) for (const el of list) { el.style.opacity = ''; el.style.transform = ''; } },
  });
}
// The Promenade's tiles rain down and settle, from the centre out.
function rain(t0, { dur = 2.0, fall = 0.7, seed = 7, only = null, armAt = t0, labelsAt = null } = {}) {
  let cells = [], labels = [];
  const settleT = 0.45;
  effect(t0, t0 + dur + fall + settleT + 1.2, {
    armAt,
    arm() {
      const svg = document.querySelector('.tm-svg');
      if (!svg) return;
      const ctm = svg.getScreenCTM();
      const u = Math.hypot(ctm.a, ctm.b);
      const vb = svg.viewBox.baseVal;
      const cx = vb.x + vb.width / 2, cy = vb.y + vb.height / 2, R = vb.width / 2;
      const rand = rng(seed);
      const list = [...document.querySelectorAll('.tm-tile')].filter((el) => !only || only(el));
      cells = list.map((el) => {
        const bb = el.getBBox();
        const d = Math.hypot(bb.x + bb.width / 2 - cx, bb.y + bb.height / 2 - cy) / R;
        const sy = ctm.f + (bb.y + bb.height / 2) * ctm.d;
        const delay = clamp(d) * dur * 0.7 + rand() * dur * 0.3;
        el.style.transformBox = 'fill-box'; el.style.transformOrigin = 'center';
        return { el, delay, dy: -(sy + 120 + rand() * 260) / u, dx: (rand() - 0.5) * 30, r0: (rand() - 0.5) * 40, bh: 2 + rand() * 4 };
      });
      labels = only ? [] : [...document.querySelectorAll('.tm-rim-g, .tm-labels, .tm-hub')].map((el, i) => ({ el, a: (labelsAt ?? dur + fall) + i * 0.03 }));
    },
    apply(t) {
      for (const c of cells) {
        const local = t - t0 - c.delay;
        let x = 0, y = 0, rot = 0, op = 1;
        if (local < 0) op = 0;
        else if (local < fall) { const p = local / fall, e = p * p; y = c.dy * (1 - e); x = c.dx * (1 - e); rot = c.r0 * (1 - e); op = Math.min(1, p * 3); }
        else if (local < fall + settleT) { const q = (local - fall) / settleT; y = -c.bh * Math.abs(Math.sin(q * Math.PI * 2)) * (1 - q) * (1 - q); }
        c.el.style.opacity = op;
        c.el.style.transform = x || y || rot ? `translate(${x.toFixed(2)}px, ${y.toFixed(2)}px) rotate(${rot.toFixed(2)}deg)` : '';
      }
      for (const l of labels) { const p = E.out(prog(t - t0, l.a, l.a + 0.6)); l.el.style.opacity = p.toFixed(3); }
    },
    finish() {
      for (const c of cells) { c.el.style.opacity = ''; c.el.style.transform = ''; }
      for (const l of labels) l.el.style.opacity = '';
    },
  });
}

// ---------- captions ----------
const captions = [];
const caption = (t0, t1, text, eye = '') => captions.push({ t0, t1, text, eye });
function drawCaption(t) {
  if (!OPTS.captions) { cap.style.opacity = 0; return; }
  const c = captions.find((x) => t >= x.t0 && t < x.t1);
  if (!c) { cap.style.opacity = 0; return; }
  if (cap.dataset.key !== `${c.t0}`) {
    cap.dataset.key = `${c.t0}`;
    cap.querySelector('.dm-cap-eye').textContent = c.eye;
    cap.querySelector('.dm-cap-eye').style.display = c.eye ? '' : 'none';
    cap.querySelector('.dm-cap-text').textContent = c.text;
  }
  const pin = E.out(prog(t, c.t0, c.t0 + 0.45)), pout = E.inOutSine(prog(t, c.t1 - 0.32, c.t1));
  cap.style.opacity = (pin * (1 - pout)).toFixed(3);
  cap.style.transform = `translateY(${(14 * (1 - pin) + 6 * pout).toFixed(2)}px)`;
}

// ---------- cards ----------
const TESSERAE = ['M3 4h7.5l-1 7H3z', 'M12 3.5l8.5 1.5-1.5 6.5-8-1z', 'M3 12.5h6.5l1.5 8H3z', 'M11.5 11.8l8 1.2L21 20.5h-8.5z'];
const TESS_COLORS = ['#8f2418', '#b8923a', '#6b7559', '#4a4038'];
const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
const LINES = {
  open: ['Some questions are worth', 'holding for weeks.'],
  tag: 'Hold a question until it moves.',
};
function buildCards() {
  const words = (s) => s.split(' ').map((w) => `<span class="w">${esc(w)}</span>`).join(' ');
  opening.innerHTML = `<p class="dm-card-eye">Mosaic</p><p class="dm-card-line">${words(LINES.open[0])}<br>${words(LINES.open[1])}</p>`;
  ending.innerHTML = `<div class="dm-brand"><svg viewBox="0 0 24 24">${TESSERAE.map((d, i) => `<path d="${d}" fill="${TESS_COLORS[i]}" style="transform-box:fill-box;transform-origin:center"/>`).join('')}</svg>
    <span class="dm-brand-name">Mosaic</span></div><div class="dm-rule"></div><p class="dm-end-tag">${esc(LINES.tag)}</p>`;
}
function drawOpening(t, t0, t1) {
  const out = E.inOutSine(prog(t, t1 - 0.7, t1));
  opening.style.opacity = (1 - out).toFixed(3);
  opening.style.display = t > t1 ? 'none' : '';
  opening.querySelectorAll('.w').forEach((w, i) => {
    const p = E.out(prog(t, t0 + 0.35 + i * 0.13, t0 + 1.05 + i * 0.13));
    w.style.opacity = p.toFixed(3);
    w.style.transform = `translateY(${(26 * (1 - p)).toFixed(2)}px)`;
  });
  opening.querySelector('.dm-card-eye').style.opacity = E.out(prog(t, t0 + 0.1, t0 + 0.8)).toFixed(3);
  opening.querySelector('.dm-card-line').style.transform = `scale(${lerp(1, 1.035, E.inOutSine(prog(t, t0, t1))).toFixed(4)})`;
}
function drawEnding(t, t0) {
  ending.style.display = t < t0 ? 'none' : '';
  ending.style.opacity = E.inOutSine(prog(t, t0, t0 + 0.8)).toFixed(3);
  ending.querySelectorAll('.dm-brand path').forEach((p, i) => {
    const a = t0 + 0.5 + i * 0.16, local = t - a, fall = 0.55;
    let y = 0, rot = 0, op = 1;
    if (local < 0) { op = 0; y = -40; } else if (local < fall) { const q = local / fall; y = -40 * (1 - q * q); rot = (i % 2 ? 1 : -1) * 30 * (1 - q * q); op = Math.min(1, q * 3); } else if (local < fall + 0.35) { const q = (local - fall) / 0.35; y = -1.2 * Math.abs(Math.sin(q * Math.PI * 2)) * (1 - q) * (1 - q); }
    p.style.opacity = op; p.style.transform = `translate(0px, ${y.toFixed(2)}px) rotate(${rot.toFixed(1)}deg)`;
  });
  const name = ending.querySelector('.dm-brand-name');
  const pn = E.out(prog(t, t0 + 1.0, t0 + 1.8));
  name.style.opacity = pn.toFixed(3); name.style.transform = `translateX(${(-18 * (1 - pn)).toFixed(2)}px)`;
  ending.querySelector('.dm-rule').style.width = `${(560 * E.inOut(prog(t, t0 + 1.7, t0 + 2.6))).toFixed(1)}px`;
  const pt = E.out(prog(t, t0 + 2.2, t0 + 3.1));
  const tagEl = ending.querySelector('.dm-end-tag');
  tagEl.style.opacity = pt.toFixed(3); tagEl.style.transform = `translateY(${(14 * (1 - pt)).toFixed(2)}px)`;
  ending.firstChild.style.transform = `scale(${lerp(1, 1.03, E.inOutSine(prog(t, t0, t0 + 7))).toFixed(4)})`;
}

// ---------- the phones ----------
// Two phones, each the real app in a phone-width frame on the same record.
const frames = [];
function buildPhones() {
  const src = (r) => `/demo-app/app.html?director=0&keep=1&route=${encodeURIComponent(r)}`;
  phones.innerHTML = '';
  frames.length = 0;
  for (const r of ['#/', '#/promenade']) {
    const ph = mk('dm-phone', '', phones);
    const f = document.createElement('iframe');
    f.src = src(r);
    ph.appendChild(f);
    frames.push(f);
  }
}
const fdoc = (i) => frames[i]?.contentDocument;
const fwin = (i) => frames[i]?.contentWindow;
// a tap inside a phone: the pointer is drawn in the main page's coordinates
function phonePoint(i, get, dx = 0, dy = 0) {
  return () => {
    const f = frames[i], el = get();
    if (!f || !el) return { x: W / 2, y: H / 2 };
    const fr = f.getBoundingClientRect(), r = el.getBoundingClientRect();
    // screen coords → content coords at the current camera
    const sx = fr.left + r.left + r.width / 2 + dx, sy = fr.top + r.top + r.height / 2 + dy;
    return { x: (sx - W / 2) / cam.s + cam.x, y: (sy - H / 2) / cam.s + cam.y, screen: true };
  };
}

// ---------- the script ----------
const events = [];
const ev = (t, fn) => events.push({ t, fn, done: false });
let camTrack, curTrack, curVis = [], clicks = [], screenPointer = [];
const T = {};
const C = [], P = [];
const key = (t, to, ease = 'inOut', from) => C.push({ t, to, ease, from });
const pk = (t, to, ease = 'inOut', from, bow) => P.push({ t, to, ease, from, bow });
const ptOf = (get, dx = 0, dy = 0) => () => { const r = crect(get()); return { x: r.cx + dx, y: r.cy + dy }; };
const tapAt = (t, get, { dx = 0, dy = 0, lead = 0.9, after = 0.9, then = [50, 60] } = {}) => {
  pk(t - 0.05, ptOf(get, dx, dy), 'inOut', t - lead);
  pk(t + after, ptOf(get, dx + then[0], dy + then[1]), 'out', t + 0.12);
  clicks.push(t);
  ev(t, () => click(get()));
};
// type text into a box, one letter at a time, over `dur` seconds
const typeOver = (t0, dur, get, text) => {
  for (let i = 1; i <= text.length; i++) ev(t0 + (i / text.length) * dur + (i % 7 === 0 ? 0.02 : 0), () => typeInto(get(), text.slice(0, i)));
};

function buildScript() {
  // ---- 0. The opening line (the Desk waits under it) ----
  T.open = [0, 4.3];

  // ---- 1. The Desk ----
  T.desk = 3.9;
  const deskHead = $('.desk-head'), deskReturn = $('.desk-return'), deskList = $('.desk-list'), deskShelf = $('.desk-shelf');
  key(0, topOf(deskHead, 1.55, 0, 120));
  key(T.desk, topOf(deskHead, 1.55, 0, 120));
  key(T.desk + 2.2, fitAll([deskHead, deskReturn, deskList], 1500, 880, 0, -60, 1.5), 'inOut', T.desk + 0.2);
  key(T.desk + 5.6, fitAll([deskHead, deskReturn, deskList], 1500, 880, 0, -60, 1.5), 'inOutSine');
  key(T.desk + 7.6, fitAll([deskList, deskShelf], 1560, 760, 0, -110, 1.4), 'inOut', T.desk + 5.6);
  spotlight(T.desk + 2.6, T.desk + 5.6, deskReturn, { pad: 8, dim: 0.12 });
  caption(T.desk + 0.5, T.desk + 5.45, 'Mosaic keeps your questions on one desk, and nudges the ones going quiet.', 'Mosaic');
  caption(T.desk + 5.6, T.desk + 8.6, 'And a shelf of today’s pieces to read.');

  // ---- 2. A new thread ----
  T.newClick = T.desk + 9.6;
  const sideNew = $('.side-new');
  key(T.newClick - 0.2, fitAll([deskList, deskShelf], 1560, 760, 0, -110, 1.4), 'inOutSine');
  pk(0, () => ({ x: 900, y: 600 }));
  pk(T.newClick - 1.4, ptOf(deskShelf, -200, -40));
  tapAt(T.newClick, sideNew, { lead: 1.2, then: [40, 50] });
  const ntText = $('#nt-text'), ntGo = $find('.btn.primary', 'Start thread');
  T.ntIn = T.newClick + 0.25;
  key(T.ntIn + 1.0, look(ntText, 1.7, 0, -40), 'inOut', T.newClick + 0.05);
  caption(T.newClick + 0.6, T.newClick + 4.75, 'Start a thread the way you’d say it.');
  T.type = T.newClick + 1.5;
  ev(T.type - 0.15, () => click(ntText()));
  typeOver(T.type, 2.6, ntText, LIVE.question);
  T.start = T.type + 3.2;
  pk(T.type - 0.3, ptOf(ntText, 260, 30), 'inOut', T.newClick + 0.9);
  pk(T.start - 1.0, ptOf(ntText, 260, 30));
  tapAt(T.start, ntGo, { lead: 0.9 });
  key(T.start - 0.1, look(ntText, 1.6, 120, -20), 'inOutSine', T.ntIn + 1.0);

  // ---- 3. The reading ----
  const reading = $('.th-reading'), rail = $('.th-rail'), nowBox = $('.th-now'), grid = $('.th-grid');
  T.read = T.start + 0.2;          // the thread page is up
  T.readIn = T.start + 1.4;        // the reading arrives
  key(T.read + 1.3, fitAll([nowBox, rail], 1700, 760, 0, -80, 1.25), 'inOut', T.read + 0.15);
  key(T.readIn + 1.2, topOf(rail, 1.9, -40, 120), 'inOut', T.readIn + 0.05);
  key(T.readIn + 3.4, topOf(rail, 1.95, -40, 110), 'inOutSine');
  caption(T.start + 0.3, T.start + 5.25, 'Mosaic reads it back: what it takes for granted, and what it leaves out.');

  // ---- 4. Four pieces ----
  T.feed = T.start + 4.8;          // the first card lands (sharpen)
  const card = (slot) => () => document.querySelector(`.th-card.slot-${slot}:not(.th-skel)`) || document.querySelector(`.th-card.slot-${slot}`);
  const wholeGrid = fit(grid, 1720, 1000, 0, -20);
  key(T.feed - 0.2, wholeGrid, 'inOut', T.readIn + 3.5);
  caption(T.start + 5.4, T.start + 8.0, 'Then four pieces, each with a job.');
  T.jobs = T.start + 8.1;
  const SL = ['sharpen', 'complicate', 'bridge', 'ground'];
  const JOB = ['One sharpens the question,', 'one pushes back,', 'one bridges from another field,', 'and one is a real case.'];
  key(T.jobs - 0.05, wholeGrid, 'inOutSine');
  SL.forEach((s, i) => {
    const a = T.jobs + i * 1.8;
    key(a + 0.6, look(card(s), 1.85, 0, -40), 'inOut', a - 0.05);
    key(a + 1.75, look(card(s), 1.89, 0, -40), 'inOutSine');
    caption(a, a + 1.8, JOB[i]);
  });

  // ---- 5. Mark how they land ----
  T.mark = T.jobs + 7.4;
  const moved = (slot) => $find('button', 'moved me', card(slot));
  const keepBtn = (slot) => $find('button', 'Keep', card(slot));
  key(T.mark + 0.6, wholeGrid, 'inOut', T.mark - 0.2);
  caption(T.mark + 0.1, T.mark + 3.6, 'Mark how each one lands.');
  pk(T.mark, ptOf(card('complicate'), 0, 60), 'inOut', T.jobs + 6.6);
  tapAt(T.mark + 0.9, moved('complicate'), { lead: 0.8, then: [40, 40] });
  tapAt(T.mark + 2.0, moved('bridge'), { lead: 0.8, then: [40, 40] });
  tapAt(T.mark + 3.0, keepBtn('ground'), { lead: 0.75, then: [-40, 50] });

  // ---- 6. Restate ----
  T.restate = T.mark + 4.2;
  const rBox = $('.th-restate'), rText = $('#th-restate-text'), rGo = $('.th-restate-row .btn.primary');
  key(T.restate + 0.9, look(rBox, 1.55, 0, -70), 'inOut', T.restate - 0.1);
  caption(T.restate + 0.4, T.restate + 5.4, 'Then say where the question is now.');
  pk(T.restate + 0.5, ptOf(rText, 200, 10), 'inOut', T.mark + 3.9);
  clicks.push(T.restate + 0.8);
  ev(T.restate + 0.8, async () => { const el = rText(); await click(el); typeInto(el, ''); });
  typeOver(T.restate + 1.1, 2.9, rText, LIVE.restated);
  T.close = T.restate + 4.8;
  pk(T.close - 0.8, ptOf(rText, 200, 10));
  tapAt(T.close, rGo, { lead: 0.75, then: [40, 60] });

  // ---- 7. The verdict ----
  T.verdict = T.close + 1.6;       // the judgement lands
  const result = $('.th-result'), badge = $('.th-result .verdict, .th-result-head .label + *');
  key(T.close + 0.8, topOf($('.th-now'), 1.2, 0, 120), 'inOut', T.close + 0.15);
  key(T.verdict + 1.0, look(result, 1.6, 0, -40), 'inOut', T.verdict + 0.05);
  key(T.verdict + 5.0, look(result, 1.66, 0, -40), 'inOutSine');
  caption(T.verdict + 0.3, T.verdict + 5.2, 'Mosaic tells you if it really moved, or was only reworded.');
  spotlight(T.verdict + 1.4, T.verdict + 4.6, result, { pad: 8, dim: 0.14 });

  // ---- 8. A thread held over weeks ----
  T.held = T.verdict + 5.6;
  cut(T.held, () => route('#/t/tn', '.th-history .th-tl-entry'));
  const hist = $('.th-history'), entries = (i) => $('.th-history .th-tl-entry', i);
  key(T.held - 0.01, look(result, 1.66, 0, -40), 'inOutSine');
  key(T.held, topOf(hist, 1.5, 0, 70), 'linear', T.held - 0.005);
  key(T.held + 5.8, topOf(hist, 1.58, 0, 40), 'inOutSine', T.held + 0.3);
  caption(T.held + 0.5, T.held + 5.6, 'Over weeks, a thread keeps the story of how your thinking moved.');

  // ---- 9. The Library ----
  T.lib = T.held + 6.0;
  cut(T.lib, () => route('#/library', '.rm-canvas svg'));
  const libMosaic = () => fitAll([$('#lib-mosaic .section-head'), $('.rm-canvas-wrap')], 1700, 880, 0, -60, 2.2)();
  key(T.lib - 0.01, topOf(hist, 1.58, 0, 40), 'inOutSine');
  key(T.lib, libMosaic, 'linear', T.lib - 0.005);
  key(T.lib + 5.6, () => { const v = libMosaic(); return { ...v, s: v.s * 1.12 }; }, 'inOutSine', T.lib + 0.3);
  caption(T.lib + 0.5, T.lib + 5.8, 'Your Library lays out what you’ve read as a mosaic, one stone for each piece.');

  // ---- 10. The Promenade ----
  T.prom = T.lib + 6.2;
  cut(T.prom, () => route('#/promenade', '.tm-tile'));
  const tsvg = $('.tm-svg'), panel = $('.tm-panel'), stage = $('.tm-stage');
  rain(T.prom + 0.35, { dur: 2.0, fall: 0.7, armAt: T.prom + 0.05, labelsAt: 2.2 });
  key(T.prom - 0.01, () => { const v = libMosaic(); return { ...v, s: v.s * 1.12 }; }, 'inOutSine');
  key(T.prom, look(tsvg, 1.5, 0, -40), 'linear', T.prom - 0.005);
  key(T.prom + 3.6, look(tsvg, 1.42, 0, -40), 'inOutSine', T.prom + 0.3);
  caption(T.prom + 0.6, T.prom + 7.1, 'Each morning, the Promenade lays out the day’s pieces. The bigger the tile, the longer it takes.');

  // open a tile's card
  T.tile = T.prom + 5.0;
  const tile = $find('.tm-tile', '', null);
  const tileBy = (title) => () => [...document.querySelectorAll('.tm-tile')].find((e) => (e.getAttribute('aria-label') || '').includes(title));
  const aTile = tileBy('Is Life Just Different');
  key(T.tile + 0.6, fitAll([tsvg, panel], 1800, 920, 0, -50, 1.3), 'inOut', T.prom + 3.7);
  pk(T.tile - 1.0, ptOf(tsvg, 260, 200));
  tapAt(T.tile, aTile, { lead: 1.0, then: [30, 40] });
  caption(T.prom + 7.25, T.prom + 12.1, 'Open any tile, step into a field, and lean as much as you like.');
  // step into health & mind
  T.step = T.tile + 2.6;
  const rimHealth = () => document.querySelector('[aria-label^="Step into health"]');
  ev(T.step - 0.3, () => { const x = document.querySelector('.tm-pop .tm-x, .tm-x'); if (x) return click(x); });
  tapAt(T.step, () => rimHealth()?.querySelector('text') || rimHealth(), { lead: 1.1, then: [60, 40] });
  // lean: push back on me
  T.lean = T.step + 1.6;
  const pushBack = $find('.tm-chip', 'Push back on me');
  tapAt(T.lean, pushBack, { lead: 0.85, then: [40, 50] });
  key(T.lean + 0.8, fitAll([tsvg, panel], 1800, 920, 0, -50, 1.3), 'inOutSine');

  // ---- 11. Looking further ----
  T.further = T.lean + 1.6 + 1.8;  // the pause before looking, then the search
  caption(T.further - 0.35, T.further + 3.95, 'When a lean runs thin, Mosaic looks further afield for more.');
  const looking = $('.tm-looking');
  spotlight(T.lean + 1.4, T.further - 0.1, () => document.querySelector('.tm-looking') || document.querySelector('.tm-thin'), { pad: 6, dim: 0.12 });
  // the new pieces fall in when they arrive
  rain(T.further + 0.12, { dur: 0.9, fall: 0.6, seed: 21, armAt: T.further + 0.06, only: (el) => /Stop blaming|Time spent on gaming|Both Positive|under-16 social media ban|Outsource/.test(el.getAttribute('aria-label') || '') });
  key(T.further + 0.6, look(tsvg, 1.6, 0, -50), 'inOut', T.further - 0.2);
  key(T.further + 3.0, look(tsvg, 1.64, 0, -50), 'inOutSine');

  // ---- 12. On your phone ----
  T.phone = T.further + 4.0;
  effect(T.phone - 0.3, T.phone + 9, {
    apply(t) { phones.style.opacity = E.inOutSine(prog(t, T.phone - 0.3, T.phone + 0.1)).toFixed(3); phones.style.display = ''; },
  });
  ev(T.phone - 2.5, () => buildPhones());
  caption(T.phone + 0.4, T.phone + 5.6, 'And it all comes with you, on your phone.');
  // the left phone scrolls down the Desk; the right one opens a tile
  effect(T.phone + 1.2, T.phone + 5.0, {
    apply(t) { const w = fwin(0); if (w) w.scrollTo(0, 520 * E.inOutSine(prog(t, T.phone + 1.2, T.phone + 5.0))); },
  });
  T.ptap = T.phone + 2.6;
  const phoneTile = () => [...(fdoc(1)?.querySelectorAll('.tm-tile') || [])].find((e) => (e.getAttribute('aria-label') || '').includes('The violence specialists')) || fdoc(1)?.querySelectorAll('.tm-tile')[30];
  pk(T.phone + 1.2, phonePoint(1, phoneTile, 60, 120), 'inOut', T.further + 3.0);
  pk(T.ptap - 0.05, phonePoint(1, phoneTile), 'inOut', T.phone + 1.6);
  pk(T.ptap + 1.0, phonePoint(1, phoneTile, 40, 60), 'out', T.ptap + 0.12);
  clicks.push(T.ptap);
  ev(T.ptap, () => click(phoneTile()));
  effect(T.phone + 2.0, T.phone + 6.0, {
    apply(t) { phones.querySelectorAll('.dm-phone').forEach((p, i) => { p.style.transform = `translateY(${(lerp(30, 0, E.out(prog(t, T.phone - 0.3, T.phone + 1.0)))).toFixed(2)}px)`; }); },
  });

  // ---- 13. The end ----
  T.end = T.phone + 6.2;
  T.duration = T.end + 5.6;

  // ---- camera: hold during the phones ----
  key(T.phone, look(tsvg, 1.64, 0, -50));
  key(T.duration, look(tsvg, 1.64, 0, -50));
  camTrack = track(C, camMix);

  pk(T.duration, phonePoint(1, phoneTile, 40, 60));
  curTrack = track(P, ptMix);
  curVis = [[T.newClick - 1.6, T.newClick + 0.9], [T.type - 0.6, T.start + 1.0], [T.mark - 0.2, T.mark + 3.9], [T.restate + 0.2, T.close + 0.9],
    [T.tile - 1.3, T.lean + 1.2], [T.phone + 1.0, T.ptap + 1.4]];
  screenPointer = [[T.phone + 0.9, T.duration]];
}

function drawCursor(t) {
  const vis = Math.max(0, ...curVis.map(([a, b]) => windowW(t, a, b, 0.3, 0.3)));
  const raw = curTrack(t);
  const p = toScreen(raw);
  const press = Math.max(0, ...clicks.map((c) => { const q = prog(t, c - 0.12, c + 0.16); return q > 0 && q < 1 ? Math.sin(Math.PI * q) : 0; }));
  cursor.style.opacity = vis.toFixed(3);
  cursor.style.transform = `translate(${p.x.toFixed(2)}px, ${p.y.toFixed(2)}px) scale(${(1 - 0.14 * press).toFixed(3)})`;
  const c = clicks.find((c) => t >= c && t < c + 0.55);
  if (c != null && vis > 0.5) {
    const q = (t - c) / 0.55;
    ripple.style.opacity = ((1 - q) * 0.8).toFixed(3);
    ripple.style.transform = `translate(${p.x.toFixed(2)}px, ${p.y.toFixed(2)}px) scale(${(0.6 + 2.4 * E.out(q)).toFixed(3)})`;
  } else ripple.style.opacity = 0;
}

// ---------- the frame ----------
async function frame(t) {
  window.__demoT = t;
  for (const f of frames) { try { f.contentWindow.__demoT = t; } catch {} }
  for (const e of events) if (!e.done && e.t <= t) { e.done = true; await e.fn(); }
  stepAnimations(t);
  for (let i = 0; i < frames.length; i++) { const d = fdoc(i); if (d) { stepAnimations(t, d); hideZeroTotal(d); } }
  hideZeroTotal(document);
  applyCam(camTrack(t));
  runEffects(t);
  drawCaption(t);
  drawOpening(t, T.open[0], T.open[1]);
  drawEnding(t, T.end);
  drawCursor(t);
}

async function ready() {
  await document.fonts.ready;
  for (let i = 0; i < 100 && !document.querySelector('.desk-head'); i++) await settle();
  buildCards();
  buildScript();
  window.__demo.duration = T.duration;
  window.__demo.marks = { ...T };
  window.__demo.captions = captions.map(({ t0, t1, text, eye }) => ({ t0, t1, text, eye }));
  await frame(0);
  window.__demo.ready = true;
}

window.__demo = { frame, ready: false, opts: OPTS, cam: () => cam };
ready();
