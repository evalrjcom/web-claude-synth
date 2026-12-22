// saviorsynth_web_v12_app.js - UI + audio glue for saviorsynth web v12 (main thread).
import {
  PARAMS, PARAM_COUNT, P, indexOf, APP_ID, VERSION, APP_VERSION, clampParam, toNorm, fromNorm, formatParam, defaultPatch,
  isGlobal, isSound, isSession, isPerf, carriesPerf, isDiscrete,
} from './saviorsynth_web_v12_params.js';
import { PRESETS } from './saviorsynth_web_v12_presets.js';
import { WaveBank, userTableFromFrames, previewTable, N_FRAMES, TABLE_SIZE } from './saviorsynth_web_v12_wavetable.js';
import { chordName } from './saviorsynth_web_v12_perform.js';
import { PATTERNS, TRACK_NAMES, patternMasks } from './saviorsynth_web_v12_drums.js';
import { createInput } from './saviorsynth_web_v12_input.js';
import { LOUD_TARGET, LOUD_TRIM_DB } from './saviorsynth_web_v12_loudnessdata.js';
import { trimDbFor } from './saviorsynth_web_v12_loudness.js';

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v; else if (k === 'text') e.textContent = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(Infinity)) if (c != null) e.append(c);
  return e;
};
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const store = { // localStorage that never throws (private mode, blocked storage)
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); return true; } catch { return false; } },
};
const STORE = 'saviorsynth_web'; // stable key prefix: presets/mappings must survive version bumps (legacy versioned keys are still read)
const LEGACY = [1, 2].map((n) => `${STORE}_v${n}`); // v1/v2 keys carried the version; built this way so tools/bump_version.sh cannot rewrite them
const getCompat = (name) => { let v = store.get(`${STORE}_${name}`); for (let i = 0; v === null && i < LEGACY.length; i++) v = store.get(`${LEGACY[i]}_${name}`); return v; };
// IndexedDB for imported wavetables (2.6 MB each); every call degrades to a no-op when storage is unavailable
const idb = {
  open() { return new Promise((res, rej) => { if (!window.indexedDB) return rej(new Error('no indexedDB')); const r = indexedDB.open(STORE + '_userdata', 1); r.onupgradeneeded = () => r.result.createObjectStore('tables'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); },
  async run(mode, fn) { const db = await this.open(); try { return await new Promise((res, rej) => { const tx = db.transaction('tables', mode), st = tx.objectStore('tables'); let out; const rq = fn(st); if (rq) rq.onsuccess = () => { out = rq.result; }; tx.oncomplete = () => res(out); tx.onerror = tx.onabort = () => rej(tx.error); }); } finally { db.close(); } },
  put(slot, data) { return this.run('readwrite', (s) => s.put(data, slot)).catch(() => {}); },
  async all() { // slot -> Float32Array
    try {
      const db = await this.open();
      try { return await new Promise((res, rej) => { const st = db.transaction('tables', 'readonly').objectStore('tables'), k = st.getAllKeys(), v = st.getAll(); v.onsuccess = () => res(Object.fromEntries(k.result.map((key, i) => [key, v.result[i]]))); v.onerror = () => rej(v.error); }); } finally { db.close(); }
    } catch { return {}; }
  },
  clear() { return this.run('readwrite', (s) => s.clear()).catch(() => {}); },
};
let toastTimer = 0;
function toast(msg, err = false) {
  const t = $('#toast'); t.textContent = msg; t.className = 'show' + (err ? ' err' : '');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.className = ''; }, err ? 5000 : 2200);
}

// ------------------------------------------------------------------ state
const vals = defaultPatch();               // current parameter values (UI source of truth)
const widgets = new Array(PARAM_COUNT).fill(null).map(() => []); // per-param refresh callbacks
let ctx = null, node = null, ready = false;
const hist = { stack: [], idx: -1, timer: 0, applying: false };
const morph = { a: null, b: null, t: 0 };
let curPreset = -1, userPresets = [];
let status = { peakL: 0, peakR: 0, voices: 0, chordRoot: -1, chordMask: 0, loopState: 0, loopPos: 0, drumStep: -1, bpmLock: false, scope: null };
const userTables = new Array(16).fill(null);
// split-zone routing (web addition; remembered in this browser): 0 = follow the crossfade, 1 = layer A only, 2 = layer B only
const route = { low: 0, lead: 0 };
try { const r = JSON.parse(getCompat('route') || '{}'); for (const k of ['low', 'lead']) if ([0, 1, 2].includes(r[k])) route[k] = r[k]; } catch { /* ignore a corrupt value */ }
// "equal partners" (web addition, default on): layer B has its own effects chain and may outlive A, so swapping A and B sounds the same
const layerFx = { on: getCompat('layerfx') !== '0' };
const sendLayerFx = () => post({ type: 'layerfx', on: layerFx.on });
const sendRoute = () => post({ type: 'route', low: route.low, lead: route.lead });
// randomize settings (remembered): which layer(s) Random / Mutate act on, and how far Mutate wanders
const rnd = { target: 'ab', amount: 0.35 };
try { const r = JSON.parse(getCompat('rand') || '{}'); if (['a', 'b', 'ab'].includes(r.target)) rnd.target = r.target; if (Number.isFinite(r.amount)) rnd.amount = Math.min(1, Math.max(0.05, r.amount)); } catch { /* ignore a corrupt value */ }
const saveRnd = () => store.set(`${STORE}_rand`, JSON.stringify(rnd));
let customName = 'Custom'; // LCD name while the sound is not a stored preset (Random / Mutate)
// loudness matching (web addition): every preset is trimmed to the same perceived level (see saviorsynth_web_v12_loudness.js)
const level = { on: getCompat('autolevel') !== '0', db: 0, id: 0, timer: 0, measured: 0 }; // measured counts finished live measurements (tests)
let layerVals = defaultPatch(), layerName = 'Init (default)', layerLbl = null; // layer B's patch (only its sound parameters are used)
let previewBank = null;
let input = null; // MIDI + computer-keyboard input (saviorsynth_web_v12_input.js), created before boot

function post(msg, transfer) { if (node) node.port.postMessage(msg, transfer || []); }

function set(i, v, opt = {}) {
  v = clampParam(i, v);
  if (vals[i] === v) return;
  vals[i] = v;
  post({ type: 'p', i, v });
  refresh(i);
  if (!opt.noHist) pushHistory();
  if (opt.vizOnly !== true) drawVisualsSoon();
  // a layer switched on/off (or re-balanced while on) changes the overall loudness: re-match (debounced while a slider is dragged)
  if (i === P.LAYER_ON) { if (vals[P.LAYER_ON] >= 0.5) duck(4); levelMatch(200); } else if ((i === P.LAYER_MIX || i === P.LAYER_VEL) && vals[P.LAYER_ON] >= 0.5) levelMatch(700);
}
function refresh(i) { for (const f of widgets[i]) f(); }
function refreshAll() { for (let i = 0; i < PARAM_COUNT; i++) refresh(i); drawVisualsSoon(); }
/** Layer B patch: loads `arr` (clamped, NaN-safe) or resets to Init when null. */
function setLayer(arr, name) {
  layerVals = arr ? Float32Array.from({ length: PARAM_COUNT }, (_, i) => { const x = +arr[i]; return clampParam(i, Number.isFinite(x) ? x : PARAMS[i].def); }) : defaultPatch();
  layerName = name || 'Init (default)';
  post({ type: 'layer', v: arr ? Array.from(layerVals) : null });
  if (layerLbl) layerLbl.textContent = `Layer B patch: ${layerName}`;
  if (vals[P.LAYER_ON] >= 0.5) levelMatch(300);
}
function loadVals(arr, { sound = false, snap = false } = {}) {
  for (let i = 0; i < PARAM_COUNT; i++) vals[i] = clampParam(i, arr[i]);
  post({ type: 'patch', v: Array.from(vals), snap });
  if (sound) post({ type: 'sound' });
  refreshAll();
}

// ------------------------------------------------------------------ undo / redo (200 steps, 350 ms rest)
function pushHistory() {
  if (hist.applying) return;
  clearTimeout(hist.timer);
  hist.timer = setTimeout(commitHistory, 350);
}
function commitHistory() {
  const snap = Float32Array.from(vals), last = hist.stack[hist.idx];
  if (last && last.every((x, i) => x === snap[i])) return;
  hist.stack.length = hist.idx + 1; hist.stack.push(snap);
  if (hist.stack.length > 200) hist.stack.shift();
  hist.idx = hist.stack.length - 1;
}
function stepHistory(dir) {
  clearTimeout(hist.timer); commitHistory();
  const n = hist.idx + dir;
  if (n < 0 || n >= hist.stack.length) return;
  hist.idx = n; hist.applying = true; loadVals(hist.stack[n]); hist.applying = false;
}

// ------------------------------------------------------------------ widgets
const polar = (cx, cy, r, deg) => { const a = (deg - 90) * Math.PI / 180; return [cx + r * Math.cos(a), cy + r * Math.sin(a)]; };
function arcPath(r, a0, a1) {
  const [x0, y0] = polar(22, 22, r, a0), [x1, y1] = polar(22, 22, r, a1);
  return `M${x0.toFixed(2)} ${y0.toFixed(2)}A${r} ${r} 0 ${Math.abs(a1 - a0) > 180 ? 1 : 0} ${a1 > a0 ? 1 : 0} ${x1.toFixed(2)} ${y1.toFixed(2)}`;
}
const NS = 'http://www.w3.org/2000/svg';
const svgEl = (t, a) => { const e = document.createElementNS(NS, t); for (const k in a) e.setAttribute(k, a[k]); return e; };

