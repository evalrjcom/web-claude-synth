// Output limiter test: the loudest things a player can do (full master, a 6-note chord at full velocity, layers on) must stay
// under the ceiling without NaN, and the limiter must be doing the work (the same render without it gets louder).
// usage: node tools/limiter_test.mjs
import { WaveBank } from '../saviorsynth_web_v11_wavetable.js';
import { Engine } from '../saviorsynth_web_v11_engine.js';
import { PRESETS } from '../saviorsynth_web_v11_presets.js';
import { P, PARAM_COUNT, clampParam } from '../saviorsynth_web_v11_params.js';
const SR = 48000, bank = WaveBank.generate();
let fails = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) fails++; };
function peak(i, limiter, layered) {
  const v = Float32Array.from({ length: PARAM_COUNT }, (_, k) => clampParam(k, PRESETS[i].v[k]));
  v[P.MASTER] = 1; v[P.LAYER_ON] = layered ? 1 : 0; v[P.LAYER_MIX] = 0.5;
  const e = new Engine(SR, bank); e.setLimiter(limiter); e.loadPatch(v); e.loadLayer(PRESETS[(i + 7) % PRESETS.length].v); e.snapNow();
  for (const n of [36, 43, 48, 52, 55, 60]) e.noteOn(n, 127);
  const L = new Float32Array(24000), R = new Float32Array(24000); e.fill(L, R, L.length);
  let pk = 0; for (let k = 0; k < L.length; k++) { if (!Number.isFinite(L[k]) || !Number.isFinite(R[k])) return NaN; pk = Math.max(pk, Math.abs(L[k]), Math.abs(R[k])); }
  return pk;
}
let worst = 0, worstOff = 0, n = 0;
for (let i = 0; i < PRESETS.length; i += 9) for (const lay of [false, true]) {
  const a = peak(i, true, lay), b = peak(i, false, lay); n++;
  if (!(a <= 0.97)) { fails++; console.log(`FAIL ${PRESETS[i].n}${lay ? ' + layer' : ''}: peak ${a} with the limiter`); }
  worst = Math.max(worst, a); worstOff = Math.max(worstOff, b);
}
check(`${n} loud chords: peak stays under the ceiling`, worst <= 0.97, `worst ${worst.toFixed(3)}`);
check('the limiter is what keeps it there', worstOff > worst + 0.01, `without it ${worstOff.toFixed(3)}`);
console.log(fails ? `${fails} failure(s)` : 'limiter OK'); process.exit(fails ? 1 : 0);
