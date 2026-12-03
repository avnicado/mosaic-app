// Light or dark. The choice is 'light' (the default, Mosaic's parchment),
// 'dark', or 'system' (follow the device's own light/dark setting).
//
// It's stored under "m2:theme", so it follows the person to every device they
// sign in from (sync.js mirrors m2:* keys), and under "mosaic:theme" on this
// device, so the sign-in screens keep the last look after sign-out.
// index.html reads the same keys before the first paint, so a dark page never
// flashes parchment while the app loads.
//
// The look itself is CSS: <html data-theme="dark"> switches the tokens
// (src/ui/dark.css). Colours that are worked out in code (the Mandala's
// greyed tiles) read the resolved theme with useDark().

import { useSyncExternalStore } from 'react';

const KEY = 'm2:theme'; // synced: follows the person
const DEVICE_KEY = 'mosaic:theme'; // not synced
export const THEMES = ['light', 'dark', 'system'];
const LIGHT_BAR = '#f5f0e6', DARK_BAR = '#1b1814'; // the browser's own bar (meta theme-color)

function readStored() {
  try {
    for (const k of [KEY, DEVICE_KEY]) { const v = localStorage.getItem(k); if (THEMES.includes(v)) return v; }
  } catch {}
  return 'light';
}

const media = typeof window !== 'undefined' && window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
let choice = typeof window === 'undefined' ? 'light' : readStored();
const listeners = new Set();
const notify = () => listeners.forEach((f) => f());

const resolve = () => (choice === 'dark' || (choice === 'system' && media?.matches) ? 'dark' : 'light');

export const getThemeChoice = () => choice;
export const isDark = () => resolve() === 'dark';

/** Puts the resolved look on <html> and the browser's bar. */
export function applyTheme() {
  if (typeof document === 'undefined') return;
  const dark = isDark();
  const root = document.documentElement;
  if (dark) root.dataset.theme = 'dark'; else delete root.dataset.theme;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', dark ? DARK_BAR : LIGHT_BAR);
}

export function setTheme(v) {
  if (!THEMES.includes(v) || v === choice) return;
  choice = v;
  try { localStorage.setItem(KEY, v); localStorage.setItem(DEVICE_KEY, v); } catch {}
  applyTheme();
  notify();
}

/** Re-read the stored choice (after sync has pulled the person's record in). */
export function reloadTheme() {
  const v = readStored();
  if (v !== choice) {
    choice = v;
    try { localStorage.setItem(DEVICE_KEY, v); } catch {}
    notify();
  }
  applyTheme();
}

// "Match this device" follows the device as it changes (sunset, a quick toggle).
media?.addEventListener?.('change', () => { if (choice === 'system') { applyTheme(); notify(); } });

function subscribe(f) { listeners.add(f); return () => listeners.delete(f); }
/** The stored choice: 'light' | 'dark' | 'system'. */
export const useThemeChoice = () => useSyncExternalStore(subscribe, getThemeChoice, () => 'light');
/** True when the page is dark right now, whichever way that was chosen. */
export const useDark = () => useSyncExternalStore(subscribe, isDark, () => false);
