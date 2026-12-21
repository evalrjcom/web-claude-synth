// Builds tools/golden/*.i16 (mono 16-bit Rust reference renders, 1 s) and baseline.json from a directory of Rust renders (raw f32 stereo, N.f32).
// usage: node tools/make_golden.mjs <dir-with-N.f32>
import fs from 'node:fs';
import { makeBank, renderLeft, renderKey, errDb, GOLDEN_IDS, GOLDEN_LAYERS, layerKey, WINDOW } from './fidelity_lib.mjs';
const dir = process.argv[2]; if (!dir) { console.error('usage: make_golden.mjs <ref-dir>'); process.exit(2); }
const out = new URL('./golden/', import.meta.url).pathname; fs.mkdirSync(out, { recursive: true });
const bank = makeBank(), base = {};
const jobs = [...GOLDEN_IDS.map((i) => [String(i), `${dir}/${i}.f32`]), ...GOLDEN_LAYERS.map((l) => [layerKey(l), `${dir}/layer_${l.join('_')}.f32`])]; // layered refs: `ref layer` mode
for (const [i, file] of jobs) {
  const b = fs.readFileSync(file), f = new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);
  const q = new Int16Array(WINDOW); for (let k = 0; k < WINDOW; k++) q[k] = Math.round(Math.max(-1, Math.min(1, f[2 * k])) * 32767);
  fs.writeFileSync(`${out}${i}.i16`, Buffer.from(q.buffer));
  const ref = Float32Array.from(q, (x) => x / 32767);
  base[i] = +errDb(renderKey(bank, i), ref).toFixed(2);
}
fs.writeFileSync(`${out}baseline.json`, JSON.stringify(base, null, 1) + '\n'); console.log(base);
