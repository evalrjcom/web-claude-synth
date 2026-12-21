// Layer B tests - a port of the desktop's offline.rs layer tests (crossfade ends, equal power, velocity crossover, no stuck voices, panic).
// usage: node tools/layer_test.mjs
import { WaveBank } from '../saviorsynth_web_v11_wavetable.js';
import { Engine } from '../saviorsynth_web_v11_engine.js';
import { P, defaultPatch } from '../saviorsynth_web_v11_params.js';
const SR = 48000, bank = WaveBank.generate();
let fails = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };
const patch = (tw) => { const v = defaultPatch(); for (const [k, x] of tw) v[P[k]] = x; return v; };
function render(note, vel, main, layerB, lay) {
  const e = new Engine(SR, bank); e.setLimiter(false); // sample-exact comparisons: no look-ahead delay
  e.loadPatch(patch([...main, ...lay])); e.loadLayer(patch(layerB)); e.snapNow();
  e.noteOn(note, vel);
  const L = new Float32Array(4 * 2400), R = new Float32Array(4 * 2400);
  e.fill(L, R, L.length);
  return L;
}
const maxDiff = (a, b) => a.reduce((m, x, i) => Math.max(m, Math.abs(x - b[i])), 0);
const same = (a, b) => maxDiff(a, b) < 1e-6;
const aTw = [['A_LEVEL', 0.9]], bTw = [['A_LEVEL', 0.4], ['A_OCT', 1]];
const on = (m) => [['LAYER_ON', 1], ['LAYER_MIX', m]];
const pureA = render(60, 100, aTw, [], [['LAYER_ON', 0]]), pureB = render(60, 100, bTw, [], [['LAYER_ON', 0]]);
check('test patches differ', !same(pureA, pureB));
check('mix 0 = main patch only', same(render(60, 100, aTw, bTw, on(0)), pureA));
check('mix 1 = layer B only', same(render(60, 100, aTw, bTw, on(1)), pureB));
check('layer off = main patch only', same(render(60, 100, aTw, bTw, [['LAYER_ON', 0], ['LAYER_MIX', 1]]), pureA));
const mid = render(60, 100, aTw, bTw, on(0.5)), want = pureA.map((x, i) => 0.70710678 * (x + pureB[i]));
check('equal-power blend at 0.5', maxDiff(mid, want) < 0.02, `max error ${maxDiff(mid, want).toFixed(4)}`);
const vx = [['LAYER_ON', 1], ['LAYER_MIX', 0.5], ['LAYER_VEL', 1]];
check('velocity crossfade: soft note -> layer A', same(render(60, 10, aTw, bTw, vx), render(60, 10, aTw, [], [['LAYER_ON', 0]])));
check('velocity crossfade: hard note -> layer B', same(render(60, 127, aTw, bTw, vx), render(60, 127, bTw, [], [['LAYER_ON', 0]])));

// layer voices follow the keys and never stick (stealing / sustain / panic)
{
  const e = new Engine(SR, bank);
  e.loadPatch(patch([['LAYER_ON', 1], ['LAYER_MIX', 0.5], ['VOICES', 4]])); e.loadLayer(patch([['E2_R', 0.3]])); e.snapNow();
  const L = new Float32Array(480), R = new Float32Array(480); let stuckA = 0, stuckB = 0;
  for (let round = 0; round < 3; round++) {
    for (let n = 48; n < 60; n++) { e.noteOn(n + round, 100); e.fill(L, R, 480); }
    e.push({ k: 4, b: true }); e.fill(L, R, 480);
    for (let n = 48; n < 60; n++) { e.noteOff(n + round); e.fill(L, R, 480); }
    e.push({ k: 4, b: false });
    for (let k = 0; k < 1500; k++) e.fill(L, R, 480);
    stuckA += e.status().voices; stuckB += e.layerActive();
  }
  check('no stuck A voices after stealing/sustain', stuckA === 0, `${stuckA}`);
  check('no stuck B voices after stealing/sustain', stuckB === 0, `${stuckB}`);
  for (let n = 60; n < 64; n++) e.noteOn(n, 100); e.fill(L, R, 480);
  e.push({ k: 2 }); for (let k = 0; k < 3000; k++) e.fill(L, R, 480);
  check('panic kills both layers', e.layerActive() === 0 && e.status().voices === 0);
}

