// Fuzz test: random (and hostile) notes, params, layer patches, split routing, sustain, panic and loop/drum events.
// Fails on a thrown exception, any non-finite / absurdly loud sample, or voices that never die after a panic.
// usage: node tools/fuzz_test.mjs [iterations=40] [seed=1]
import { WaveBank } from '../saviorsynth_web_v10_wavetable.js';
import { Engine, EV } from '../saviorsynth_web_v10_engine.js';
import { PARAM_COUNT } from '../saviorsynth_web_v10_params.js';
const ITER = +(process.argv[2] || 40), SEED0 = +(process.argv[3] || 1);
const bank = WaveBank.generate();
let fails = 0;
const hostile = [NaN, Infinity, -Infinity, 1e30, -1e30, 0, -1, 1, 0.5, undefined, null, '7', {}, 1e-30];
for (let it = 0; it < ITER; it++) {
  let s = (SEED0 * 7919 + it * 104729) >>> 0;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  const ri = (n) => Math.floor(rnd() * n);
  const e = new Engine(48000, bank);
  const L = new Float32Array(480), R = new Float32Array(480);
  let bad = '';
  try {
    for (let step = 0; step < 220 && !bad; step++) {
      const r = rnd();
      if (r < 0.30) e.noteOn(ri(140) - 5, ri(140) - 5);
      else if (r < 0.45) e.noteOff(ri(140) - 5);
      else if (r < 0.62) e.setParam(ri(PARAM_COUNT + 4) - 2, rnd() < 0.2 ? hostile[ri(hostile.length)] : (rnd() - 0.3) * 200);
      else if (r < 0.68) e.loadLayer(Array.from({ length: PARAM_COUNT }, () => (rnd() < 0.1 ? hostile[ri(hostile.length)] : (rnd() - 0.4) * 300)));
      else if (r < 0.70) e.resetLayer();
      else if (r < 0.75) e.setRoute(ri(5) - 1, ri(5) - 1);
      else if (r < 0.78) e.push({ k: EV.Sustain, b: rnd() < 0.5 });
      else if (r < 0.80) e.push({ k: EV.AllOff });
      else if (r < 0.82) e.push({ k: EV.SoundChange });
      else if (r < 0.85) e.push({ k: EV.Loop, c: ri(6) });
      else if (r < 0.88) e.push({ k: EV.Drum, t: ri(12), v: ri(200) - 20 });
      else if (r < 0.90) { e.setBend(hostile[ri(hostile.length)]); e.setMod(hostile[ri(hostile.length)]); }
      else if (r < 0.93) e.snapNow();
      for (let b = 0, n = 1 + ri(4); b < n; b++) {
        e.fill(L, R, 480);
        for (let i = 0; i < 480; i++) if (!Number.isFinite(L[i]) || !Number.isFinite(R[i]) || Math.abs(L[i]) > 8 || Math.abs(R[i]) > 8) { bad = `bad sample ${L[i]},${R[i]} at step ${step}`; break; }
        if (bad) break;
      }
    }
    if (!bad) { // panic must always silence both layers
      e.push({ k: EV.AllOff }); e.push({ k: EV.Sustain, b: false });
      for (let k = 0; k < 4000; k++) e.fill(L, R, 480);
      const st = e.status();
      if (st.voices !== 0 || e.layerActive() !== 0) bad = `stuck voices after panic: A=${st.voices} B=${e.layerActive()}`;
    }
  } catch (err) { bad = `exception: ${err && err.stack || err}`; }
  if (bad) { fails++; console.log(`FAIL iteration ${it} (seed ${SEED0}): ${bad}`); }
}
console.log(fails ? `${fails} of ${ITER} fuzz iterations failed` : `fuzz OK (${ITER} iterations, seed ${SEED0})`);
process.exit(fails ? 1 : 0);
