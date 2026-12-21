// Headless self-test (Node >= 18): renders factory presets through the real engine and checks for NaN/inf, silence,
// clipping and CPU cost. usage: node tools/selftest.mjs [all|N|name-substring] [seconds]
import { WaveBank } from '../saviorsynth_web_v10_wavetable.js';
import { Engine } from '../saviorsynth_web_v10_engine.js';
import { PRESETS } from '../saviorsynth_web_v10_presets.js';
import { P, PARAM_COUNT } from '../saviorsynth_web_v10_params.js';

const arg = process.argv[2] || 'all', secs = parseFloat(process.argv[3] || '1.5'), SR = 48000;
let t0 = performance.now();
const bank = WaveBank.generate();
console.log(`wavetable bank generated in ${(performance.now() - t0).toFixed(0)} ms`);
const sel = arg === 'all' ? PRESETS : (/^\d+$/.test(arg) ? [PRESETS[+arg]] : PRESETS.filter((p) => p.n.toLowerCase().includes(arg.toLowerCase())));
let bad = 0, totalMs = 0, worst = { x: 0, n: '' };
const rows = [];
for (const p of sel) {
  const e = new Engine(SR, bank);
  e.loadPatch(p.v); e.snapNow();
  const chordy = p.v[P.CH_MODE] >= 0.5 || p.v[P.AR_ON] >= 0.5;
  e.noteOn(chordy ? 60 : 48, 100); if (!chordy) e.noteOn(55, 90);
  const n = Math.floor(SR * secs), L = new Float32Array(n), R = new Float32Array(n);
  const t = performance.now();
  for (let o = 0; o < n; o += 128) { if (o === Math.floor(n * 0.65 / 128) * 128) { e.noteOff(48); e.noteOff(55); e.noteOff(60); } e.fill(L, R, Math.min(128, n - o), o); }
  const ms = performance.now() - t; totalMs += ms;
  let peak = 0, rms = 0, nan = 0;
  for (let i = 0; i < n; i++) { const a = L[i], b = R[i]; if (!Number.isFinite(a) || !Number.isFinite(b)) nan++; else { peak = Math.max(peak, Math.abs(a), Math.abs(b)); rms += a * a + b * b; } }
  rms = Math.sqrt(rms / (2 * n));
  const x = ms / (secs * 1000); if (x > worst.x) worst = { x, n: p.n };
  const problems = [];
  if (nan) problems.push(`${nan} non-finite samples`);
  if (peak < 1e-4) problems.push('silent');
  if (peak > 1.0001) problems.push(`peak ${peak.toFixed(3)}`);
  if (problems.length) { bad++; console.log(`FAIL ${p.c} / ${p.n}: ${problems.join(', ')}`); }
  rows.push({ n: p.n, peak, rms, x });
}
console.log(`${sel.length} presets, ${bad} failures, total render ${(totalMs / 1000).toFixed(1)} s, worst CPU ${(worst.x * 100).toFixed(0)}% of realtime (${worst.n})`);
if (sel.length <= 6) rows.forEach((r) => console.log(`  ${r.n}: peak ${r.peak.toFixed(3)} rms ${r.rms.toFixed(4)} cpu ${(r.x * 100).toFixed(0)}%`));
process.exit(bad ? 1 : 0);
