// saviorsynth_web_v12_wavetable.js -- band-limited wavetable bank (port of wavetable.rs).
// 16 factory tables x 32 frames, each frame stored as 10 mip levels (every level halves the harmonic count) so the
// oscillator can pick an alias-free level. Generated once at start-up with an in-house radix-2 FFT.
// Layout of a table: Float32Array( N_FRAMES * N_MIPS * TABLE_SIZE ), index ((frame * N_MIPS) + mip) * TABLE_SIZE + n.

export const TABLE_SIZE = 2048;
export const N_FRAMES = 32;
export const N_MIPS = 10;
export const N_TABLES = 16;
export const N_USER = 16;
const HALF = TABLE_SIZE / 2; // usable harmonics k = 1..1023
const PI = Math.PI;

/** In-place iterative radix-2 FFT. sign = -1 forward, +1 inverse (unnormalised). */
function fft(re, im, sign) {
  const n = re.length;
  let j = 0;
  for (let i = 1; i < n; i++) {
    let bit = n >> 1;
    while (j & bit) { j ^= bit; bit >>= 1; }
    j |= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = sign * 2 * PI / len, wlr = Math.cos(ang), wli = Math.sin(ang), half = len >> 1;
    for (let start = 0; start < n; start += len) {
      let wr = 1, wi = 0;
      for (let k = 0; k < half; k++) {
        const a = start + k, b = a + half;
        const vr = re[b] * wr - im[b] * wi, vi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - vr; im[b] = im[a] - vi;
        re[a] += vr; im[a] += vi;
        const nwr = wr * wlr - wi * wli; wi = wr * wli + wi * wlr; wr = nwr;
      }
    }
  }
}

// A spectrum is {re, im} Float64Arrays of length HALF (index 0 unused). Waveform = Re( sum Z[k] e^{+i k theta} ).
const newSpec = () => ({ re: new Float64Array(HALF), im: new Float64Array(HALF) });
/** Coefficient for a*sin(k*theta + phi). */
const setZ = (s, k, a, phi) => { s.re[k] = a * Math.sin(phi); s.im[k] = -a * Math.cos(phi); };
function lerpSpec(a, b, t) {
  const o = newSpec();
  for (let k = 0; k < HALF; k++) { o.re[k] = a.re[k] * (1 - t) + b.re[k] * t; o.im[k] = a.im[k] * (1 - t) + b.im[k] * t; }
  return o;
}
const sine = () => { const s = newSpec(); setZ(s, 1, 1, 0); return s; };
const saw = () => { const s = newSpec(); for (let k = 1; k < HALF; k++) setZ(s, k, 2 / (PI * k) * (k % 2 === 1 ? 1 : -1), 0); return s; };
const square = () => { const s = newSpec(); for (let k = 1; k < HALF; k += 2) setZ(s, k, 4 / (PI * k), 0); return s; };
const tri = () => {
  const s = newSpec();
  for (let k = 1; k < HALF; k += 2) setZ(s, k, 8 / (PI * PI * k * k) * (Math.floor(k / 2) % 2 === 0 ? 1 : -1), 0);
  return s;
};
/** Pulse = saw(theta) - saw(theta - 2*pi*duty) */
function pulse(duty) {
  const s = saw();
  for (let k = 0; k < HALF; k++) {
    const a = -2 * PI * k * duty, cr = Math.cos(a), ci = Math.sin(a);
    const xr = 1 - cr, xi = -ci; // 1 - e^{ia}
    const r = s.re[k] * xr - s.im[k] * xi, i = s.re[k] * xi + s.im[k] * xr;
    s.re[k] = r; s.im[k] = i;
  }
  return s;
}
function fromTime(x) {
  const re = Float64Array.from(x), im = new Float64Array(TABLE_SIZE);
  fft(re, im, -1);
  const s = newSpec(), sc = 2 / TABLE_SIZE;
  for (let k = 1; k < HALF; k++) { s.re[k] = re[k] * sc; s.im[k] = im[k] * sc; }
  return s;
}
function timeGen(f) {
  const x = new Float64Array(TABLE_SIZE);
  for (let n = 0; n < TABLE_SIZE; n++) x[n] = f(2 * PI * n / TABLE_SIZE);
  return fromTime(x);
}
function applyEnv(s, env) {
  const o = newSpec();
  for (let k = 0; k < HALF; k++) { const e = env(k); o.re[k] = s.re[k] * e; o.im[k] = s.im[k] * e; }
  return o;
}
function rotatePhase(s, phases) {
  const o = newSpec();
  for (let k = 0; k < HALF; k++) {
    const c = Math.cos(phases[k]), sn = Math.sin(phases[k]);
    o.re[k] = s.re[k] * c - s.im[k] * sn; o.im[k] = s.re[k] * sn + s.im[k] * c;
  }
  return o;
}

