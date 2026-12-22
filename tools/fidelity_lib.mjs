// Shared by make_golden.mjs and fidelity_check.mjs: renders a preset with the JS engine exactly like the Rust reference renderer
// (notes [48,55], or [60] for chord/arp presets; held for the whole 1 s window) and returns the left channel.
import { WaveBank } from '../saviorsynth_web_v12_wavetable.js';
import { Engine } from '../saviorsynth_web_v12_engine.js';
import { PRESETS } from '../saviorsynth_web_v12_presets.js';
import { P } from '../saviorsynth_web_v12_params.js';
export const SR = 48000, WINDOW = SR; // 1 second
export const GOLDEN_IDS = [0, 1, 4, 7, 18, 36, 99, 135, 198, 234, 342, 345];
export function makeBank() { return WaveBank.generate(); }
export function renderLeft(bank, i) {
  const p = PRESETS[i], e = new Engine(SR, bank); e.setLimiter(false); // the Rust reference has no limiter (and no 1 ms look-ahead delay)
  e.loadPatch(Array.from(p.v)); e.snapNow();
  const notes = p.v[P.CH_MODE] >= 0.5 || p.v[P.AR_ON] >= 0.5 ? [60] : [48, 55];
  notes.forEach((n) => e.noteOn(n, 100));
  const L = new Float32Array(WINDOW), R = new Float32Array(WINDOW);
  for (let pos = 0; pos < WINDOW; pos += 256) e.fill(L, R, Math.min(256, WINDOW - pos), pos);
  return L;
}
export const errDb = (a, ref) => { let se = 0, sr = 0; for (let k = 0; k < ref.length; k++) { const d = a[k] - ref[k]; se += d * d; sr += ref[k] * ref[k]; } return 10 * Math.log10((se + 1e-30) / (sr + 1e-30)); };

/** Layered render (layer B = preset li, crossfade mix, velocity-crossover flag) of main preset mi, same note logic as the Rust `ref layer` mode. */
export const GOLDEN_LAYERS = [[1, 36, 0.5, 0], [7, 4, 0.3, 0], [36, 135, 0.5, 1], [0, 1, 0.8, 0]];
export const layerKey = ([mi, li, mix, vx]) => `L_${mi}_${li}_${mix}_${vx}`;
export function renderLayerLeft(bank, mi, li, mix, vx) {
  const v = Array.from(PRESETS[mi].v); v[P.LAYER_ON] = 1; v[P.LAYER_MIX] = mix; v[P.LAYER_VEL] = vx;
  const e = new Engine(SR, bank); e.setLayerFx(false); e.setLimiter(false); /* the Rust reference shares one effects chain and has no limiter */ e.loadPatch(v); e.loadLayer(PRESETS[li].v); e.snapNow(); e.noteOn(48, 100); e.noteOn(55, 100);
  const L = new Float32Array(WINDOW), R = new Float32Array(WINDOW);
  for (let pos = 0; pos < WINDOW; pos += 256) e.fill(L, R, Math.min(256, WINDOW - pos), pos);
  return L;
}
export const renderKey = (bank, key) => key.startsWith('L_') ? renderLayerLeft(bank, ...key.slice(2).split('_').map(Number)) : renderLeft(bank, +key);