function knob(key, label) {
  const i = indexOf(key), p = PARAMS[i];
  const bipolar = p.min < 0 && p.max > 0;
  const zero = bipolar ? toNorm(i, 0) : 0;
  const svg = svgEl('svg', { viewBox: '0 0 44 44' });
  const trk = svgEl('path', { class: 'trk', d: arcPath(17, 225, 495), fill: 'none', 'stroke-width': 4, 'stroke-linecap': 'round' });
  const arc = svgEl('path', { class: 'arc', fill: 'none', 'stroke-width': 4, 'stroke-linecap': 'round' });
  const ptr = svgEl('line', { class: 'ptr', 'stroke-width': 2, 'stroke-linecap': 'round' });
  const cap = svgEl('circle', { class: 'cap', cx: 22, cy: 22, r: 12.5 });
  svg.append(trk, arc, cap, ptr);
  const val = el('div', { class: 'val' });
  const root = el('div', { class: 'knob', tabindex: 0, role: 'slider', 'aria-label': p.n, 'data-key': key }, svg, el('div', { class: 'lbl', text: label || p.n, title: p.n }), val);
  const upd = () => {
    const n = toNorm(i, vals[i]), a = 225 + n * 270;
    const a0 = bipolar ? 225 + zero * 270 : 225;
    if (Math.abs(a - a0) < 0.5) arc.setAttribute('d', ''); else arc.setAttribute('d', a >= a0 ? arcPath(17, a0, a) : arcPath(17, a, a0));
    const [x0, y0] = polar(22, 22, 4.5, a), [x1, y1] = polar(22, 22, 10.5, a);
    ptr.setAttribute('x1', x0); ptr.setAttribute('y1', y0); ptr.setAttribute('x2', x1); ptr.setAttribute('y2', y1);
    const txt = formatParam(i, vals[i]);
    val.textContent = txt; root.setAttribute('aria-valuetext', txt); root.setAttribute('aria-valuenow', n.toFixed(3));
    root.setAttribute('aria-valuemin', 0); root.setAttribute('aria-valuemax', 1);
  };
  const stepN = isDiscrete(i) ? 1 / Math.max(1, p.max - p.min) : 0.01;
  let drag = null;
  root.addEventListener('pointerdown', (e) => {
    root.setPointerCapture(e.pointerId); root.focus({ preventScroll: true });
    drag = { y: e.clientY, n: toNorm(i, vals[i]) }; e.preventDefault();
  });
  root.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const k = e.shiftKey ? 800 : 180;
    set(i, fromNorm(i, drag.n + (drag.y - e.clientY) / k));
  });
  const end = (e) => { if (drag) { drag = null; try { root.releasePointerCapture(e.pointerId); } catch { /* already released */ } } };
  root.addEventListener('pointerup', end); root.addEventListener('pointercancel', end);
  root.addEventListener('dblclick', () => set(i, p.def));
  root.addEventListener('wheel', (e) => { e.preventDefault(); set(i, fromNorm(i, toNorm(i, vals[i]) + (e.deltaY < 0 ? 1 : -1) * Math.max(stepN, e.shiftKey ? 0.002 : 0.02))); }, { passive: false });
  root.addEventListener('keydown', (e) => {
    const d = { ArrowUp: 1, ArrowRight: 1, ArrowDown: -1, ArrowLeft: -1, PageUp: 5, PageDown: -5 }[e.key];
    if (d) { e.preventDefault(); set(i, fromNorm(i, toNorm(i, vals[i]) + d * stepN)); }
    else if (e.key === 'Home') set(i, p.min); else if (e.key === 'End') set(i, p.max); else if (e.key === 'Delete') set(i, p.def);
  });
  widgets[i].push(upd); upd();
  return root;
}
/** Swaps the two instruments: layer B's sound becomes the main patch and the main patch's sound becomes layer B (play settings such as chords / arp, tempo and the split stay). */
function swapAB() {
  const nameA = $('#pname').textContent.replace(/( ~)+$/, ''), nameB = layerName.replace(/ \(from preset\)$/, '');
  const nv = Float32Array.from(vals), nb = Float32Array.from(layerVals);
  for (let i = 0; i < PARAM_COUNT; i++) if (isSound(i)) { nv[i] = layerVals[i]; nb[i] = vals[i]; }
  loadVals(nv, { sound: true }); customName = nameB; curPreset = -1;
  setLayer(nb, nameA);
  markPreset(); commitHistory(); levelMatch(0);
  toast('Swapped layers A and B');
}
/** Split-zone instrument chooser: Crossfade (follow the Layer tab) / Layer A only / Layer B only. Needs Layer B on. */
function routeSelect(zone, label) {
  const sel = el('select', { 'aria-label': label, title: 'Which instrument this keyboard zone plays. Needs Layer B switched on (Layer tab) and the split on.' },
    ['Both (crossfade)', 'A only', 'B only'].map((t, i) => el('option', { value: String(i), text: t })));
  sel.value = String(route[zone]);
  sel.addEventListener('change', () => { route[zone] = +sel.value; store.set(`${STORE}_route`, JSON.stringify(route)); sendRoute(); });
  return el('label', { class: 'fld' }, label, sel);
}
function select(key, label) {
  const i = indexOf(key), p = PARAMS[i];
  const s = el('select', { 'aria-label': p.n, 'data-key': key }, p.names.map((n, k) => el('option', { value: k, text: n })));
  s.addEventListener('change', () => set(i, +s.value));
  const upd = () => { s.value = String(vals[i]); };
  widgets[i].push(upd); upd();
  return el('label', { class: 'fld' }, label ?? p.n, s);
}
function toggle(key, label) {
  const i = indexOf(key), p = PARAMS[i];
  const b = el('button', { type: 'button', 'aria-pressed': 'false', 'data-key': key, text: label ?? p.n });
  b.addEventListener('click', () => set(i, vals[i] >= 0.5 ? 0 : 1));
  const upd = () => b.setAttribute('aria-pressed', vals[i] >= 0.5 ? 'true' : 'false');
  widgets[i].push(upd); upd();
  return b;
}
function hslider(key) {
  const i = indexOf(key), p = PARAMS[i];
  const r = el('input', { type: 'range', min: 0, max: 1000, step: 1, 'aria-label': p.n, 'data-key': key });
  r.addEventListener('input', () => set(i, fromNorm(i, r.value / 1000)));
  r.addEventListener('dblclick', () => set(i, p.def));
  const out = el('span', { class: 'val' });
  const upd = () => { r.value = Math.round(toNorm(i, vals[i]) * 1000); out.textContent = formatParam(i, vals[i]); };
  widgets[i].push(upd); upd();
  return [r, out];
}
const panel = (title, ...kids) => el('div', { class: 'panel' + (/Oscillator B|Layer B/.test(title) ? ' sideb' : '') }, el('h3', { text: title }), kids); // sideb = layer-B colour coding
const row = (...k) => el('div', { class: 'row' }, k);
const knobs = (keys) => keys.map((k) => knob(k));