/** 64-bit LCG as in the Rust source (BigInt: only used a few thousand times at start-up). */
class Lcg {
  constructor(seed) { this.s = BigInt(seed); }
  next() {
    this.s = (this.s * 6364136223846793005n + 1442695040888963407n) & 0xFFFFFFFFFFFFFFFFn;
    return Number(this.s >> 33n) / 2147483648; // / 2^31
  }
}

function formants(k, f0, set) {
  const fk = k * f0;
  let e = 0.015;
  for (const [fc, bw, g] of set) { const d = (fk - fc) / bw; e += g * Math.exp(-0.5 * d * d); }
  return e;
}
function lerpSet(a, b, t) { return a.map((x, i) => [x[0] + (b[i][0] - x[0]) * t, x[1] + (b[i][1] - x[1]) * t, x[2] + (b[i][2] - x[2]) * t]); }

const VOWELS = [
  [[800, 90, 1.0], [1150, 110, 0.6], [2900, 160, 0.25]], // a
  [[400, 70, 1.0], [1600, 110, 0.5], [2700, 160, 0.25]], // e
  [[350, 60, 1.0], [1700, 110, 0.5], [2700, 160, 0.3]],  // i
  [[450, 70, 1.0], [800, 90, 0.6], [2830, 160, 0.2]],    // o
  [[325, 60, 1.0], [700, 90, 0.5], [2530, 160, 0.15]],   // u
];
const CHOIR = [
  [[850, 110, 1.0], [1220, 120, 0.6], [2810, 200, 0.3]],
  [[610, 100, 1.0], [1900, 140, 0.5], [2850, 200, 0.3]],
  [[500, 90, 1.0], [1000, 120, 0.6], [2800, 200, 0.2]],
  [[350, 80, 1.0], [800, 100, 0.5], [2900, 200, 0.2]],
  [[310, 70, 1.0], [2200, 150, 0.45], [3000, 220, 0.25]],
];
const fract = (x) => x - Math.floor(x);