// split routing: each keyboard zone can be forced to layer A or B (0 = crossfade)
{
  const sp = [['SPLIT_ON', 1], ['SPLIT_KEY', 60]];
  const run = (note, low, lead, lay) => {
    const e = new Engine(SR, bank); e.setLimiter(false);
    e.loadPatch(patch([...aTw, ...sp, ...lay])); e.loadLayer(patch(bTw)); e.setRoute(low, lead); e.snapNow(); e.noteOn(note, 100);
    const L = new Float32Array(9600), R = new Float32Array(9600); e.fill(L, R, L.length); return L;
  };
  const off = [['LAYER_ON', 0]], mixed = on(0.5), offB = (note) => { const e = new Engine(SR, bank); e.setLimiter(false); e.loadPatch(patch([...bTw, ...sp, ['LAYER_ON', 0]])); e.snapNow(); e.noteOn(note, 100); const L = new Float32Array(9600), R = new Float32Array(9600); e.fill(L, R, L.length); return L; };
  check('split: lower zone -> A only', same(run(48, 1, 2, mixed), run(48, 0, 0, off)));
  check('split: lower zone -> B only', same(run(48, 2, 1, mixed), offB(48)));
  check('split: lead zone -> B only', same(run(72, 1, 2, mixed), offB(72)));
  check('split: lead zone -> A only', same(run(72, 2, 1, mixed), run(72, 0, 0, off)));
  check('split: route 0 follows the crossfade', maxDiff(run(48, 0, 0, mixed), run(48, 1, 1, mixed)) > 0.01);
  check('split off: routing is ignored', same(run(48, 1, 2, [['LAYER_ON', 1], ['LAYER_MIX', 0.5], ['SPLIT_ON', 0]]), run(48, 0, 0, [['LAYER_ON', 1], ['LAYER_MIX', 0.5], ['SPLIT_ON', 0]])));
}

// swap symmetry: lead in A + stab in B must sound like stab in A + lead in B (layer B has its own effects chain)
{
  const { PRESETS } = await import('../saviorsynth_web_v11_presets.js');
  // a dry, sustained lead and a short, wet stab (reverb + delay + chorus): the effects are what swapping used to change
  const base = PRESETS.find((p) => p.n === 'Init Saw');
  const lead = { v: Array.from(base.v) }, stab = { v: Array.from(base.v) };
  for (const [k, x] of [['R_ON', 0], ['DL_ON', 0], ['C_ON', 0]]) lead.v[P[k]] = x;
  for (const [k, x] of [['R_ON', 1], ['R_MIX', 0.5], ['R_SIZE', 0.9], ['DL_ON', 1], ['DL_MIX', 0.4], ['DL_FB', 0.5], ['C_ON', 1], ['C_MIX', 0.5], ['E1_S', 0], ['E1_D', 0.25], ['A_WT', 3], ['F_CUT', 3000]]) stab.v[P[k]] = x;
  const N = 65536, bands = [200, 400, 800, 1600, 3200, 6400, 12800]; // (nothing musical below 200 Hz in this test, so no band for it)
  const fft = (re, im) => { const n = re.length; for (let i = 1, j = 0; i < n; i++) { let b = n >> 1; for (; j & b; b >>= 1) j ^= b; j ^= b; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
    for (let len = 2; len <= n; len <<= 1) { const a = -2 * Math.PI / len; for (let i = 0; i < n; i += len) for (let k = 0; k < len / 2; k++) { const wr = Math.cos(a * k), wi = Math.sin(a * k), u = i + k, v = u + len / 2, xr = re[v] * wr - im[v] * wi, xi = re[v] * wi + im[v] * wr; re[v] = re[u] - xr; im[v] = im[u] - xi; re[u] += xr; im[u] += xi; } } };
  const bandDb = (x) => { const re = Float64Array.from(x.subarray(0, N)), im = new Float64Array(N); for (let i = 0; i < N; i++) re[i] *= 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N); fft(re, im);
    const out = new Array(bands.length).fill(0); for (let k = 1; k < N / 2; k++) { const f = k * SR / N; const b = bands.findIndex((hz) => f < hz); out[b < 0 ? bands.length - 1 : b] += re[k] * re[k] + im[k] * im[k]; } return out.map((e) => 10 * Math.log10(e + 1e-12)); };
  const mk = (a, b, sep) => { const e = new Engine(SR, bank); e.setLayerFx(sep); const pa = Float32Array.from(a.v), pb = Float32Array.from(b.v); pa[P.MASTER] = pb[P.MASTER] = 0.7; pa[P.LAYER_ON] = 1; pa[P.LAYER_MIX] = 0.5; pa[P.LAYER_VEL] = 0;
    e.loadPatch(pa); e.loadLayer(pb); e.snapNow(); e.noteOn(48, 100); e.noteOn(55, 100); const L = new Float32Array(N), R = new Float32Array(N); e.fill(L, R, N); return bandDb(L); };
  const worst = (x, y) => Math.max(...x.map((v, i) => Math.abs(v - y[i])));
  const sepDiff = worst(mk(lead, stab, true), mk(stab, lead, true)), shDiff = worst(mk(lead, stab, false), mk(stab, lead, false));
  check('swap A<->B sounds the same (own effects per layer)', sepDiff < 1.5, `worst band difference ${sepDiff.toFixed(2)} dB`);
  check('shared effects (desktop mode) do NOT swap cleanly', shDiff > sepDiff + 1.5, `${shDiff.toFixed(2)} dB`);
}
// hostile layer input never produces NaN
{
  const e = new Engine(SR, bank); e.loadPatch(patch([['LAYER_ON', 1]])); e.loadLayer([NaN, Infinity, -1e30, 'x', undefined]); e.snapNow(); e.noteOn(60, 100);
  const L = new Float32Array(4800), R = new Float32Array(4800); e.fill(L, R, 4800);
  check('hostile layer values are sanitised', !L.some((x) => !Number.isFinite(x)));
}
if (fails) { console.error(`${fails} failure(s)`); process.exit(1); }
console.log('layer tests OK');