// ------------------------------------------------------------------ canvases
const vizList = [];
function canvas(h = 70) {
  const c = el('canvas', { class: 'viz' }); c.style.height = h + 'px';
  return c;
}
function fit(c) {
  const dpr = Math.min(2, window.devicePixelRatio || 1), w = Math.max(10, Math.round(c.clientWidth * dpr)), h = Math.max(10, Math.round(c.clientHeight * dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
  const g = c.getContext('2d'); g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, w, h);
  return [g, w, h];
}
function tableData(wt) {
  if (wt < 16) return previewBank ? [previewBank.tables[wt], 1] : null;
  return userTables[wt - 16] ? [userTables[wt - 16], 10] : (previewBank ? [previewBank.tables[0], 1] : null);
}
const wbuf = new Float32Array(160);
function drawWave(c, pre) {
  const [g, w, h] = fit(c), td = tableData(vals[P[pre + '_WT']] | 0); if (!td) return;
  const pos = vals[P[pre + '_POS']], css = getComputedStyle(document.documentElement);
  g.lineWidth = 1;
  for (let f = 0; f < 8; f++) {
    const fp = f / 7; previewTable(td[0], td[1], fp, wbuf);
    g.strokeStyle = 'rgba(139,147,167,.28)'; g.beginPath();
    for (let x = 0; x < wbuf.length; x++) { const X = x / (wbuf.length - 1) * w, Y = h * (0.5 - wbuf[x] * 0.4); x ? g.lineTo(X, Y) : g.moveTo(X, Y); }
    if (f === 0) g.stroke(); // one ghost is enough; the live frame carries the information
  }
  previewTable(td[0], td[1], pos, wbuf);
  g.strokeStyle = (pre === 'B' ? css.getPropertyValue('--acc2') : css.getPropertyValue('--acc')).trim() || '#ffb347'; g.shadowColor = g.strokeStyle; g.shadowBlur = 8; g.lineWidth = 2 * (w / c.clientWidth); g.beginPath();
  for (let x = 0; x < wbuf.length; x++) { const X = x / (wbuf.length - 1) * w, Y = h * (0.5 - wbuf[x] * 0.42); x ? g.lineTo(X, Y) : g.moveTo(X, Y); }
  g.stroke();
}
function drawEnv(c, n) {
  const [g, w, h] = fit(c), v = (s) => vals[P[`E${n}_${s}`]];
  const A = v('A'), H = v('H'), D = v('D'), S = v('S'), R = v('R'), sq = Math.sqrt;
  const wa = sq(A), wh = sq(H), wd = sq(D), wr = sq(R), sus = 0.5 * (wa + wh + wd + wr) / 2 + 0.2, tot = wa + wh + wd + sus + wr || 1, X = (u) => u / tot * w;
  const y = (l) => h - 4 - l * (h - 10);
  let x = 0; g.strokeStyle = '#ffb454'; g.lineWidth = 2; g.beginPath(); g.moveTo(0, y(0));
  g.lineTo(x += X(wa), y(1)); g.lineTo(x += X(wh), y(1)); g.lineTo(x += X(wd), y(S)); g.lineTo(x += X(sus), y(S)); g.lineTo(x += X(wr), y(0)); g.stroke();
}
let rndTab = null;
function drawLfo(c, n) {
  const [g, w, h] = fit(c), shape = vals[P[`L${n}_SHAPE`]] | 0;
  if (!rndTab) { rndTab = []; let s = 12345; for (let k = 0; k < 16; k++) { s = (s * 1103515245 + 12345) >>> 0; rndTab.push((s / 4294967296) * 2 - 1); } }
  g.strokeStyle = '#ffb347'; g.lineWidth = 2; g.beginPath();
  for (let x = 0; x <= w; x++) {
    const ph = (x / w * 2) % 1, t = x / w * 2; let y;
    switch (shape) {
      case 0: y = Math.sin(ph * 2 * Math.PI); break;
      case 1: y = 1 - 4 * Math.abs(ph - 0.5); break;
      case 2: y = ph * 2 - 1; break;
      case 3: y = 1 - ph * 2; break;
      case 4: y = ph < 0.5 ? 1 : -1; break;
      case 5: { const k = Math.floor(t * 4), f = t * 4 - k, a = rndTab[k % 16], b = rndTab[(k + 1) % 16], s = f * f * (3 - 2 * f); y = a + (b - a) * s; break; }
      default: y = rndTab[Math.floor(t * 4) % 16];
    }
    const Y = h * (0.5 - y * 0.4); x ? g.lineTo(x, Y) : g.moveTo(x, Y);
  }
  g.stroke();
}
let vizQueued = false;
function drawVisualsSoon() { if (vizQueued) return; vizQueued = true; requestAnimationFrame(() => { vizQueued = false; for (const f of vizList) f(); }); }

// ------------------------------------------------------------------ panels
function oscPanel(pre) {
  const c = canvas(64); vizList.push(() => drawWave(c, pre));
  const keys = ['POS', 'WARP', 'OCT', 'SEMI', 'FINE', 'UNI', 'DET', 'BLEND', 'PHASE', 'RAND', 'LEVEL', 'PAN', 'SPREAD', 'FMIN', 'FB'].map((k) => `${pre}_${k}`);
  return panel(`Oscillator ${pre}`, row(toggle(`${pre}_ON`, 'On'), select(`${pre}_WT`, 'Wavetable'), select(`${pre}_WMODE`, 'Warp mode'), select(`${pre}_MORPH`, 'Morph')), c, row(knobs(keys)));
}
function envPanel(n) { const c = canvas(56); vizList.push(() => drawEnv(c, n)); return panel(`Envelope ${n}${n === 1 ? ' (amp)' : n === 2 ? ' (filter)' : ''}`, c, row(knobs(['A', 'H', 'D', 'S', 'R'].map((k) => `E${n}_${k}`)))); }
function lfoPanel(n) { const c = canvas(46); vizList.push(() => drawLfo(c, n)); return panel(`LFO ${n}`, c, row(select(`L${n}_SHAPE`, 'Shape'), select(`L${n}_SYNC`, 'Sync'), toggle(`L${n}_TRIG`, 'Retrig')), row(knobs([`L${n}_RATE`, `L${n}_FADE`]))); }

function buildTabs() {
  const tabs = {};
  tabs.Sound = [
    oscPanel('A'), oscPanel('B'),
    panel('Sub / Noise / Texture', row(toggle('SUB_ON', 'Sub'), select('SUB_SHAPE', 'Shape'), knob('SUB_OCT'), knob('SUB_LEVEL')),
      row(toggle('NOISE_ON', 'Noise'), select('NOISE_TYPE', 'Type'), knob('NOISE_LEVEL')),
      row(toggle('TEX_ON', 'Texture'), select('TEX_TYPE', 'Type'), knob('TEX_LEVEL'), knob('TEX_COLOR'), knob('TEX_DENS'))),
    panel('Filter', row(toggle('F_ON', 'On'), select('F_TYPE', 'Type'), toggle('F_RA', 'A'), toggle('F_RB', 'B'), toggle('F_RS', 'Sub'), toggle('F_RN', 'Noise')), row(knobs(['F_CUT', 'F_RES', 'F_DRIVE', 'F_KEY', 'F_ENV', 'F_MIX']))),
    panel('Voice', row(select('MODE'), knob('VOICES'), knob('GLIDE'), knob('BEND'))),
  ];
  tabs.Mod = [envPanel(1), envPanel(2), envPanel(3), lfoPanel(1), lfoPanel(2), lfoPanel(3), lfoPanel(4),
    panel('Mod matrix', ...[1, 2, 3, 4, 5, 6, 7, 8].map((n) => el('div', { class: 'mm' }, el('b', { text: n }), select(`M${n}_SRC`, null), select(`M${n}_DST`, null), ...hslider(`M${n}_AMT`))))];
  tabs.FX = [
    panel('Distortion', row(toggle('D_ON', 'On'), select('D_TYPE', 'Type'), knobs(['D_DRIVE', 'D_MIX']))),
    panel('Chorus', row(toggle('C_ON', 'On'), knobs(['C_RATE', 'C_DEPTH', 'C_DELAY', 'C_MIX']))),
    panel('Delay', row(toggle('DL_ON', 'On'), toggle('DL_PP', 'Ping-pong'), select('DL_SYNC', 'Sync'), knobs(['DL_TIME', 'DL_FB', 'DL_TONE', 'DL_MIX']))),
    panel('Reverb', row(toggle('R_ON', 'On'), knobs(['R_SIZE', 'R_DAMP', 'R_MIX']))),
  ];
  const chordLbl = el('div', { class: 'val', style: 'font-size:16px;color:var(--acc2);min-height:20px', 'aria-live': 'off' });
  chordInfo = chordLbl;
  tabs.Play = [
    panel('Chords', row(select('CH_MODE'), select('CH_SCALE'), select('CH_DEG'), select('CH_QUAL'), select('CH_EXT'), select('CH_INV')), row(toggle('CH_OPEN', 'Open voicing'), toggle('CH_BASS', 'Bass'), toggle('CH_LATCH', 'Latch')), chordLbl),
    panel('Progression', row(select('PR_PAT'), select('PR_LEN'), select('PR_S1'), select('PR_S2'), select('PR_S3'), select('PR_S4'))),
    panel('Arpeggiator', row(toggle('AR_ON', 'On'), toggle('AR_LATCH', 'Latch'), select('AR_PAT'), select('AR_RATE'), select('AR_OCT'), select('AR_INVM')), row(knobs(['AR_GATE', 'AR_SWING', 'AR_ACC']))),
    panel('Humanize', row(knobs(['HUM_TIME', 'HUM_VEL', 'HUM_GATE']))),
    panel('Split / key', row(toggle('SPLIT_ON', 'Lead split'), knobs(['SPLIT_KEY', 'SPLIT_OCT']), routeSelect('low', 'Lower zone plays'), routeSelect('lead', 'Lead zone plays'), select('KEY_ROOT', 'Key'), select('KEY_SCALE', 'Scale'), knob('TRANSPOSE'))),
  ];
  tabs.Layer = layerPanels();
  tabs.Drums = [drumPanel(), looperPanel()];
  tabs.Tools = [toolsPanel()];
  tabs.Input = [input.panel()];
  return tabs;
}
function layerPanels() {
  const lbl = (t, dim = false) => el('div', { class: 'val', style: `color:var(${dim ? '--dim' : '--txt'});font-size:11px`, text: t });
  const [mixR, mixOut] = hslider('LAYER_MIX');
  const top = panel('Layer - two synths on one keyboard',
    row(toggle('LAYER_ON', 'Layer B'), el('button', { type: 'button', text: 'Swap A <-> B', title: 'Exchange the two instruments', onclick: swapAB }),
      el('button', { type: 'button', 'aria-pressed': String(layerFx.on), text: 'Own effects per layer', title: 'On: each layer uses its own reverb / delay / chorus / drive, and a layer keeps sounding after the other one ends, so A and B are interchangeable. Off: the desktop behaviour (effects of layer A for both).', onclick: (e) => { layerFx.on = !layerFx.on; e.currentTarget.setAttribute('aria-pressed', String(layerFx.on)); store.set(`${STORE}_layerfx`, layerFx.on ? '1' : '0'); sendLayerFx(); levelMatch(300); } }), el('div', { class: 'fld', style: 'flex:1;min-width:260px' }, 'A  <--  crossfade (equal power)  -->  B', el('div', { class: 'row', style: 'flex-wrap:nowrap;align-items:center' }, mixR, mixOut)), toggle('LAYER_VEL', 'Velocity crossfade')),
    lbl('Layer A is the main patch (edit it on the Sound / Mod tabs). Layer B has its own oscillators, filter, envelopes, LFOs and mod matrix.'),
    lbl('Each layer has its own sound AND its own effects (reverb, delay, chorus, drive), and keeps sounding after the other one ends - so lead in A + stab in B sounds the same as stab in A + lead in B. Voices / mode, chords, arpeggiator, drums, looper, tempo and master come from layer A. Layer B plays the same notes as A, at roughly twice the CPU per note.', true),
    lbl('Velocity crossfade: soft playing = layer A, hard playing = layer B; the slider becomes the crossover velocity. Tip: use MIDI learn on the crossfade slider to morph between the two sounds live.', true));
  const cats = ['All', ...new Set(PRESETS.map((p) => p.c))];
  const catSel = el('select', { 'aria-label': 'Layer B category' }, cats.map((c) => el('option', { value: c, text: c })));
  const preSel = el('select', { 'aria-label': 'Layer B preset', style: 'min-width:240px' });
  let filt = [];
  const fill = () => {
    const c = catSel.value; filt = []; preSel.textContent = '';
    preSel.append(el('option', { value: '-1', text: 'Choose a preset...' }));
    allPresets().forEach((p, idx) => { if (c === 'All' || p.c === c) { filt.push(idx); preSel.append(el('option', { value: String(idx), text: p.n })); } });
    preSel.value = '-1';
  };
  catSel.addEventListener('change', fill); fill(); layerFill = fill; // refreshed when presets are added
  preSel.addEventListener('change', () => { const idx = +preSel.value, p = allPresets()[idx]; if (p) setLayer(p.v, p.n); });
  layerLbl = el('div', { class: 'val', style: 'color:var(--acc2);font-size:12px', text: `Layer B patch: ${layerName}` });
  const copy = el('button', { type: 'button', text: 'Copy main -> B', title: 'Load the current main patch into layer B (then change layer A on the Sound page to build a stack)', onclick: () => setLayer(vals, 'copy of the main patch') });
  const init = el('button', { type: 'button', text: 'Init B', onclick: () => setLayer(null) });
  const patch = panel('Layer B - patch', row(el('label', { class: 'fld' }, 'Category', catSel), el('label', { class: 'fld' }, 'Preset', preSel), copy, init), layerLbl,
    lbl('Save (with Layer B on) stores layer B inside the preset, so the whole stack recalls from Load or the preset browser.', true));
  return [top, patch];
}
let layerTab = null; // the Layer tab button (lights up while Layer B is on)
let layerFill = null; // re-populates layer B's preset menu
let chordInfo = null, stepBtns = [], loopBtns = {}, loopBar = null, loopLbl = null;

function drumPanel() {
  const grid = el('div', { class: 'dr' });
  stepBtns = [];
  for (let k = 0; k < 8; k++) {
    const T = indexOf(`DR_T${k + 1}`);
    grid.append(el('span', { class: 'nm', text: TRACK_NAMES[k] }), toggle(`DR_M${k + 1}`, 'M'));
    const btns = [];
    for (let s = 0; s < 16; s++) {
      const b = el('button', { type: 'button', class: 'step' + (s % 4 === 0 ? ' beat' : ''), 'aria-label': `${TRACK_NAMES[k]} step ${s + 1}`, 'aria-pressed': 'false' });
      b.addEventListener('click', () => set(T, (vals[T] | 0) ^ (1 << s)));
      btns.push(b); grid.append(b);
    }
    stepBtns.push(btns);
    widgets[T].push(() => { const m = vals[T] | 0; btns.forEach((b, s) => b.setAttribute('aria-pressed', m & (1 << s) ? 'true' : 'false')); btns.forEach((b, s) => b.classList.toggle('on', !!(m & (1 << s)))); });
    refresh(T);
    grid.append(knob(`DR_V${k + 1}`, 'Vol'), knob(`DR_TUNE${k + 1}`, 'Tune'), knob(`DR_DEC${k + 1}`, 'Decay'));
  }
  const pat = el('select', { 'aria-label': 'Drum pattern' }, el('option', { value: -1, text: 'Pattern...' }), PATTERNS.map((p, k) => el('option', { value: k, text: p.name })));
  pat.addEventListener('change', () => { const k = +pat.value; if (k < 0) return; patternMasks(k).forEach((m, t) => set(indexOf(`DR_T${t + 1}`), m, { noHist: t > 0 })); pat.value = -1; });
  const clear = el('button', { type: 'button', text: 'Clear', onclick: () => { for (let t = 0; t < 8; t++) set(indexOf(`DR_T${t + 1}`), 0, { noHist: t > 0 }); } });
  const hit = el('div', { class: 'row' }, ...TRACK_NAMES.map((n, t) => el('button', { type: 'button', text: n, onpointerdown: (e) => { e.preventDefault(); post({ type: 'drum', t, v: 110 }); } })));
  return panel('Drum machine', row(toggle('DR_RUN', 'Run'), toggle('DR_SYNC', 'Sync to arp'), select('DR_KIT', 'Kit'), pat, clear, knobs(['DR_VOL', 'DR_SWING', 'DR_ROOM'])), grid, hit);
}
function looperPanel() {
  const mk = (txt, c) => el('button', { type: 'button', text: txt, onclick: () => post({ type: 'loop', c }) });
  loopBar = el('b'); loopLbl = el('span', { class: 'val', text: 'Empty' });
  return panel('Looper', row(select('LP_BARS', 'Length'), knob('LP_VOL'), mk('Rec / Dub', 0), mk('Play / Stop', 1), mk('Undo', 2), mk('Clear', 3)), row(el('div', { class: 'bar8' }, loopBar), loopLbl));
}
const LOOP_NAMES = ['Empty', 'Recording', 'Playing', 'Overdub', 'Stopped', 'Armed'];

function toolsPanel() {
  const fileP = el('input', { type: 'file', accept: '.scpreset,.txt,text/plain', hidden: true });
  fileP.addEventListener('change', async () => { const f = fileP.files[0]; fileP.value = ''; if (f) importPresetFile(f); });
  const fileW = el('input', { type: 'file', accept: 'audio/*', hidden: true });
  const slot = el('select', { 'aria-label': 'User wavetable slot' }, Array.from({ length: 16 }, (_, k) => el('option', { value: k, text: `User ${k + 1}` })));
  fileW.addEventListener('change', async () => { const f = fileW.files[0]; fileW.value = ''; if (f) importWavetable(f, +slot.value); });
  const recBtn = el('button', { type: 'button', class: 'rec', 'aria-pressed': 'false', text: 'Record WAV', onclick: toggleRec });
  recBtn.id = 'recBtn';
  const forget = el('button', { type: 'button', text: 'Forget imported wavetables', onclick: async () => { await idb.clear(); userTables.fill(null); for (let k = 0; k < 16; k++) post({ type: 'usertable', slot: k, data: null }); drawVisualsSoon(); toast('Imported wavetables removed'); } });
  const amt = el('select', { 'aria-label': 'Mutate amount' }, [['Subtle', 0.15], ['Medium', 0.35], ['Wild', 0.7]].map(([t, v]) => el('option', { value: v, text: t })));
  amt.value = String([0.15, 0.35, 0.7].reduce((b, x) => Math.abs(x - rnd.amount) < Math.abs(b - rnd.amount) ? x : b)); amt.addEventListener('change', () => { rnd.amount = +amt.value; saveRnd(); });
  const auto = el('button', { type: 'button', 'aria-pressed': String(level.on), text: 'Auto-level presets', title: 'Match every preset, random and layered sound to the same perceived loudness', onclick: () => { level.on = !level.on; auto.setAttribute('aria-pressed', String(level.on)); store.set(`${STORE}_autolevel`, level.on ? '1' : '0'); levelMatch(0); } });
  return panel('Tools',
    row(auto, el('span', { id: 'levelInfo', class: 'val', style: 'color:var(--dim)' }), el('label', { class: 'fld' }, 'Mutate amount', amt)),
    row(recBtn),
    row(el('button', { type: 'button', text: 'Load preset file...', onclick: () => fileP.click() }), el('button', { type: 'button', text: 'Save preset file', onclick: savePresetFile }), el('button', { type: 'button', text: 'Save to browser', onclick: saveUserPreset }), fileP),
    row(el('label', { class: 'fld' }, 'Import wavetable into', slot), el('button', { type: 'button', text: 'Choose audio file...', onclick: () => fileW.click() }), forget, fileW),
    el('div', { class: 'val', style: 'color:var(--dim)', text: 'Wavetable import: a long sample is sliced into up to 32 frames of 2048 samples; a short one becomes a single cycle. Imported tables are kept in this browser (IndexedDB) until you remove them.' }));
}

// ------------------------------------------------------------------ presets
let shown = [];
function allPresets() { return PRESETS.concat(userPresets); }
const FAV = '*fav';
const favs = new Set();
try { for (const k of JSON.parse(getCompat('favs') || '[]')) if (typeof k === 'string') favs.add(k); } catch { /* ignore a corrupt value */ }
const favKey = (p) => `${p.c}/${p.n}`; // by name, not index: factory lists may grow
function buildPresetBrowser() {
  const root = $('#presets');
  const cats = ['All', ...new Set(allPresets().map((p) => p.c))];
  const catSel = el('select', { 'aria-label': 'Category' }, el('option', { value: FAV, text: '\u2605 Favorites' }), cats.map((c) => el('option', { value: c, text: c })));
  catSel.value = 'All';
  const search = el('input', { type: 'search', id: 'psearch', placeholder: 'Search presets  (Ctrl+K)', 'aria-label': 'Search presets' });
  const list = el('ul', { id: 'plist', role: 'listbox', tabindex: 0, 'aria-label': 'Presets. Up and down arrows choose, Shift+Enter marks a favorite.' });
  const count = el('div', { class: 'count', 'aria-live': 'polite' });
  root.append(el('div', { class: 'bar' }, catSel), el('div', { class: 'bar' }, search), list, count);
  const render = () => {
    const q = search.value.trim().toLowerCase(), c = catSel.value, all = allPresets();
    shown = []; list.textContent = '';
    const frag = document.createDocumentFragment();
    let lastCat = null;
    all.forEach((p, idx) => {
      if (c === FAV ? !favs.has(favKey(p)) : c !== 'All' && p.c !== c) return;
      if (q && !(p.n.toLowerCase().includes(q) || p.c.toLowerCase().includes(q))) return;
      shown.push(idx);
      if (p.c !== lastCat) { lastCat = p.c; frag.append(el('li', { class: 'hdr', role: 'presentation', text: p.c })); }
      const on = favs.has(favKey(p));
      frag.append(el('li', { role: 'option', 'data-i': idx, class: idx === curPreset ? 'sel' : '', 'aria-selected': String(idx === curPreset) }, el('span', { text: p.n }),
        el('button', { type: 'button', class: 'fav', tabindex: -1, 'aria-pressed': String(on), 'aria-label': `Favorite ${p.n}`, text: on ? '\u2605' : '\u2606' })));
    });
    if (!shown.length) frag.append(el('li', { class: 'empty', role: 'presentation', text: c === FAV && !q ? 'No favorites yet. Click the star next to a preset.' : 'No presets match.' }));
    list.append(frag);
    count.textContent = `${shown.length} preset${shown.length === 1 ? '' : 's'}`;
  };
  const toggleFav = (idx) => {
    const p = allPresets()[idx]; if (!p) return;
    const k = favKey(p); if (!favs.delete(k)) favs.add(k);
    store.set(`${STORE}_favs`, JSON.stringify([...favs]));
    const top = list.scrollTop; render(); list.scrollTop = top;
  };
  list.addEventListener('click', (e) => { const li = e.target.closest('li[data-i]'); if (!li) return; if (e.target.closest('.fav')) toggleFav(+li.dataset.i); else loadPreset(+li.dataset.i); });
  list.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); toggleFav(curPreset); return; }
    const d = { ArrowDown: 1, ArrowUp: -1 }[e.key]; if (!d || !shown.length) return;
    e.preventDefault(); const k = shown.indexOf(curPreset);
    loadPreset(shown[k < 0 ? 0 : clamp(k + d, 0, shown.length - 1)]);
  });
  search.addEventListener('input', render); catSel.addEventListener('change', render);
  presetUI = { render, list, catSel, search };
  render();
}
let presetUI = null;
function markPreset() {
  if (!presetUI) return;
  presetUI.list.querySelectorAll('li.sel').forEach((l) => { l.classList.remove('sel'); l.setAttribute('aria-selected', 'false'); });
  const li = presetUI.list.querySelector(`li[data-i="${curPreset}"]`); if (li) { li.classList.add('sel'); li.setAttribute('aria-selected', 'true'); li.scrollIntoView({ block: 'nearest' }); }
  const p = allPresets()[curPreset]; $('#pname').textContent = p ? p.n : customName; updateLevelUI();
}
/** Merge semantics of the desktop app: session settings survive; global settings survive except for Beats/User; the stage survives for plain instrument presets. */
function mergePreset(pv, cat) {
  const out = Float32Array.from(pv);
  for (let i = 0; i < PARAM_COUNT; i++) if (isSession(i)) out[i] = vals[i];
  const perfOn = vals[P.CH_MODE] >= 0.5 || vals[P.AR_ON] >= 0.5;
  if (cat !== 'Beats' && cat !== 'User') for (let i = 0; i < PARAM_COUNT; i++) if (isGlobal(i)) out[i] = vals[i];
  if (perfOn && !carriesPerf(cat)) for (let i = 0; i < PARAM_COUNT; i++) if (isPerf(i)) out[i] = vals[i];
  return out;
}
function loadPreset(idx) {
  const all = allPresets(); if (idx < 0 || idx >= all.length) return;
  const p = all[idx];
  const merged = mergePreset(p.v, p.c);
  // a layered preset restores layer B's patch and the layer switches (session params, so mergePreset kept the old ones)
  if (p.l) { setLayer(p.l, `${p.n} (from preset)`); for (const k of ['LAYER_ON', 'LAYER_MIX', 'LAYER_VEL']) merged[P[k]] = p.v[P[k]]; }
  loadVals(merged, { sound: true });
  curPreset = idx; document.body.classList.remove('drawer'); markPreset(); commitHistory(); if (idx >= PRESETS.length || p.l) duck(4); levelMatch(0);
}
function stepPreset(d) {
  if (!shown.length) return;
  let k = shown.indexOf(curPreset); k = k < 0 ? (d > 0 ? 0 : shown.length - 1) : (k + d + shown.length) % shown.length;
  loadPreset(shown[k]);
}
/** A brand-new random patch (sound parameters only; global / session / performance settings are copied from `base`). */
function freshPatch(base) {
  const v = defaultPatch(), r = Math.random, ex = (lo, hi, t) => lo * Math.pow(hi / lo, t);
  for (let i = 0; i < PARAM_COUNT; i++) if (!isSound(i)) v[i] = base[i];
  const s = (k, x) => { v[P[k]] = clampParam(P[k], x); };
  for (const o of ['A', 'B']) {
    s(o + '_WT', Math.floor(r() * 16)); s(o + '_POS', r()); s(o + '_UNI', 1 + Math.floor(r() * r() * 6)); s(o + '_DET', 0.1 + r() * 0.4);
    s(o + '_RAND', r() > 0.5 ? 1 : 0); s(o + '_WMODE', r() > 0.6 ? Math.floor(r() * 7) : 0); s(o + '_WARP', r() * 0.6); s(o + '_OCT', r() > 0.7 ? -1 : 0);
  }
  s('B_ON', r() > 0.45 ? 1 : 0); s('B_FINE', (r() - 0.5) * 24); s('B_LEVEL', 0.4 + r() * 0.3); s('SUB_ON', r() > 0.7 ? 1 : 0);
  s('F_TYPE', [0, 1, 1, 1, 4, 2][Math.floor(r() * 6)]); s('F_CUT', ex(250, 14000, r())); s('F_RES', r() * 0.5); s('F_ENV', (r() - 0.25) * 1.2);
  s('E1_A', ex(0.001, 1.5, r() * r())); s('E1_D', ex(0.2, 3, r())); s('E1_S', r() > 0.4 ? 0.6 + r() * 0.4 : 0); s('E1_R', ex(0.08, 2.5, r()));
  s('E2_D', ex(0.1, 2, r())); s('E2_A', ex(0.001, 0.6, r() * r())); s('E2_S', r() * 0.5);
  s('L1_SHAPE', Math.floor(r() * 5)); s('L1_RATE', ex(0.1, 12, r()));
  s('M1_SRC', 3); s('M1_DST', [1, 2, 11, 14][Math.floor(r() * 4)]); s('M1_AMT', (r() - 0.3) * 0.9);
  s('R_ON', r() > 0.4 ? 1 : 0); s('R_MIX', 0.1 + r() * 0.3); s('R_SIZE', 0.4 + r() * 0.5);
  s('DL_ON', r() > 0.55 ? 1 : 0); s('DL_SYNC', 4); s('DL_FB', 0.3 + r() * 0.3); s('C_ON', r() > 0.55 ? 1 : 0);
  s('D_ON', r() > 0.8 ? 1 : 0); s('D_TYPE', Math.floor(r() * 4)); s('D_DRIVE', r() * 0.5);
  return v;
}
// Mutate keeps a patch's identity: tuning, polyphony, filter routing, LFO sync / trigger and the mod-matrix wiring never change
const KEEP = /^(MASTER|VOICES|BEND|MODE|GLIDE|A_ON|F_ON|F_R[ABSN]|F_TYPE|[AB]_OCT|[AB]_SEMI|SUB_OCT|L\d_(SYNC|TRIG)|DL_SYNC|M\d_(SRC|DST))$/;
const TOGGLES = /^(B_ON|SUB_ON|NOISE_ON|TEX_ON|D_ON|C_ON|DL_ON|DL_PP|R_ON)$/;
const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
/** A variation of `src`: continuous parameters wander by `amount` (0..1) in their natural (log for time/frequency) scale; a few switches / waveforms may change. */
function mutatePatch(src, amount) {
  const v = Float32Array.from(src);
  for (let i = 0; i < PARAM_COUNT; i++) {
    if (!isSound(i)) continue;
    const p = PARAMS[i], k = p.k; if (KEEP.test(k)) continue;
    if (p.kind === 'bool') { if (TOGGLES.test(k) && Math.random() < amount * 0.06) v[i] = v[i] >= 0.5 ? 0 : 1; continue; }
    if (p.kind === 'enum') { if (Math.random() < amount * (/_WT$/.test(k) ? 0.25 : 0.1)) v[i] = /_WT$/.test(k) ? Math.floor(Math.random() * 16) : p.min + Math.floor(Math.random() * (p.max - p.min + 1)); continue; }
    if (p.kind === 'int') { if (Math.random() < amount * 0.3) v[i] = clampParam(i, v[i] + (Math.random() < 0.5 ? -1 : 1)); continue; } // unison count +-1
    v[i] = clampParam(i, fromNorm(i, toNorm(i, v[i]) + gauss() * amount * 0.2));
  }
  return v;
}
/** Random (kind 'new': a fresh patch) or Mutate (kind 'mutate': a variation of the current one) on layer A, layer B, or both (only when Layer B is on). */
function doRandom(kind) {
  const layered = vals[P.LAYER_ON] >= 0.5, t = layered ? rnd.target : 'a';
  const baseName = $('#pname').textContent.replace(/( ~)+$/, '');
  if (t !== 'b') { // layer A (the main patch)
    loadVals(kind === 'new' ? freshPatch(vals) : mutatePatch(vals, rnd.amount), { sound: true });
    customName = kind === 'new' ? 'Random' : `${baseName} ~`; curPreset = -1;
  }
  if (t !== 'a') setLayer(kind === 'new' ? freshPatch(layerVals) : mutatePatch(layerVals, rnd.amount), kind === 'new' ? 'random' : `${layerName.replace(/( ~)+$/, '')} ~`);
  duck(kind === 'new' ? 8 : 4, kind === 'new'); // protect the ears while the new sound is measured
  markPreset(); commitHistory(); levelMatch(0);
  toast(`${kind === 'new' ? 'Random' : 'Mutate'}: ${t === 'ab' ? 'layers A + B' : t === 'a' ? (layered ? 'layer A' : 'sound') : 'layer B'}`);
}
const randomize = () => doRandom('new');