/** Harmonic spectrum of frame fi (0..N_FRAMES) of table t. */
function frameSpectrum(t, fi) {
  const f = fi / (N_FRAMES - 1);
  switch (t) {
    case 0: { // sine -> tri -> saw -> square -> narrow pulse
      const set = [sine(), tri(), saw(), square(), pulse(0.2)];
      const p = f * 4, i = Math.min(Math.floor(p), 3);
      return lerpSpec(set[i], set[i + 1], p - i);
    }
    case 1: return lerpSpec(saw(), square(), f);
    case 2: return pulse(0.5 - 0.46 * f);
    case 3: { const nh = 1 + 79 * f; return applyEnv(saw(), (k) => Math.min(1, Math.max(0, nh - k + 1))); }
    case 4: {
      const p = f * 4, i = Math.min(Math.floor(p), 3);
      const set = lerpSet(VOWELS[i], VOWELS[i + 1], p - i);
      return applyEnv(saw(), (k) => formants(k, 130, set) * 3);
    }
    case 5: return timeGen((th) => Math.sin(th + (0.1 + 7 * f) * Math.sin(3 * th)));
    case 6: { // organ drawbars sweeping through registrations
      const s = newSpec();
      [1, 2, 3, 4, 5, 6, 8].forEach((h, j) => {
        const w = h === 1 ? 1 : 0.5 + 0.5 * Math.sin(2 * PI * (f * 1.5 + j * 0.37));
        setZ(s, h, w * 0.8, 0);
      });
      return s;
    }
    case 7: { const kn = 3 + 30 * f; return applyEnv(square(), (k) => 1 - 0.95 * Math.exp(-Math.pow((k - kn) / 2.5, 2))); }
    case 8: { // choir: female vowel formants, slightly randomised phases
      const p = f * 4, i = Math.min(Math.floor(p), 3);
      const set = lerpSet(CHOIR[i], CHOIR[i + 1], p - i);
      const rng = new Lcg(777);
      const phases = new Float64Array(HALF);
      for (let k = 0; k < HALF; k++) phases[k] = (rng.next() - 0.5) * 0.9;
      return rotatePhase(applyEnv(saw(), (k) => formants(k, 250, set) * 3), phases);
    }
    case 9: { const d = f * 0.25 + 0.01; return applyEnv(saw(), (k) => 0.5 + 0.5 * Math.cos(2 * PI * k * d)); }
    case 10: return timeGen((th) => Math.sin(th + (0.2 + 9 * f) * Math.sin(5 * th + 0.6 * Math.sin(th))));
    case 11: { // rough noise: morphing between random-phase spectra
      const anchors = 4, p = f * (anchors - 1), i = Math.min(Math.floor(p), anchors - 2);
      const mk = (seed) => { const r = new Lcg(seed), s = newSpec(); for (let k = 1; k < HALF; k++) setZ(s, k, 1 / Math.pow(k, 0.55), r.next() * 2 * PI); return s; };
      return lerpSpec(mk(11 + i * 7), mk(11 + (i + 1) * 7), p - i);
    }
    case 12: return timeGen((th) => { const i = 0.2 + 2.8 * f; return Math.sin(th + i * Math.sin(th)) + 0.25 * i * Math.sin(14 * th); });
    case 13: { const kc = 2 + 12 * f; return applyEnv(saw(), (k) => 1 + 3 * Math.exp(-0.5 * Math.pow((k - kc) / 1.6, 2))); }
    case 14: { const r = 1 + 7 * f; return timeGen((th) => { const p = fract(th / (2 * PI) * r); return 2 * p - 1; }); }
    case 15: {
      const set = [[250 + 650 * f, 70, 1.0], [900 + 1300 * f, 130, 0.7], [2400, 250, 0.2]];
      return applyEnv(pulse(0.38), (k) => formants(k, 55, set) * 2.5);
    }
    default: return sine();
  }
}

// scratch buffers reused by fillFrame
const _re = new Float64Array(TABLE_SIZE), _im = new Float64Array(TABLE_SIZE);

/** Renders one frame's spectrum into all (or the first `mips`) mip levels of `data` (peak-normalised at mip 0, tapered near each band edge). */
function fillFrame(data, fi, spec, mips = N_MIPS) {
  let scale = 1;
  for (let mip = 0; mip < mips; mip++) {
    const maxh = Math.min(Math.max(HALF >> mip, 2), HALF - 1);
    _re.fill(0); _im.fill(0);
    const lo = maxh * 0.75;
    for (let k = 1; k < HALF; k++) {
      if (k > maxh) break;
      const w = k <= lo ? 1 : 0.5 + 0.5 * Math.cos(PI * (k - lo) / (maxh - lo));
      _re[k] = spec.re[k] * w; _im[k] = spec.im[k] * w;
    }
    fft(_re, _im, 1);
    if (mip === 0) {
      let peak = 0;
      for (let n = 0; n < TABLE_SIZE; n++) { const a = Math.abs(_re[n]); if (a > peak) peak = a; }
      scale = peak > 1e-9 ? 0.95 / peak : 1;
    }
    const base = (fi * mips + mip) * TABLE_SIZE;
    for (let n = 0; n < TABLE_SIZE; n++) data[base + n] = _re[n] * scale;
  }
}

