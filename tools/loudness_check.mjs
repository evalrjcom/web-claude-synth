// Level-match check: re-measures every factory preset WITH its trim applied and verifies they are all equally loud.
// usage: node tools/loudness_check.mjs [maxPresets]   (~2.5 minutes for all 372)
import { WaveBank } from '../saviorsynth_web_v12_wavetable.js';
import { Engine } from '../saviorsynth_web_v12_engine.js';
import { PRESETS } from '../saviorsynth_web_v12_presets.js';
import { PARAM_COUNT, clampParam } from '../saviorsynth_web_v12_params.js';
import { makeProbe, MAX_TRIM_DB, MIN_TRIM_DB, PEAK_CEIL } from '../saviorsynth_web_v12_loudness.js';
import { LOUD_TARGET, LOUD_TRIM_DB } from '../saviorsynth_web_v12_loudnessdata.js';
const SR = 48000, bank = WaveBank.generate(), N = Math.min(PRESETS.length, +(process.argv[2] || PRESETS.length));
let bad = 0; const dev = [], capped = [];
if (LOUD_TRIM_DB.length !== PRESETS.length) { console.log(`FAIL table has ${LOUD_TRIM_DB.length} entries for ${PRESETS.length} presets - rerun tools/make_loudness.mjs`); process.exit(1); }
const step = Math.max(1, Math.floor(PRESETS.length / N));
for (let i = 0; i < PRESETS.length && dev.length < N; i += step) {
  const p = PRESETS[i], patch = Float32Array.from({ length: PARAM_COUNT }, (_, k) => clampParam(k, p.v[k]));
  const pr = makeProbe(Engine, bank, SR, patch, null); pr.e.setTrimDb(LOUD_TRIM_DB[i]); pr.e.trimCur = pr.e.trim; // measure the trimmed output
  while (!pr.step(256));
  const r = pr.result(), d = r.lufs + 0 - LOUD_TARGET, hitCap = LOUD_TRIM_DB[i] >= MAX_TRIM_DB - 0.05 || LOUD_TRIM_DB[i] <= MIN_TRIM_DB + 0.05 || r.peak >= PEAK_CEIL - 0.03;
  if (hitCap) capped.push(`${p.n} (${d.toFixed(1)} LU)`); else { dev.push(d); if (Math.abs(d) > 1.0) { bad++; console.log(`FAIL ${p.n}: ${d.toFixed(2)} LU from target`); } }
  if (r.peak > 1.0) { bad++; console.log(`FAIL ${p.n}: peak ${r.peak.toFixed(2)} over full scale`); }
}
const mean = dev.reduce((a, b) => a + b, 0) / (dev.length || 1), sd = Math.sqrt(dev.reduce((a, b) => a + (b - mean) ** 2, 0) / (dev.length || 1));
console.log(`${dev.length} presets matched: mean ${mean.toFixed(2)} LU, sd ${sd.toFixed(2)} LU, worst ${Math.max(...dev.map(Math.abs)).toFixed(2)} LU; ${capped.length} limited by the gain/peak limits`);
if (capped.length) console.log("limited: " + capped.join("; "));
if (sd > 0.4) { bad++; console.log('FAIL spread too large'); }
console.log(bad ? `${bad} failures` : 'loudness OK'); process.exit(bad ? 1 : 0);
