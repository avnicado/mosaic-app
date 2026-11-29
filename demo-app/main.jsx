// The whole-app demo video: the real app, on a sample record, with the
// server's answers stood in (mock.js), so nothing calls a model or the web.
//   ?director=0   just the app, no camera (for checking screens)
//   ?keep=1       keep the record already in this browser (the phone frames,
//                 which show the same record as the main page)
import React from 'react';
import { createRoot } from 'react-dom/client';
import { setSessionInfo } from '../src/session.js';
import { installMocks } from './mock.js';
import { seed } from './seed.js';

const q = new URLSearchParams(location.search);
if (q.get('keep') === '1') {
  localStorage.removeItem('mosaic.promenade.lean');
} else {
  localStorage.clear();
  localStorage.setItem('m2:lang', 'en');
  seed();
}
installMocks();
setSessionInfo({ authed: true, mode: 'password', store: 'kv', user: { id: 'gil', name: 'Gil', role: 'member' } });
if (q.get('route')) location.hash = q.get('route');

import('../src/ui/App.jsx').then(({ default: App }) => {
  createRoot(document.getElementById('root')).render(<App />);
  window.__appMounted = true;
  if (q.get('director') !== '0') import('./director.js');
});
