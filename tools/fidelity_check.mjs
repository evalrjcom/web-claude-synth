// CI regression gate: the JS engine must stay as close to the Rust reference as when the baseline was recorded (+ tolerance).
// usage: node tools/fidelity_check.mjs [tolerance-dB, default 3]
import fs from 'node:fs';
import { makeBank, renderLeft, errDb, WINDOW } from './fidelity_lib.mjs';
const tol = parseFloat(process.argv[2] ?? '3'), dir = new URL('./golden/', import.meta.url).pathname;
const base = JSON.parse(fs.readFileSync(`${dir}baseline.json`, 'utf8')), bank = makeBank(); let fails = 0;
for (const [id, b] of Object.entries(base)) {
  const buf = fs.readFileSync(`${dir}${id}.i16`);
  if (buf.length !== WINDOW * 2) { console.log(`FAIL ${id}: golden file has the wrong size`); fails++; continue; }
  const q = new Int16Array(buf.buffer, buf.byteOffset, WINDOW), ref = Float32Array.from(q, (x) => x / 32767);
  const e = errDb(renderLeft(bank, +id), ref), ok = Number.isFinite(e) && e <= b + tol;
  console.log(`${ok ? 'ok  ' : 'FAIL'} preset ${String(id).padStart(3)}  error ${e.toFixed(1)} dB  (baseline ${b} dB)`); if (!ok) fails++;
}
if (fails) { console.error(`${fails} preset(s) regressed against the Rust reference`); process.exit(1); }
console.log('fidelity OK');
