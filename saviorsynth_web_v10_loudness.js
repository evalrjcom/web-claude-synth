// saviorsynth_web_v10_loudness.js -- perceived-loudness measurement used to level-match every preset (web addition).
// Method: ITU-R BS.1770 K-weighting + 400 ms momentary loudness of a fixed probe note, the same for every patch, so all presets
// end up at the same perceived level. The factory table (saviorsynth_web_v10_loudnessdata.js) is generated offline by
// tools/make_loudness.mjs; user / imported / random / layered patches are measured live in the audio worklet.
import { P } from './saviorsynth_web_v10_params.js';

export const PROBE_NOTE = 48;       // C3, velocity 100: one held note then release
export const PROBE_VEL = 100;
export const PROBE_HOLD_S = 1.6;    // note held
export const PROBE_TAIL_S = 0.5;    // release tail
export const MIN_TRIM_DB = -18;     // never cut more than this ...
export const MAX_TRIM_DB = 12;      // ... or boost more than this
export const PEAK_CEIL = 0.92;      // a boost may never push the probe peak above this (the output soft-clips at 0.8+)
export const SILENCE_LUFS = -70;    // below this the patch is treated as silent: no trim

/** Biquad (direct form I, Float64). */
class Biquad {
  constructor(b0, b1, b2, a1, a2) { this.b0 = b0; this.b1 = b1; this.b2 = b2; this.a1 = a1; this.a2 = a2; this.x1 = 0; this.x2 = 0; this.y1 = 0; this.y2 = 0; }
  p(x) { const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2; this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y; return y; }
}
/** K-weighting filter pair for any sample rate (BS.1770-4: high shelf + RLB high-pass). */
function kWeighting(fs) {
  let K = Math.tan(Math.PI * 1681.974450955533 / fs); const Q1 = 0.7071752369554196, Vh = Math.pow(10, 3.999843853973347 / 20), Vb = Math.pow(Vh, 0.4996667741545416);
  let a0 = 1 + K / Q1 + K * K;
  const shelf = new Biquad((Vh + Vb * K / Q1 + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q1 + K * K) / a0, 2 * (K * K - 1) / a0, (1 - K / Q1 + K * K) / a0);
  K = Math.tan(Math.PI * 38.13547087602444 / fs); const Q2 = 0.5003270373238773; a0 = 1 + K / Q2 + K * K;
  const hp = new Biquad(1 / a0, -2 / a0, 1 / a0, 2 * (K * K - 1) / a0, (1 - K / Q2 + K * K) / a0);
  return [shelf, hp];
}

/** Incremental loudness probe: feed it engine output a few samples at a time (step), read result() when done. */
export class LoudnessProbe {
  /** engine: a fresh Engine already holding the patch (and layer); the probe note is played here. */
  constructor(engine, sr) {
    this.e = engine; this.sr = sr;
    this.total = Math.round((PROBE_HOLD_S + PROBE_TAIL_S) * sr); this.holdAt = Math.round(PROBE_HOLD_S * sr);
    this.done = false; this.pos = 0; this.released = false; this.peak = 0;
    this.kL = kWeighting(sr); this.kR = kWeighting(sr);
    this.hop = Math.round(0.1 * sr); this.acc = 0; this.accN = 0; this.blocks = []; // 100 ms mean-square blocks
    this.bufL = new Float32Array(256); this.bufR = new Float32Array(256);
    engine.noteOn(PROBE_NOTE, PROBE_VEL);
  }
  /** Renders up to n (<= 256) samples. Returns true when the probe has finished. */
  step(n) {
    if (this.done) return true;
    n = Math.min(n | 0, 256, this.total - this.pos);
    if (!this.released && this.pos + n > this.holdAt) n = this.holdAt - this.pos || n;
    this.e.fill(this.bufL, this.bufR, n);
    for (let i = 0; i < n; i++) {
      const l = this.bufL[i], r = this.bufR[i];
      const a = Math.abs(l), b = Math.abs(r); if (a > this.peak) this.peak = a; if (b > this.peak) this.peak = b;
      let x = l, y = r;
      x = this.kL[1].p(this.kL[0].p(x)); y = this.kR[1].p(this.kR[0].p(y));
      this.acc += x * x + y * y; // channel-summed energy (BS.1770: unity channel weights for L/R)
      if (++this.accN === this.hop) { this.blocks.push(this.acc / this.hop); this.acc = 0; this.accN = 0; }
    }
    this.pos += n;
    if (!this.released && this.pos >= this.holdAt) { this.released = true; this.e.noteOff(PROBE_NOTE); }
    if (this.pos >= this.total) { this.done = true; }
    return this.done;
  }
  /** { lufs: loudest 400 ms momentary loudness (-Infinity if silent), peak: linear sample peak } */
  result() {
    let best = -Infinity; const b = this.blocks;
    for (let i = 0; i + 4 <= b.length; i++) { const e = (b[i] + b[i + 1] + b[i + 2] + b[i + 3]) / 4; const l = e > 0 ? -0.691 + 10 * Math.log10(e) : -Infinity; if (l > best) best = l; }
    return { lufs: best, peak: this.peak };
  }
}

/** Trim in dB that brings a measurement to `target` LUFS, limited by MIN/MAX and by the peak ceiling. 0 for silent patches. */
export function trimDbFor(lufs, peak, target) {
  if (!Number.isFinite(lufs) || lufs < SILENCE_LUFS) return 0;
  let g = Math.min(MAX_TRIM_DB, Math.max(MIN_TRIM_DB, target - lufs));
  if (peak > 1e-4) g = Math.min(g, 20 * Math.log10(PEAK_CEIL / peak));
  return Number.isFinite(g) ? Math.round(g * 10) / 10 : 0;
}

/** Builds a fresh engine for `patch` (+ optional layer B patch) and returns a ready LoudnessProbe. (patch values are clamped by the engine.) */
export function makeProbe(Engine, bank, sr, patch, layer) {
  const e = new Engine(sr, bank);
  e.loadPatch(patch);
  if (layer && patch[P.LAYER_ON] >= 0.5) e.loadLayer(layer);
  e.snapNow();
  return new LoudnessProbe(e, sr);
}

/** Synchronous measurement (offline tools / tests). */
export function measureNow(Engine, bank, sr, patch, layer) {
  const pr = makeProbe(Engine, bank, sr, patch, layer);
  while (!pr.step(256));
  return pr.result();
}