/** Resample one cycle to TABLE_SIZE and remove DC (user audio). */
function normaliseCycle(src) {
  const n = Math.max(1, src.length), out = new Float32Array(TABLE_SIZE);
  for (let i = 0; i < TABLE_SIZE; i++) {
    const x = i * n / TABLE_SIZE, i0 = Math.min(Math.floor(x), n - 1), i1 = (i0 + 1) % n, fr = x - i0;
    let a = src[i0] || 0, b = src[i1] || 0;
    if (!Number.isFinite(a)) a = 0; if (!Number.isFinite(b)) b = 0;
    out[i] = a + (b - a) * fr;
  }
  let mean = 0; for (let i = 0; i < TABLE_SIZE; i++) mean += out[i]; mean /= TABLE_SIZE;
  for (let i = 0; i < TABLE_SIZE; i++) out[i] -= mean;
  return out;
}

/** A wavetable built from user audio. Same memory layout as a factory table. `frames` = array of Float32Array single cycles. */
export function userTableFromFrames(frames) {
  const cyc = frames.filter((f) => f && f.length >= 2).map(normaliseCycle);
  if (!cyc.length) return null;
  const data = new Float32Array(N_FRAMES * N_MIPS * TABLE_SIZE);
  const re = new Float64Array(TABLE_SIZE), im = new Float64Array(TABLE_SIZE);
  for (let fi = 0; fi < N_FRAMES; fi++) {
    const pos = cyc.length === 1 ? 0 : fi * (cyc.length - 1) / (N_FRAMES - 1);
    const a = Math.min(Math.floor(pos), cyc.length - 1), b = Math.min(a + 1, cyc.length - 1), t = pos - a;
    for (let n = 0; n < TABLE_SIZE; n++) { re[n] = cyc[a][n] * (1 - t) + cyc[b][n] * t; im[n] = 0; }
    fft(re, im, -1);
    const spec = newSpec();
    for (let k = 1; k < HALF; k++) { spec.re[k] = re[k] * 2 / TABLE_SIZE; spec.im[k] = im[k] * 2 / TABLE_SIZE; }
    fillFrame(data, fi, spec);
  }
  return data;
}

export class WaveBank {
  /** mips = N_MIPS for the audio engine; 1 for UI previews (only the full-bandwidth level is needed). */
  constructor(mips = N_MIPS) { this.mips = mips; this.tables = []; }
  static generate(mips = N_MIPS, onProgress = null) {
    const b = new WaveBank(mips);
    for (let t = 0; t < N_TABLES; t++) {
      const data = new Float32Array(N_FRAMES * mips * TABLE_SIZE);
      for (let fi = 0; fi < N_FRAMES; fi++) fillFrame(data, fi, frameSpectrum(t, fi), mips);
      b.tables.push(data);
      if (onProgress) onProgress((t + 1) / N_TABLES);
    }
    return b;
  }
  /** Offset into tables[t] of the given frame / mip. */
  static offset(frame, mip, mips = N_MIPS) { return ((Math.min(frame, N_FRAMES - 1) * mips) + Math.min(mip, mips - 1)) * TABLE_SIZE; }
  /** Mip level that is alias-free for a highest partial frequency `freq`. */
  static mipFor(freq, sr) {
    const maxh = 0.5 * sr / Math.max(freq, 1);
    if (maxh >= HALF) return 0;
    return Math.min(Math.ceil(Math.max(Math.log2(HALF / maxh), 0)), N_MIPS - 1);
  }
}

/** Interpolated mip-0 preview of a table (`data`, layout with `mips` levels) at position pos 0..1 into `out`. */
export function previewTable(data, mips, pos, out) {
  const fp = Math.min(1, Math.max(0, pos)) * (N_FRAMES - 1), f0 = Math.floor(fp), f1 = Math.min(f0 + 1, N_FRAMES - 1), ff = fp - f0;
  const o0 = WaveBank.offset(f0, 0, mips), o1 = WaveBank.offset(f1, 0, mips), n = out.length;
  for (let i = 0; i < n; i++) {
    const idx = Math.min(Math.floor(i * TABLE_SIZE / Math.max(n, 1)), TABLE_SIZE - 1);
    out[i] = data[o0 + idx] * (1 - ff) + data[o1 + idx] * ff;
  }
}
