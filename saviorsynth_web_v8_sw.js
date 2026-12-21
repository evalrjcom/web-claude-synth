// saviorsynth_web_v8_sw.js - service worker: precaches the app so it starts offline; network-first so updates are picked up when online.
const APP_VERSION = '1.6.1';
const CACHE = 'saviorsynth-web-v8-' + APP_VERSION;
const FILES = [
  './', './index.html', './saviorsynth_web_v8.css', './saviorsynth_web_v8_app.js', './saviorsynth_web_v8_worklet.js', './saviorsynth_web_v8_wtworker.js', './saviorsynth_web_v8_input.js',
  './saviorsynth_web_v8_params.js', './saviorsynth_web_v8_paramdata.js', './saviorsynth_web_v8_presets.js', './saviorsynth_web_v8_wavetable.js',
  './saviorsynth_web_v8_dsp.js', './saviorsynth_web_v8_fx.js', './saviorsynth_web_v8_drums.js', './saviorsynth_web_v8_drumdata.js',
  './saviorsynth_web_v8_looper.js', './saviorsynth_web_v8_perform.js', './saviorsynth_web_v8_engine.js',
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
