// saviorsynth_web_v10_dsp.js -- shared DSP primitives (ports of oversample.rs + helpers of engine.rs / fx.rs).

export const flush = (x) => (Math.abs(x) < 1e-18 ? 0 : x);
export const tanhFast = (x) => { x = x < -3 ? -3 : x > 3 ? 3 : x; return x * (27 + x * x) / (27 + 9 * x * x); };
export const fract = (x) => x - Math.floor(x);
export const noteToHz = (n) => 440 * Math.pow(2, (n - 69) / 12);

/** xorshift32 stored in a plain number (kept as uint32). */
export const xorshift = (x) => { x = (x ^ (x << 13)) >>> 0; x = (x ^ (x >>> 17)) >>> 0; x = (x ^ (x << 5)) >>> 0; return x; };

/** PolyBLEP residual (t = phase 0..1, dt = phase increment). */
export function polyblep(t, dt) {
  if (t < dt) { const x = t / dt; return x + x - x * x - 1; }
  if (t > 1 - dt) { const x = (t - 1) / dt; return x * x + x + x + 1; }
  return 0;
}

// ------------------------------------------------------------------ TPT state-variable filter
export class SvfCoef {
  constructor() { this.a1 = 0; this.a2 = 0; this.a3 = 0; this.k = 0; }
  set(g, k) { const a1 = 1 / (1 + g * (g + k)); this.a1 = a1; this.a2 = g * a1; this.a3 = g * this.a2; this.k = k; return this; }
}
export const F_LOW = 0, F_HIGH = 1, F_BAND = 2, F_NOTCH = 3;
export class Svf {
  constructor() { this.ic1 = 0; this.ic2 = 0; }
  reset() { this.ic1 = 0; this.ic2 = 0; }
  tick(c, x, m) {
    const v3 = x - this.ic2;
    const v1 = c.a1 * this.ic1 + c.a2 * v3;
    const v2 = this.ic2 + c.a2 * this.ic1 + c.a3 * v3;
    this.ic1 = flush(2 * v1 - this.ic1);
    this.ic2 = flush(2 * v2 - this.ic2);
    switch (m) {
      case F_LOW: return v2;
      case F_HIGH: return x - c.k * v1 - v2;
      case F_BAND: return c.k * v1;
      default: return x - c.k * v1;
    }
  }
}

// ------------------------------------------------------------------ half-band decimator / interpolator (oversample.rs)
const MAX_M = 16;
const designCache = new Map();
function design(m) {
  if (designCache.has(m)) return designCache.get(m);
  const c = new Float64Array(MAX_M);
  let sum = 0;
  for (let j = 0; j < m; j++) {
    const n = 2 * j + 1;
    const ideal = (j % 2 === 0 ? 1 : -1) / (Math.PI * n);
    const t = n / (2 * m);
    const w = 0.42 + 0.5 * Math.cos(Math.PI * t) + 0.08 * Math.cos(2 * Math.PI * t);
    c[j] = ideal * w; sum += c[j];
  }
  const scale = 0.25 / sum; // 0.5 + 2*sum(c) must be exactly 1 at DC
  for (let j = 0; j < m; j++) c[j] *= scale;
  designCache.set(m, c);
  return c;
}

export class Dec2 {
  constructor(m) { this.m = Math.min(MAX_M, Math.max(1, m)); this.c = design(this.m); this.h = new Float64Array(128); this.pos = 0; }
  push(a, b) {
    const h = this.h, m = this.m, c = this.c;
    h[this.pos & 127] = a; h[(this.pos + 1) & 127] = b; this.pos = (this.pos + 2) & 127;
    const ctr = this.pos - 2 - 2 * m; // even-aligned centre => integer delay of m output samples
    let acc = 0.5 * h[ctr & 127];
    for (let j = 0; j < m; j++) { const o = 2 * j + 1; acc += c[j] * (h[(ctr - o) & 127] + h[(ctr + o) & 127]); }
    return acc;
  }
}

class Up2 {
  constructor(m) { this.m = Math.min(MAX_M, Math.max(1, m)); this.c = design(this.m); this.h = new Float64Array(64); this.pos = 0; this.o0 = 0; this.o1 = 0; }
  push(x) {
    const h = this.h, m = this.m, c = this.c;
    h[this.pos & 63] = x; this.pos = (this.pos + 1) & 63;
    const k = this.pos - 1 - m; // the input sample the pair is centred on
    let odd = 0;
    for (let j = 0; j < m; j++) odd += c[j] * (h[(k - j) & 63] + h[(k + 1 + j) & 63]);
    this.o0 = h[k & 63]; this.o1 = 2 * odd;
  }
}

/** 4x oversampler wrapper for a nonlinearity: process(x, f). */
export class Over4 {
  static MA = 10; static MB = 6;
  static latency() { return 2 * Over4.MA + Over4.MB; }
  constructor() { this.ua = new Up2(Over4.MA); this.ub = new Up2(Over4.MB); this.db = new Dec2(Over4.MB); this.da = new Dec2(Over4.MA); }
  process(x, f) {
    this.ua.push(x); const a0 = this.ua.o0, a1 = this.ua.o1;
    this.ub.push(a0); const b0 = this.ub.o0, b1 = this.ub.o1;
    this.ub.push(a1); const b2 = this.ub.o0, b3 = this.ub.o1;
    const d0 = this.db.push(f(b0), f(b1));
    const d1 = this.db.push(f(b2), f(b3));
    return this.da.push(d0, d1);
  }
}
