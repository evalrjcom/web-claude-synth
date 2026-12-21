// Compares the JS engine against renders of the original Rust engine (raw little-endian f32 stereo, interleaved).
// usage: node tools/compare_ref.mjs <dir-with-N.f32> <seconds>
import fs from 'node:fs';
import { WaveBank } from '../saviorsynth_web_v11_wavetable.js';
import { Engine } from '../saviorsynth_web_v11_engine.js';
import { PRESETS } from '../saviorsynth_web_v11_presets.js';
import { P } from '../saviorsynth_web_v11_params.js';
const dir = process.argv[2], secs = parseFloat(process.argv[3] || '2'), SR = 48000;
const bank = WaveBank.generate();
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.f32')).map((f) => parseInt(f)).sort((a, b) => a - b);
const rows = [];
for (const i of files) {
  const p = PRESETS[i];
  const buf = fs.readFileSync(`${dir}/${i}.f32`);
  const ref = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const pv = Array.from(p.v); if (process.env.DRY) for (const k of ['DL_ON','R_ON','C_ON']) pv[P[k]] = 0;
  const e = new Engine(SR, bank); e.setLimiter(false); e.loadPatch(pv); e.snapNow();
  const chordy = p.v[P.CH_MODE] >= 0.5 || p.v[P.AR_ON] >= 0.5;
  const notes = chordy ? [60] : [48, 55];
  notes.forEach((n) => e.noteOn(n, 100));
  const frames = Math.floor(secs * SR), hold = Math.floor(secs * 0.65 * SR);
  const L = new Float32Array(frames), R = new Float32Array(frames);
  let pos = 0, released = false;
  while (pos < frames) {
    const n = Math.min(256, frames - pos);
    if (!released && pos >= hold) { notes.forEach((k) => e.noteOff(k)); released = true; }
    e.fill(L, R, n, pos); pos += n;
  }
  let se = 0, sr = 0, maxd = 0, peakRef = 0;
  for (let k = 0; k < frames; k++) for (const [a, b] of [[L[k], ref[2 * k]], [R[k], ref[2 * k + 1]]]) { const d = a - b; se += d * d; sr += b * b; maxd = Math.max(maxd, Math.abs(d)); peakRef = Math.max(peakRef, Math.abs(b)); }
  const errDb = 10 * Math.log10((se + 1e-30) / (sr + 1e-30));
  rows.push({ i, n: p.n, c: p.c, errDb, maxd, peakRef });
}
rows.sort((a, b) => b.errDb - a.errDb);
const f = (r) => `${String(r.i).padStart(3)} ${r.c.padEnd(13)} ${r.n.padEnd(28)} err ${r.errDb.toFixed(1).padStart(7)} dB  maxdiff ${r.maxd.toExponential(2)}  refpeak ${r.peakRef.toFixed(3)}`;
console.log('worst 15:'); rows.slice(0, 15).forEach((r) => console.log(f(r)));
console.log('best 5:'); rows.slice(-5).forEach((r) => console.log(f(r)));
const bad = rows.filter((r) => r.errDb > -40);
console.log(`${rows.length} presets compared; ${bad.length} above -40 dB relative error; median ${rows[Math.floor(rows.length / 2)].errDb.toFixed(1)} dB`);