// ------------------------------------------------------------------ loudness matching
/** A sound that has to be measured (random, mutated, user, layered) takes about 2 s to be level-matched. Until then it must not blast:
 *  pull the level down at once (a new random sound by `db` below unity, anything else by `db` below the current trim); the measurement then sets the real trim. */
function duck(db, fromUnity = false) { if (level.on) setTrim((fromUnity ? Math.min(level.db, 0) : level.db) - db); }
function setTrim(db) { level.db = db; post({ type: 'trim', db }); updateLevelUI(); }
/** Re-matches the level of the current sound: instant from the factory table for an unlayered factory preset, otherwise a background measurement in the audio worklet. */
function levelMatch(delay = 0) {
  clearTimeout(level.timer); level.id++;
  if (!level.on) { setTrim(0); return; }
  level.timer = setTimeout(() => {
    const layered = vals[P.LAYER_ON] >= 0.5;
    if (curPreset >= 0 && curPreset < PRESETS.length && !layered && Number.isFinite(LOUD_TRIM_DB[curPreset])) { setTrim(LOUD_TRIM_DB[curPreset]); return; }
    post({ type: 'probe', id: level.id, patch: Array.from(vals), layer: layered ? Array.from(layerVals) : null });
  }, delay);
}
function onLevel(m) { if (m.id !== level.id || !level.on) return; level.measured++; setTrim(Number.isFinite(m.lufs) ? trimDbFor(m.lufs, m.peak, LOUD_TARGET) : 0); }
function updateLevelUI() {
  const p = allPresets()[curPreset], pc = $('#pcat');
  if (pc) pc.textContent = `${p ? p.c : ''}${level.on && Math.abs(level.db) >= 0.05 ? ` ${p ? '·' : ''} ${level.db > 0 ? '+' : ''}${level.db.toFixed(1)} dB` : ''}`.trim();
  const r = $('#levelInfo'); if (r) r.textContent = level.on ? `Level match: ${level.db > 0 ? '+' : ''}${level.db.toFixed(1)} dB (target ${LOUD_TARGET} LUFS on a C3 probe note)` : 'Level match is off: presets play at their own levels';
}
function sanitizeName(s) { const t = [...String(s)].filter((c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127).slice(0, 48).join('').trim(); return t || 'Untitled'; }
function presetToText(name, cat, v, layer) {
  let s = `# ${APP_ID} preset\nname=${sanitizeName(name)}\ncategory=${sanitizeName(cat)}\n`;
  for (let i = 0; i < PARAM_COUNT; i++) s += `${PARAMS[i].k}=${v[i]}\n`;
  if (layer) { s += '[layer]\n'; for (let i = 0; i < PARAM_COUNT; i++) s += `${PARAMS[i].k}=${layer[i]}\n`; } // layered stack: layer B's whole patch
  return s;
}
function parsePresetText(text, fallback) { // defensive: size/line limits, unknown keys ignored, values clamped
  if (text.length > 200000) throw new Error('preset file too large');
  const v = defaultPatch(); let name = fallback, cat = 'User', seen = 0, inLayer = false;
  const lv = defaultPatch(); let lseen = 0;
  const lines = text.split(/\r?\n/);
  if (lines.length > 2500) throw new Error('too many lines');
  for (const raw of lines) {
    const line = raw.trim(); if (!line || line[0] === '#') continue;
    if (line === '[layer]') { inLayer = true; continue; }
    const eq = line.indexOf('='); if (eq < 0) continue;
    const k = line.slice(0, eq).trim(), val = line.slice(eq + 1).trim();
    if (inLayer) { const i = indexOf(k), x = Number(val); if (i >= 0 && val !== '' && Number.isFinite(x)) { lv[i] = clampParam(i, x); lseen++; } continue; }
    if (k === 'name') name = sanitizeName(val); else if (k === 'category') cat = sanitizeName(val);
    else { const i = indexOf(k); const x = Number(val); if (i >= 0 && val !== ''  /* v2: indexOf() is own-property safe; P[k] crashed on keys like 'constructor' */ && Number.isFinite(x)) { v[i] = clampParam(i, x); seen++; } }
  }
  if (!seen) throw new Error('no recognised parameters found');
  return lseen > 0 ? { n: name, c: cat, v: Array.from(v), l: Array.from(lv) } : { n: name, c: cat, v: Array.from(v) };
}
function download(name, blob) {
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
const fileSafe = (s) => s.replace(/[^\p{L}\p{N} ._-]/gu, '').trim().replace(/\s+/g, '_') || 'preset';
function savePresetFile() {
  const p = allPresets()[curPreset], name = p ? p.n : 'Custom';
  download(`${fileSafe(name)}.scpreset`, new Blob([presetToText(name, p ? p.c : 'User', vals, vals[P.LAYER_ON] >= 0.5 ? layerVals : null)], { type: 'text/plain' }));
}
function saveUserPreset() {
  const name = (prompt('Preset name', 'My preset') || '').trim(); if (!name) return;
  userPresets.push(vals[P.LAYER_ON] >= 0.5 ? { n: sanitizeName(name), c: 'User', v: Array.from(vals), l: Array.from(layerVals) } : { n: sanitizeName(name), c: 'User', v: Array.from(vals) }); // with layering on, the preset carries layer B too
  if (userPresets.length > MAX_USER_PRESETS) { userPresets.pop(); toast(`Limit of ${MAX_USER_PRESETS} browser presets reached - delete some first`, true); return; }
  // audit fix: the success toast used to replace the error toast when storage failed
  if (persistUser()) { rebuildBrowser(); toast('Saved to this browser (category User)'); } else rebuildBrowser();
}
const MAX_USER_PRESETS = 500; // audit: matches the load-time cap, so the list can never grow past what is restored
/** Writes the user presets; returns false (and tells the user) when the browser refuses, e.g. a full or blocked localStorage. */
function persistUser() { const ok = store.set(STORE + '_user', JSON.stringify(userPresets.map((p) => ({ n: p.n, c: p.c, v: p.v, l: p.l })))); if (!ok) toast('Could not store presets in this browser (storage full or blocked) - save a preset file instead', true); return ok; }
function loadUserPresets() {
  try {
    const a = JSON.parse(getCompat('user') || '[]');
    if (Array.isArray(a)) userPresets = a.filter((p) => p && typeof p.n === 'string' && Array.isArray(p.v) && p.v.length === PARAM_COUNT).slice(0, 500).map((p) => { const o = { n: sanitizeName(p.n), c: 'User', v: p.v.map((x, i) => clampParam(i, +x)) }; if (Array.isArray(p.l) && p.l.length === PARAM_COUNT) o.l = p.l.map((x, i) => clampParam(i, +x)); return o; });
  } catch { userPresets = []; }
}
function rebuildBrowser() { const r = $('#presets'); r.textContent = ''; buildPresetBrowser(); markPreset(); if (layerFill) layerFill(); }
async function importPresetFile(f) {
  try {
    if (f.size > 200000) throw new Error('preset file too large');
    const p = parsePresetText(await f.text(), sanitizeName(f.name.replace(/\.[^.]+$/, '')));
    // audit fix: a loaded file is a session preset only; it is no longer silently written into browser storage (unbounded growth / quota)
    if (userPresets.length >= MAX_USER_PRESETS) userPresets.shift();
    userPresets.push(p); rebuildBrowser(); loadPreset(PRESETS.length + userPresets.length - 1); toast(`Loaded "${p.n}" (use Save in browser to keep it)`);
  } catch (e) { toast(`Could not load preset: ${e.message}`, true); }
}

// ------------------------------------------------------------------ morph
function doMorph() {
  if (!morph.a || !morph.b) return;
  const out = Float32Array.from(vals), t = morph.t;
  for (let i = 0; i < PARAM_COUNT; i++) {
    if (!isSound(i)) continue;
    const a = morph.a[i], b = morph.b[i];
    out[i] = t <= 0 ? a : t >= 1 ? b : a === b ? a : isDiscrete(i) || PARAMS[i].kind === 'bool' ? (t < 0.5 ? a : b) : fromNorm(i, toNorm(i, a) + (toNorm(i, b) - toNorm(i, a)) * t);
  }
  loadVals(out);
}

// ------------------------------------------------------------------ header
function buildHeader() {
  const top = $('#top');
  const scope = el('canvas', { class: 'scope', width: 300, height: 88, 'aria-label': 'Oscilloscope' });
  const mL = el('b'), mR = el('b');
  const tap = []; // tap tempo
  const bpmKnob = knob('BPM');
  const morphS = el('input', { type: 'range', min: 0, max: 100, value: 0, 'aria-label': 'Morph A to B', style: 'width:90px' });
  morphS.addEventListener('input', () => { morph.t = morphS.value / 100; doMorph(); });
  const cap = (w) => el('button', { type: 'button', text: w.toUpperCase(), title: `Capture current sound as ${w.toUpperCase()}`, onclick: () => { morph[w] = Float32Array.from(vals); toast(`Captured ${w.toUpperCase()}`); } });
  top.append(
    el('button', { type: 'button', id: 'drawerBtn', class: 'drawerbtn', 'aria-label': 'Show presets', 'aria-expanded': 'false', text: '☰', onclick: () => { const o = document.body.classList.toggle('drawer'); $('#drawerBtn').setAttribute('aria-expanded', o); } }),
    el('span', { class: 'brand' }, 'savior', el('b', { text: 'synth' }), el('small', { text: APP_ID.replace(/^saviorsynth_/, '').replace('_', ' ') })),
    el('div', { class: 'grp nav' }, el('button', { type: 'button', text: '◀', 'aria-label': 'Previous preset', onclick: () => stepPreset(-1) }), el('span', { class: 'lcd' }, el('span', { id: 'pname', text: 'Init' }), el('small', { id: 'pcat', text: '' }), el('span', { id: 'voices', class: 'val', text: '0 voices' })), el('button', { type: 'button', text: '▶', 'aria-label': 'Next preset', onclick: () => stepPreset(1) })),
    el('div', { class: 'hsec' },
    el('div', { class: 'grp' }, el('button', { type: 'button', text: 'Random', title: 'A brand-new random sound (on the layer(s) chosen by the target menu)', onclick: () => doRandom('new') }), el('button', { type: 'button', text: 'Mutate', title: 'A variation of the current sound: same character, different details (amount in Tools)', onclick: () => doRandom('mutate') }), randTarget, el('button', { type: 'button', text: 'Init', onclick: () => loadPreset(PRESETS.findIndex((p) => p.n === 'Init Sine')) }),
      el('button', { type: 'button', text: 'Undo', onclick: () => stepHistory(-1) }), el('button', { type: 'button', text: 'Redo', onclick: () => stepHistory(1) })),
    el('div', { class: 'grp morph' }, cap('a'), morphS, cap('b')),
    el('div', { class: 'grp knobs' }, knob('MASTER'), bpmKnob),
    el('button', { type: 'button', text: 'Tap', onclick: () => {
      const now = performance.now(); if (tap.length && now - tap[tap.length - 1] > 2000) tap.length = 0;
      tap.push(now); if (tap.length > 5) tap.shift();
      if (tap.length >= 2) { const bpm = 60000 / ((tap[tap.length - 1] - tap[0]) / (tap.length - 1)); if (status.bpmLock) toast('Tempo is locked while a loop exists', true); else set(P.BPM, bpm); }
    } }),
    ),
    el('button', { type: 'button', id: 'helpBtn', text: '?', title: 'Keyboard and mouse shortcuts', 'aria-label': 'Help', onclick: toggleHelp }),
    el('button', { type: 'button', class: 'panic', text: 'Panic', onclick: () => { post({ type: 'alloff' }); post({ type: 'bend', v: 0 }); } }),
    scope, el('div', { class: 'meter' }, el('i', {}, mL), el('i', {}, mR)),
  );
  const g = scope.getContext('2d');
  uiTick = () => {
    const s = status;
    mL.style.width = clamp(Math.sqrt(s.peakL) * 100, 0, 100) + '%'; mR.style.width = clamp(Math.sqrt(s.peakR) * 100, 0, 100) + '%';
    $('#voices').textContent = `${s.voices}${vals[P.LAYER_ON] >= 0.5 ? ' + ' + (s.layerVoices | 0) : ''} voice${s.voices === 1 ? '' : 's'}`;
    if (layerTab) layerTab.classList.toggle('lit', vals[P.LAYER_ON] >= 0.5);
    randTarget.hidden = !(vals[P.LAYER_ON] >= 0.5);
    g.shadowBlur = 0; g.clearRect(0, 0, 300, 88);
    g.strokeStyle = 'rgba(255,179,71,.10)'; g.lineWidth = 1; g.beginPath(); g.moveTo(0, 44.5); g.lineTo(300, 44.5); g.stroke(); // graticule
    if (s.scope) {
      g.strokeStyle = '#ffb347'; g.shadowColor = '#ffb347'; g.shadowBlur = 6; g.lineWidth = 2; g.beginPath(); const d = s.scope, n = d.length;
      let st = 0; for (let k = 1; k < n / 2; k++) if (d[k - 1] < 0 && d[k] >= 0) { st = k; break; } // rising zero-crossing trigger
      for (let x = 0; x < 300; x++) { const y = 44 - clamp(d[(st + Math.floor(x * (n / 2) / 300)) % n], -1, 1) * 40; x ? g.lineTo(x, y) : g.moveTo(x, y); }
      g.stroke();
    }
    if (chordInfo) chordInfo.textContent = s.chordRoot >= 0 ? chordName(s.chordRoot, s.chordMask) : '';
    if (loopLbl) { loopLbl.textContent = LOOP_NAMES[s.loopState] || ''; loopBar.style.width = clamp(s.loopPos, 0, 1) * 100 + '%'; }
    stepBtns.forEach((bs) => bs.forEach((b, k) => b.classList.toggle('cur', k === s.drumStep)));
  };
}
let uiTick = () => {};

// ------------------------------------------------------------------ help + shortcuts
const SHORTCUTS = [['A S D F ... row', 'Play notes (layout on the Input tab)'], ['Z / X', 'Octave down / up (piano layout)'], ['Space (hold)', 'Sustain pedal'], ['Esc', 'All notes off'],
  ['Ctrl/Cmd + K', 'Search presets'], ['Ctrl/Cmd + Z', 'Undo'], ['Ctrl/Cmd + Shift + Z', 'Redo'], ['?', 'This help'],
  ['Drag a knob', 'Change value (Shift = fine)'], ['Double-click a knob', 'Reset to default'], ['Arrows on a knob or preset list', 'Step the value / preset']];
let helpDlg = null;
function toggleHelp() {
  if (!helpDlg) {
    helpDlg = el('dialog', { id: 'help', 'aria-label': 'Keyboard and mouse shortcuts' }, el('h2', { text: 'Shortcuts' }),
      el('dl', {}, SHORTCUTS.map(([k, v]) => [el('dt', {}, el('kbd', { text: k })), el('dd', { text: v })])),
      el('button', { type: 'button', text: 'Close', onclick: () => helpDlg.close() }));
    helpDlg.addEventListener('click', (e) => { if (e.target === helpDlg) helpDlg.close(); }); // click on the backdrop
    document.body.append(helpDlg);
  }
  if (helpDlg.open) helpDlg.close(); else if (helpDlg.showModal) helpDlg.showModal(); else helpDlg.setAttribute('open', '');
}
/** App shortcuts. Runs on `document`, i.e. before the note keyboard (which listens on `window` and ignores Ctrl/Cmd). */
function onShortcut(e) {
  if (e.altKey) return;
  const typing = e.target.matches?.('input[type=text], input[type=search], input[type=number], textarea');
  if (e.ctrlKey || e.metaKey) {
    if (e.code === 'KeyK') { e.preventDefault(); if (innerWidth <= 700) { document.body.classList.add('drawer'); $('#drawerBtn').setAttribute('aria-expanded', 'true'); } requestAnimationFrame(() => presetUI?.search.focus()); }
    else if (e.code === 'KeyZ' && !typing) { e.preventDefault(); stepHistory(e.shiftKey ? 1 : -1); }
  } else if (e.key === '?' && !typing) { e.preventDefault(); e.stopPropagation(); toggleHelp(); }
}

// ------------------------------------------------------------------ keyboard
const down = new Map(); // source key -> note
const noteCount = new Map();
let kbKeys = 0, baseNote = 48, keyEls = new Map();
const ptr = new Map(); // pointerId -> held note (module level so an octave shift can release them)
function noteOn(n, v = 100) { if (n < 0 || n > 127) return; noteCount.set(n, (noteCount.get(n) || 0) + 1); post({ type: 'on', n, v }); keyEls.get(n)?.classList.add('on'); }
function noteOff(n) {
  const c = (noteCount.get(n) || 0) - 1;
  if (c <= 0) noteCount.delete(n); else noteCount.set(n, c);
  post({ type: 'off', n }); if (c <= 0) keyEls.get(n)?.classList.remove('on');
}
function buildKeyboard() {
  const kb = $('#kb'); kb.textContent = '';
  const pitch = el('div', { class: 'wheel', 'aria-label': 'Pitch wheel', role: 'slider' }, el('i'), el('span', { text: 'PITCH' }));
  const modw = el('div', { class: 'wheel', 'aria-label': 'Mod wheel', role: 'slider' }, el('i'), el('span', { text: 'MOD' }));
  const knobEl = (w) => w.firstChild;
  const place = (w, v01) => { knobEl(w).style.top = `calc(${(1 - v01) * 100}% - ${(1 - v01) * 10}px)`; };
  place(pitch, 0.5); place(modw, 0);
  const wheel = (w, onv, spring) => {
    let id = null;
    const mv = (e) => { const r = w.getBoundingClientRect(); const v = clamp(1 - (e.clientY - r.top) / r.height, 0, 1); place(w, v); onv(v); };
    w.addEventListener('pointerdown', (e) => { id = e.pointerId; w.setPointerCapture(id); mv(e); e.preventDefault(); });
    w.addEventListener('pointermove', (e) => { if (id === e.pointerId) mv(e); });
    const up = (e) => { if (id === e.pointerId) { id = null; if (spring) { place(w, 0.5); onv(0.5); } } };
    w.addEventListener('pointerup', up); w.addEventListener('pointercancel', up);
  };
  wheel(pitch, (v) => post({ type: 'bend', v: (v - 0.5) * 2 }), true);
  wheel(modw, (v) => post({ type: 'mod', v }), false);
  const keys = el('div', { id: 'keys', role: 'group', 'aria-label': 'Piano keyboard' });
  const NKEYS = (kbKeys = innerWidth < 700 ? 25 : 37), black = [1, 3, 6, 8, 10];
  let wi = 0; const whites = []; keyEls = new Map();
  for (let k = 0; k < NKEYS; k++) if (!black.includes(k % 12)) whites.push(k);
  const wW = 100 / whites.length;
  for (let k = 0; k < NKEYS; k++) {
    const isB = black.includes(k % 12), n = baseNote + k;
    let e;
    if (!isB) { e = el('div', { class: 'w', 'data-n': n, text: k % 12 === 0 ? 'C' + (Math.floor(n / 12) - 1) : '' }); e.style.left = wi * wW + '%'; e.style.width = wW + '%'; wi++; }
    else { e = el('div', { class: 'b', 'data-n': n }); e.style.left = (wi - 0.3) * wW + '%'; e.style.width = wW * 0.6 + '%'; }
    keyEls.set(n, e); keys.append(e);
  }
  for (const [n] of noteCount) keyEls.get(n)?.classList.add('on');
  const noteAt = (x, y) => { const t = document.elementFromPoint(x, y); const e = t && t.closest && t.closest('[data-n]'); if (!e || !keys.contains(e)) return null; const r = e.getBoundingClientRect(); return { n: +e.dataset.n, v: clamp(Math.round(45 + (y - r.top) / r.height * 82), 1, 127) }; };
  keys.addEventListener('pointerdown', (e) => { keys.setPointerCapture(e.pointerId); const h = noteAt(e.clientX, e.clientY); if (h) { ptr.set(e.pointerId, h.n); noteOn(h.n, h.v); } e.preventDefault(); });
  keys.addEventListener('pointermove', (e) => { if (!ptr.has(e.pointerId)) return; const h = noteAt(e.clientX, e.clientY), cur = ptr.get(e.pointerId); if (h && h.n !== cur) { noteOff(cur); ptr.set(e.pointerId, h.n); noteOn(h.n, h.v); } });
  const up = (e) => { if (ptr.has(e.pointerId)) { noteOff(ptr.get(e.pointerId)); ptr.delete(e.pointerId); } };
  keys.addEventListener('pointerup', up); keys.addEventListener('pointercancel', up); keys.addEventListener('lostpointercapture', up);
  const oct = el('div', { class: 'kbctl' }, el('button', { type: 'button', text: 'Oct -', onclick: () => shiftOct(-1) }), el('button', { type: 'button', text: 'Oct +', onclick: () => shiftOct(1) }),
    el('button', { type: 'button', id: 'sustBtn', 'aria-pressed': 'false', text: 'Sustain', onclick: (e) => { const b = e.currentTarget; const on = b.getAttribute('aria-pressed') !== 'true'; b.setAttribute('aria-pressed', on); post({ type: 'sustain', on }); } }));
  kb.append(pitch, modw, keys, oct);
}
function shiftOct(d) {
  const n = clamp(baseNote + d * 12, 12, 84); if (n === baseNote) return;
  for (const [id, note] of ptr) { noteOff(note); ptr.delete(id); } // v2: no stuck notes when the key elements are rebuilt
  baseNote = n; buildKeyboard();
}
// ------------------------------------------------------------------ recording
const rec = { on: false, active: false, l: [], r: [], frames: 0 };
const MAX_REC_SECS = 300;
function toggleRec() {
  rec.on = !rec.on; const b = $('#recBtn');
  b.setAttribute('aria-pressed', rec.on); b.classList.toggle('on', rec.on); b.textContent = rec.on ? 'Stop recording' : 'Record WAV';
  if (rec.on) { rec.l = []; rec.r = []; rec.frames = 0; rec.active = true; }
  post({ type: 'rec', on: rec.on });
}
function finishRec() {
  const n = rec.frames; if (!n) { toast('Nothing recorded'); return; }
  const buf = new ArrayBuffer(44 + n * 4), dv = new DataView(buf), w = (o, s) => { for (let i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); };
  const sr = ctx.sampleRate;
  w(0, 'RIFF'); dv.setUint32(4, 36 + n * 4, true); w(8, 'WAVEfmt '); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 2, true);
  dv.setUint32(24, sr, true); dv.setUint32(28, sr * 4, true); dv.setUint16(32, 4, true); dv.setUint16(34, 16, true); w(36, 'data'); dv.setUint32(40, n * 4, true);
  let o = 44; const q = (x) => Math.round(clamp(x, -1, 1) * 32767);
  for (let c = 0; c < rec.l.length; c++) { const L = rec.l[c], R = rec.r[c]; for (let i = 0; i < L.length; i++) { dv.setInt16(o, q(L[i]), true); dv.setInt16(o + 2, q(R[i]), true); o += 4; } }
  const d = new Date(), z = (x) => String(x).padStart(2, '0');
  download(`${APP_ID}_take_${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}_${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.wav`, new Blob([buf], { type: 'audio/wav' }));
  rec.l = []; rec.r = []; rec.frames = 0; toast('Recording saved');
}

// ------------------------------------------------------------------ wavetable import
async function importWavetable(f, slot) {
  try {
    if (f.size > 40e6) throw new Error('file too large (40 MB max)');
    const ab = await ctx.decodeAudioData(await f.arrayBuffer());
    if (ab.duration > 120) throw new Error('audio longer than 2 minutes'); // v2: bound memory before allocating the mono mix
    const len = ab.length, mono = new Float32Array(len);
    for (let c = 0; c < ab.numberOfChannels; c++) { const d = ab.getChannelData(c); for (let i = 0; i < len; i++) mono[i] += d[i] / ab.numberOfChannels; }
    const frames = [];
    if (len < 2 * TABLE_SIZE) { // a short sample is one cycle: resample to 2048 points
      const fr = new Float32Array(TABLE_SIZE); for (let i = 0; i < TABLE_SIZE; i++) { const x = i * len / TABLE_SIZE, a = Math.floor(x), t = x - a; fr[i] = mono[a] * (1 - t) + mono[Math.min(a + 1, len - 1)] * t; } frames.push(fr);
    } else {
      const nf = Math.min(N_FRAMES, Math.floor(len / TABLE_SIZE));
      for (let k = 0; k < nf; k++) frames.push(mono.slice(Math.floor(k * (len - TABLE_SIZE) / Math.max(1, nf - 1)), Math.floor(k * (len - TABLE_SIZE) / Math.max(1, nf - 1)) + TABLE_SIZE));
    }
    const data = userTableFromFrames(frames); if (!data) throw new Error('no usable audio');
    userTables[slot] = data; post({ type: 'usertable', slot, data: data.slice() }); idb.put(slot, data);
    set(P.A_WT, 16 + slot); drawVisualsSoon(); toast(`Wavetable loaded into User ${slot + 1} (selected for oscillator A)`);
  } catch (e) { toast(`Could not import: ${e.message}`, true); }
}

// ------------------------------------------------------------------ input (MIDI controller + computer keyboard)
input = createInput({
  el, STORE, store, getCompat, PARAMS, indexOf, fromNorm, post, set, noteOn, noteOff, loadPreset, toast,
  presetCount: () => allPresets().length, shiftOct, baseNote: () => baseNote, isReady: () => ready,
});

// ------------------------------------------------------------------ boot
function showTab(name, tabs, btns) {
  for (const k in tabs) { tabs[k].classList.toggle('show', k === name); btns[k].setAttribute('aria-selected', k === name); btns[k].tabIndex = k === name ? 0 : -1; btns[k].classList.toggle('on', k === name); }
  drawVisualsSoon();
}
const randTarget = el('select', { id: 'randTarget', class: 'lyrsel', 'aria-label': 'Random and Mutate act on', title: 'With Layer B on: which layer Random / Mutate change', hidden: true },
  [['ab', 'A + B'], ['a', 'A only'], ['b', 'B only']].map(([v, t]) => el('option', { value: v, text: t })));
randTarget.value = rnd.target;
randTarget.addEventListener('change', () => { rnd.target = randTarget.value; saveRnd(); });
function buildApp() {
  const tabs = buildTabs(), nav = $('#tabs'), host = $('#panels'), els = {}, btns = {};
  for (const name of Object.keys(tabs)) {
    els[name] = el('div', { class: 'tab', role: 'tabpanel', id: `panel_${name}`, 'aria-labelledby': `tab_${name}` }, tabs[name]); host.append(els[name]);
    btns[name] = el('button', { type: 'button', role: 'tab', id: `tab_${name}`, 'aria-controls': `panel_${name}`, text: name, onclick: () => showTab(name, els, btns) }); nav.append(btns[name]); if (name === 'Layer') layerTab = btns[name];
  }
  showTab('Sound', els, btns);
  // WAI-ARIA tabs: arrow keys / Home / End move between tabs; only the selected tab is in the Tab order
  nav.setAttribute('role', 'tablist');
  nav.addEventListener('keydown', (e) => {
    const names = Object.keys(btns), cur = names.findIndex((k) => btns[k] === document.activeElement); if (cur < 0) return;
    let nx = -1; if (e.key === 'ArrowRight') nx = (cur + 1) % names.length; else if (e.key === 'ArrowLeft') nx = (cur + names.length - 1) % names.length; else if (e.key === 'Home') nx = 0; else if (e.key === 'End') nx = names.length - 1;
    if (nx < 0) return; e.preventDefault(); showTab(names[nx], els, btns); btns[names[nx]].focus();
  });
  buildHeader(); buildKeyboard(); buildPresetBrowser();
  document.addEventListener('keydown', onShortcut);
  window.addEventListener('resize', drawVisualsSoon);
  // phone preset drawer: tap outside or press Esc to close; keep the hidden drawer out of the tab order (see CSS)
  const closeDrawer = () => { document.body.classList.remove('drawer'); $('#drawerBtn')?.setAttribute('aria-expanded', 'false'); };
  document.addEventListener('pointerdown', (e) => { if (document.body.classList.contains('drawer') && !e.target.closest('#presets, #drawerBtn')) closeDrawer(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && document.body.classList.contains('drawer')) closeDrawer(); });
  window.addEventListener('resize', () => { const want = innerWidth < 700 ? 25 : 37; if (want !== kbKeys) { kbKeys = want; for (const [id, note] of ptr) { noteOff(note); ptr.delete(id); } buildKeyboard(); } });
}
function setMsg(t, err = false) { const m = $('#startMsg'); m.textContent = t; m.className = 'msg' + (err ? ' err' : ''); }

async function start() {
  const btn = $('#startBtn'); btn.disabled = true;
  try {
    if (!window.AudioContext && !window.webkitAudioContext) throw new Error('Web Audio is not supported in this browser');
    if (!window.AudioWorkletNode) throw new Error('AudioWorklet is not supported in this browser');
    setMsg('Starting audio...');
    ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
    await ctx.resume();
    await ctx.audioWorklet.addModule(`./saviorsynth_web_v12_worklet.js?v=${APP_VERSION}`);
    node = new AudioWorkletNode(ctx, 'saviorsynth-web-v12', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
    const readyP = new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('engine start timed out')), 30000); node.port.onmessage = (e) => { const m = e.data; if (m.type === 'ready') { clearTimeout(t); res(); } else if (m.type === 'error') { clearTimeout(t); rej(new Error(m.message)); } }; });
    setMsg('Building wavetables...');
    // The bank is built once in a worker (UI and audio threads stay free); if workers are unavailable the worklet and the page build their own.
    let tables = null;
    try {
      tables = await new Promise((res, rej) => {
        const w = new Worker(`./saviorsynth_web_v12_wtworker.js?v=${APP_VERSION}`, { type: 'module' }), t = setTimeout(() => { w.terminate(); rej(new Error('wavetable worker timed out')); }, 30000);
        w.onmessage = (e) => { clearTimeout(t); w.terminate(); if (e.data.type === 'bank') { previewBank = { mips: 1, tables: e.data.preview }; res(e.data.tables); } else rej(new Error(e.data.message)); };
        w.onerror = (e) => { clearTimeout(t); rej(new Error(e.message || 'wavetable worker failed')); };
        w.postMessage({ type: 'gen' });
      });
    } catch (err) { console.warn('wavetable worker unavailable, falling back:', err); }
    node.port.postMessage({ type: 'init', tables }, tables ? tables.map((x) => x.buffer) : []);
    node.connect(ctx.destination);
    if (!previewBank) previewBank = WaveBank.generate(1);
    await readyP;
    node.port.onmessage = onNodeMsg;
    node.onprocessorerror = () => toast('Audio engine stopped (processor error). Reload the page.', true);
    loadUserPresets();
    buildApp();
    sendRoute(); sendLayerFx();
    levelMatch(0); // trim for the sound the page starts with
    input.autoStart(); // reconnects MIDI silently when permission was granted before
    idb.all().then((o) => { let n = 0; for (const [k, d] of Object.entries(o || {})) { const slot = +k; if (slot >= 0 && slot < 16 && d instanceof Float32Array && d.length === 32 * 10 * 2048) { userTables[slot] = d; post({ type: 'usertable', slot, data: d.slice() }); n++; } } if (n) { drawVisualsSoon(); toast(`Restored ${n} imported wavetable${n === 1 ? '' : 's'}`); } });
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) navigator.serviceWorker.register(`./saviorsynth_web_v12_sw.js`).catch((e) => console.warn('service worker not registered', e));
    ready = true;
    $('#start').hidden = true; $('#app').hidden = false;
    document.querySelectorAll('[data-ver]').forEach((e) => { e.textContent = `web ${VERSION}`; });
    const initIdx = PRESETS.findIndex((p) => p.n === 'Init Sine');
    loadVals(PRESETS[initIdx >= 0 ? initIdx : 0].v, { snap: true }); curPreset = initIdx; markPreset(); commitHistory();
    drawVisualsSoon();
    const loop = () => { uiTick(); requestAnimationFrame(loop); }; requestAnimationFrame(loop);
    document.addEventListener('visibilitychange', () => { post({ type: 'ui', visible: !document.hidden }); if (!document.hidden && ctx.state !== 'running') ctx.resume().catch(() => {}); });
  } catch (e) {
    console.error(e); setMsg(`Could not start: ${e.message || e}`, true); btn.disabled = false;
  }
}
function onNodeMsg(e) {
  const m = e.data;
  switch (m.type) {
    case 'status': status = m; break;
    case 'level': onLevel(m); break;
    case 'recChunk': if (rec.active) { rec.l.push(m.l); rec.r.push(m.r); rec.frames += m.l.length; if (rec.frames > MAX_REC_SECS * ctx.sampleRate && rec.on) { toggleRec(); toast('Recording stopped at the 5 minute limit'); } } break;
    case 'recDone': rec.active = false; finishRec(); break;
    case 'error': toast(`Audio engine error: ${m.message.split('\n')[0]}`, true); if (rec.on) toggleRec(); break;
  }
}
$('#startBtn').addEventListener('click', start);
window.__saviorsynth = { swapAB, layerFx, level, rnd, doRandom, levelMatch, route, sendRoute, input, setLayer, savePresetFile, get layerName() { return layerName; }, get layerVals() { return layerVals; }, vals, set, loadPreset, idx: indexOf, userTableCount: () => userTables.filter(Boolean).length, get status() { return status; }, noteOn, noteOff, get ready() { return ready; } }; // handle for automated tests
