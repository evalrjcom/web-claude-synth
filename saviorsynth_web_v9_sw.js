// saviorsynth_web_v9_sw.js - service worker: precaches the app so it starts offline; network-first so updates are picked up when online.
const APP_VERSION = '1.7.0';
const CACHE = 'saviorsynth-web-v9-' + APP_VERSION;
const FILES = [
  './', './index.html', './saviorsynth_web_v9.css', './saviorsynth_web_v9_app.js', './saviorsynth_web_v9_worklet.js', './saviorsynth_web_v9_wtworker.js', './saviorsynth_web_v9_input.js',
  './saviorsynth_web_v9_params.js', './saviorsynth_web_v9_paramdata.js', './saviorsynth_web_v9_presets.js', './saviorsynth_web_v9_wavetable.js',
  './saviorsynth_web_v9_dsp.js', './saviorsynth_web_v9_fx.js', './saviorsynth_web_v9_drums.js', './saviorsynth_web_v9_drumdata.js',
  './saviorsynth_web_v9_looper.js', './saviorsynth_web_v9_perform.js', './saviorsynth_web_v9_engine.js', './saviorsynth_web_v9_loudness.js', './saviorsynth_web_v9_loudnessdata.js',
];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('saviorsynth-web-') && k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== self.location.origin) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(r);
      if (res.ok) { const c = await caches.open(CACHE); c.put(r, res.clone()).catch(() => {}); }
      return res;
    } catch (err) { // offline
      const hit = await caches.match(r, { ignoreSearch: true });
      if (hit) return hit;
      if (r.mode === 'navigate') { const idx = await caches.match('./index.html'); if (idx) return idx; }
      throw err;
    }
  })());
});
