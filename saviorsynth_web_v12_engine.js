// saviorsynth_web_v12_engine.js -- real-time synthesis engine (port of engine.rs).
// 16-voice polyphony, two wavetable oscillators with unison + warp + FM/feedback, sub + noise + texture, SVF / ladder
// filters, 3 envelopes, 4 LFOs, 8-slot mod matrix, chord / arp stage, FX chain, drum machine and looper.
// Pure JS with no DOM / Web Audio dependency: runs inside the AudioWorklet and in Node (headless self-test).
import { P, PARAMS, PARAM_COUNT, OSC, ENV, LFO, MODS, MD, SYNC_BEATS, clampParam, isDiscrete, defaultPatch } from './saviorsynth_web_v12_params.js';
import { WaveBank, N_FRAMES, N_TABLES, N_USER, N_MIPS, TABLE_SIZE } from './saviorsynth_web_v12_wavetable.js';
import { flush, tanhFast, xorshift, polyblep, noteToHz, Svf, SvfCoef, Dec2, F_LOW, F_HIGH, F_BAND, F_NOTCH } from './saviorsynth_web_v12_dsp.js';
import { Fx } from './saviorsynth_web_v12_fx.js';
import { Drums } from './saviorsynth_web_v12_drums.js';
import { Looper, LState } from './saviorsynth_web_v12_looper.js';
import { Performer } from './saviorsynth_web_v12_perform.js';

export const BLOCK = 16;
export const MAX_VOICES = 16;
export const SCOPE_LEN = 1024;
const MAX_UNI = 7;
const SMOOTH = 0.18;
const PI = Math.PI;
const SQRT2 = Math.SQRT2;
const fract = (x) => x - Math.floor(x);

// ---------------------------------------------------------------- envelope
const ST_IDLE = 0, ST_ATTACK = 1, ST_HOLD = 2, ST_DECAY = 3, ST_SUSTAIN = 4, ST_RELEASE = 5;

class EnvCoef {
  constructor() { this.a_inc = 0; this.h_samples = 0; this.d_coef = 0; this.sus = 0; this.r_coef = 0; }
  set(s, e, sr) {
    const a = Math.max(s[e.a], 0.0005), h = s[e.h], d = Math.max(s[e.d], 0.005), r = Math.max(s[e.r], 0.005);
    this.a_inc = 1 / (a * sr);
    this.h_samples = h > 0.0006 ? h * sr : 0;
    this.d_coef = Math.exp(-6.9078 / (d * sr));
    this.sus = s[e.s];
    this.r_coef = Math.exp(-6.9078 / (r * sr));
  }
}
class Env {
  constructor() { this.stage = ST_IDLE; this.level = 0; this.hold = 0; }
  gateOn() { this.stage = ST_ATTACK; this.hold = 0; }
  gateOff() { if (this.stage !== ST_IDLE) this.stage = ST_RELEASE; }
  tick(c) {
    switch (this.stage) {
      case ST_IDLE: this.level = 0; break;
      case ST_ATTACK:
        this.level += c.a_inc;
        if (this.level >= 1) { this.level = 1; this.hold = 0; this.stage = c.h_samples > 0 ? ST_HOLD : ST_DECAY; }
        break;
      case ST_HOLD: this.hold += 1; if (this.hold >= c.h_samples) this.stage = ST_DECAY; break;
      case ST_DECAY:
        this.level = c.sus + (this.level - c.sus) * c.d_coef;
        if (Math.abs(this.level - c.sus) < 1e-5) { this.level = c.sus; this.stage = ST_SUSTAIN; }
        break;
      case ST_SUSTAIN: this.level = c.sus; break;
      default:
        this.level *= c.r_coef;
        if (this.level < 1e-5) { this.level = 0; this.stage = ST_IDLE; }
    }
    return this.level;
  }
}

// ---------------------------------------------------------------- helpers
const rndBipolar = (v) => { v.rng = xorshift(v.rng); return (v.rng >>> 8) / 8388608 - 1; };
const rndUnit = (v) => { v.rng = xorshift(v.rng); return (v.rng >>> 8) / 16777216; };

function warpPhase(p, mode, amt, other) {
  switch (mode) {
    case 1: return fract(p * (1 + amt * 7));
    case 2: return Math.pow(p, 1 + amt * 3);
    case 3: return 1 - Math.pow(1 - p, 1 + amt * 3);
    case 4: { const w = Math.max(0.5 - 0.47 * amt, 0.03); return p < w ? p / w * 0.5 : 0.5 + (p - w) / (1 - w) * 0.5; }
    case 5: { const m = p < 0.5 ? 2 * p : 2 - 2 * p; return p + (m - p) * amt; }
    case 6: { const n = 2 + (1 - amt) * (1 - amt) * 254; return Math.floor(p * n) / n; }
    case 7: { const x = p + other * amt * 0.5; return x - Math.floor(x); }
    default: return p;
  }
}
function lfoShape(shape, ph, cur, next) {
  switch (shape) {
    case 0: return Math.sin(2 * PI * ph);
    case 1: return 1 - 4 * Math.abs(ph - 0.5);
    case 2: return 2 * ph - 1;
    case 3: return 1 - 2 * ph;
    case 4: return ph < 0.5 ? 1 : -1;
    case 5: { const t = 0.5 - 0.5 * Math.cos(PI * ph); return cur + (next - cur) * t; }
    default: return cur;
  }
}
function lfoRate(s, i, bpm) {
  const sync = Math.min(s[LFO[i].sync] | 0, 11);
  return sync > 0 ? bpm / 60 / SYNC_BEATS[sync] : s[LFO[i].rate];
}
const clamp = (x, lo, hi) => (x < lo ? lo : x > hi ? hi : x);

// ---------------------------------------------------------------- oscillator run (per voice, per block)
class UniInfo {
  constructor() { this.n = 0; this.inc_mul = new Float64Array(MAX_UNI); this.wl = new Float64Array(MAX_UNI); this.wr = new Float64Array(MAX_UNI); this.wm = new Float64Array(MAX_UNI); }
}
class OscRun {
  constructor() {
    this.on = false; this.d0 = null; this.o0 = 0; this.d1 = null; this.o1 = 0; this.ff = 0; this.inc = 0;
    this.uni = new UniInfo(); this.mode = 0; this.amt = 0; this.fmin = 0; this.fb = 0;
    this.l = 0; this.r = 0; this.m = 0;
  }
  /** One sample for a single (non-oversampled) pass; results in this.l / this.r / this.m. */
  sampleWith(ph, other, own, incScale) {
    let l = 0, r = 0, m = 0;
    const ff = this.ff, pm = other * this.fmin + own * this.fb;
    const d0 = this.d0, o0 = this.o0, d1 = this.d1, o1 = this.o1, mode = this.mode, amt = this.amt, uni = this.uni;
    const inc = this.inc * incScale;
    for (let u = 0; u < uni.n; u++) {
      let p = ph[u] + inc * uni.inc_mul[u];
      p -= Math.floor(p);
      ph[u] = p;
      let wp = warpPhase(p, mode, amt, other);
      if (pm !== 0) { const q = wp + pm; wp = q - Math.floor(q); }
      const x = wp * TABLE_SIZE, i = x | 0, fr = x - i;
      const i0 = i & (TABLE_SIZE - 1), i1 = (i + 1) & (TABLE_SIZE - 1);
      const a = d0[o0 + i0] + (d0[o0 + i1] - d0[o0 + i0]) * fr;
      const b = d1[o1 + i0] + (d1[o1 + i1] - d1[o1 + i0]) * fr;
      let sv = a + (b - a) * ff;
      if (mode === 8) sv *= 1 - amt + amt * (0.5 + 0.5 * other);
      else if (mode === 9) sv *= 1 - amt + amt * other;
      l += sv * uni.wl[u]; r += sv * uni.wr[u]; m += sv * uni.wm[u];
    }
    this.l = l; this.r = r; this.m = m;
  }
  /** Warp / FM modes create harmonics beyond what the band-limited tables hold, so they run at 2x and are decimated. */
  sampleOs(ph, other, own, dec) {
    if (!this.on) { this.l = 0; this.r = 0; this.m = 0; return; }
    if (this.mode === 0 && this.fmin === 0 && this.fb === 0) { this.sampleWith(ph, other, own, 1); return; }
    this.sampleWith(ph, other, own, 0.5);
    const al = this.l, ar = this.r, am = this.m;
    this.sampleWith(ph, other, own, 0.5);
    this.l = dec[0].push(al, this.l); this.r = dec[1].push(ar, this.r); this.m = dec[2].push(am, this.m);
  }
}

// scratch shared by all voices (voices render one after another)
const RUNS = [new OscRun(), new OscRun()];
const D = new Float64Array(MD.COUNT);
const SRCS = new Float64Array(11);
const CO1 = new SvfCoef(), CO2 = new SvfCoef(), COTX = new SvfCoef();
const LFOV = new Float64Array(4);

// ---------------------------------------------------------------- voice
class Voice {
  constructor(seed) {
    this.active = false; this.gate = false; this.sustained = false; this.note = 60; this.vel = 1; this.age = 0;
    this.gmul = 1; this.lead = false; this.pitch = 60; this.ghost = false; // ghost: layer A's envelope has ended but layer B is still sounding on this key - a silent placeholder that keeps the slot
    this.env = [new Env(), new Env(), new Env()];
    this.lfo_ph = new Float64Array(4); this.lfo_last = new Float64Array(4); this.lfo_cur = new Float64Array(4); this.lfo_next = new Float64Array(4);
    this.t_since = 0; this.rnd = 0; this.rng = (seed | 1) >>> 0;
    this.ph = [new Float64Array(MAX_UNI), new Float64Array(MAX_UNI)];
    this.sub_ph = 0; this.other = [0, 0];
    this.txf = new Svf(); this.tx_lp = 0; this.tx_hold = 0; this.tx_ph = 0;
    this.fbs = [[0, 0], [0, 0]];
    this.flt = [[new Svf(), new Svf()], [new Svf(), new Svf()]];
    this.lad = [new Float64Array(4), new Float64Array(4)];
    this.dec = [0, 1].map(() => [new Dec2(8), new Dec2(8), new Dec2(8)]);
    this.pink = new Float64Array(7); this.brown = 0;
  }
  start(note, vel, startPitch, s, age) {
    const wasIdle = !this.active;
    this.ghost = false; this.active = true; this.gate = true; this.sustained = false;
    this.note = note; this.vel = vel / 127; this.age = age; this.pitch = startPitch;
    for (const e of this.env) { e.gateOn(); if (wasIdle) e.level = 0; }
    this.t_since = 0;
    this.rnd = rndBipolar(this);
    for (let i = 0; i < 4; i++) { this.lfo_ph[i] = 0; this.lfo_last[i] = 0; this.lfo_cur[i] = rndBipolar(this); this.lfo_next[i] = rndBipolar(this); }
    for (let o = 0; o < 2; o++) {
      const p = OSC[o], base = s[p.phase], rnd = s[p.rand];
      for (let u = 0; u < MAX_UNI; u++) this.ph[o][u] = fract(base + rnd * rndUnit(this));
    }
    this.sub_ph = 0;
    if (wasIdle) { for (const ch of this.flt) for (const f of ch) f.reset(); this.other[0] = 0; this.other[1] = 0; }
  }
  release() { this.gate = false; for (const e of this.env) e.gateOff(); }

  /** Renders BLOCK samples and ADDS them into (ol, or). */
  render(c, ol, or) {
    const s = c.snap, sr = c.sr, invSr = c.invSr;
    this.pitch += (this.note - this.pitch) * c.glideK;
    const blockT = BLOCK * invSr;
    this.t_since += blockT;
    let e2 = 0, e3 = 0;
    for (let i = 0; i < BLOCK; i++) { e2 = this.env[1].tick(c.ecoef[1]); e3 = this.env[2].tick(c.ecoef[2]); }

    for (let i = 0; i < 4; i++) { // LFOs
      const rate = lfoRate(s, i, c.bpm);
      let ph;
      if (s[LFO[i].trig] >= 0.5) { let p = this.lfo_ph[i] + rate * blockT; p -= Math.floor(p); this.lfo_ph[i] = p; ph = p; }
      else ph = c.globLfo[i];
      if (ph < this.lfo_last[i]) { this.lfo_cur[i] = this.lfo_next[i]; this.lfo_next[i] = rndBipolar(this); }
      this.lfo_last[i] = ph;
      const fade = s[LFO[i].fade];
      const g = fade > 0.001 ? Math.min(this.t_since / fade, 1) : 1;
      LFOV[i] = lfoShape(s[LFO[i].shape] | 0, ph, this.lfo_cur[i], this.lfo_next[i]) * g;
    }
    const key = clamp((this.note - 60) / 60, -1, 1);
    SRCS[0] = 0; SRCS[1] = e2; SRCS[2] = e3; SRCS[3] = LFOV[0]; SRCS[4] = LFOV[1]; SRCS[5] = LFOV[2]; SRCS[6] = LFOV[3];
    SRCS[7] = this.vel; SRCS[8] = key; SRCS[9] = c.modwheel; SRCS[10] = this.rnd;

    D.fill(0); // modulation matrix
    for (let k = 0; k < 8; k++) {
      const m = MODS[k], src = s[m.src] | 0, dst = s[m.dst] | 0;
      if (src !== 0 && dst !== 0) D[dst] += SRCS[Math.min(src, 10)] * s[m.amt];
    }

    // ---------------- oscillator setup
    const mdPos = [MD.A_POS, MD.B_POS], mdWarp = [MD.A_WARP, MD.B_WARP], mdPitch = [MD.A_PITCH, MD.B_PITCH], mdLevel = [MD.A_LEVEL, MD.B_LEVEL];
    for (let o = 0; o < 2; o++) {
      const p = OSC[o], run = RUNS[o];
      run.on = false;
      if (s[p.on] < 0.5) continue;
      const semis = this.pitch + s[p.oct] * 12 + s[p.semi] + s[p.fine] * 0.01 + c.bend + D[mdPitch[o]] * 12;
      const base = clamp(noteToHz(semis), 1, 20000);
      const n = clamp(s[p.uni] | 0, 1, MAX_UNI);
      const det = clamp(s[p.det] + D[MD.DETUNE], 0, 1);
      const detCents = 100 * det * Math.sqrt(det);
      const wmode = Math.min(s[p.wmode] | 0, 9);
      const wamt = clamp(s[p.warp] + D[mdWarp[o]], 0, 1);
      const pos = clamp(s[p.pos] + D[mdPos[o]], 0, 1);
      const fp = pos * (N_FRAMES - 1);
      let f0, f1, ff;
      const mm = Math.min(s[p.morph] | 0, 2);
      if (mm === 2) { f0 = f1 = Math.min(Math.floor(fp + 0.5), N_FRAMES - 1); ff = 0; } // Stepped: nearest frame
      else { f0 = Math.floor(fp); f1 = Math.min(f0 + 1, N_FRAMES - 1); const t = fp - f0; ff = mm === 1 ? t * t * (3 - 2 * t) : t; }
      const top = base * Math.pow(2, detCents / 1200) * (wmode === 1 ? 1 + wamt * 7 : 1);
      const mip = WaveBank.mipFor(top, sr);
      const wt = s[p.wt] | 0;
      const level = clamp(s[p.level] + D[mdLevel[o]], 0, 1);
      const blend = s[p.blend], spread = s[p.spread], pan = clamp(s[p.pan] + D[MD.PAN], -1, 1);
      const uni = run.uni; uni.n = n;
      let sum2 = 0; const raw = c.rawScratch;
      for (let u = 0; u < n; u++) {
        const off = n === 1 ? 0 : 2 * u / (n - 1) - 1;
        uni.inc_mul[u] = Math.pow(2, off * detCents / 1200);
        raw[u] = n === 1 ? 1 : 0.08 + blend * Math.abs(off) + (1 - blend) * (1 - Math.abs(off));
        sum2 += raw[u] * raw[u];
      }
      const norm = 1 / Math.max(Math.sqrt(sum2), 1e-6);
      for (let u = 0; u < n; u++) {
        const off = n === 1 ? 0 : 2 * u / (n - 1) - 1, w = raw[u] * norm;
        const pp = clamp(off * spread + pan, -1, 1), ang = (pp + 1) * PI * 0.25;
        uni.wm[u] = w; uni.wl[u] = w * level * Math.cos(ang) * SQRT2; uni.wr[u] = w * level * Math.sin(ang) * SQRT2;
      }
      c.tableRef(wt, f0, mip, run, 0); c.tableRef(wt, f1, mip, run, 1);
      run.on = true; run.ff = ff; run.inc = base * invSr; run.mode = wmode; run.amt = wamt;
      run.fmin = clamp(s[p.fmin] * 1.5, 0, 1.5); run.fb = clamp(s[p.fb] * 0.5, 0, 0.5);
    }

    // sub + noise + texture setup
    const subOn = s[P.SUB_ON] >= 0.5;
    const subInc = clamp(noteToHz(this.pitch + c.bend + s[P.SUB_OCT] * 12), 1, 5000) * invSr;
    const subLevel = subOn ? clamp(s[P.SUB_LEVEL] + D[MD.SUB], 0, 1) : 0;
    const subShape = s[P.SUB_SHAPE] | 0;
    const noiseLevel = s[P.NOISE_ON] >= 0.5 ? clamp(s[P.NOISE_LEVEL] + D[MD.NOISE], 0, 1) : 0;
    const noiseType = s[P.NOISE_TYPE] | 0;
    const texLevel = s[P.TEX_ON] >= 0.5 ? clamp(s[P.TEX_LEVEL], 0, 1) : 0;
    const texType = Math.min(s[P.TEX_TYPE] | 0, 3);
    const texColor = clamp(s[P.TEX_COLOR], 0, 1), texDens = clamp(s[P.TEX_DENS], 0, 1);
    const texHz = clamp(noteToHz(this.pitch + c.bend), 20, 0.45 * sr);
    const texQ = texType === 2 ? 20 + texColor * 100 : 2 + texColor * texColor * 80;
    COTX.set(Math.tan(PI * texHz * invSr), 1 / texQ);
    const texComp = 1 + 0.45 * Math.sqrt(texQ);
    const texNorm = clamp(Math.sqrt(sr * texQ / (PI * texHz)), 1, 60) * 0.5;
    const texRate = (5 + texDens * texDens * 8000) * invSr;
    const texRateC = (15 + texDens * texDens * 2500) * invSr;
    const texA = 1 - texColor * 0.95;
    const texStep = texHz * (1 + Math.floor(texDens * 7)) * invSr;

    // filter setup
    const fOn = s[P.F_ON] >= 0.5;
    const ftype = Math.min(s[P.F_TYPE] | 0, 7);
    const octs = s[P.F_KEY] * (this.pitch - 60) / 12 + s[P.F_ENV] * 7 * e2 + D[MD.CUT] * 7;
    const fc = clamp(s[P.F_CUT] * Math.pow(2, clamp(octs, -12, 12)), 20, Math.min(0.45 * sr, 20000));
    const res = clamp(s[P.F_RES] + D[MD.RES], 0, 1);
    const drive = clamp(s[P.F_DRIVE] + D[MD.DRIVE], 0, 1);
    const pre = 1 + drive * 8;
    const g = Math.tan(PI * fc * invSr);
    const q = 0.6 * Math.pow(40 / 0.6, res);
    CO1.set(g, 1 / q); CO2.set(g, SQRT2);
    const ladder = ftype >= 6;
    const lg = g / (1 + g), lb = 1 / (1 + g), lk = 4 * res * 0.995;
    const lden = 1 / (1 + lk * lg * lg * lg * lg);
    const l12 = ftype === 7;
    let fmode, two;
    switch (ftype) { case 6: case 7: case 0: fmode = F_LOW; two = false; break; case 1: fmode = F_LOW; two = true; break; case 2: fmode = F_HIGH; two = false; break; case 3: fmode = F_HIGH; two = true; break; case 4: fmode = F_BAND; two = false; break; default: fmode = F_NOTCH; two = false; }
    const fmix = s[P.F_MIX];
    const ra = s[P.F_RA] >= 0.5, rb = s[P.F_RB] >= 0.5, rs = s[P.F_RS] >= 0.5, rn = s[P.F_RN] >= 0.5;

    // amp
    const ampGain = clamp(1 + D[MD.AMP], 0, 2) * (0.3 + 0.7 * this.vel) * 0.32;
    const panV = clamp(D[MD.PAN], -1, 1);
    const pl = panV >= 0 ? 1 - panV : 1, pr = panV >= 0 ? 1 : 1 + panV;
    const runA = RUNS[0], runB = RUNS[1];
    const phA = this.ph[0], phB = this.ph[1], decA = this.dec[0], decB = this.dec[1], fbs0 = this.fbs[0], fbs1 = this.fbs[1];
    const env0 = this.env[0], ec0 = c.ecoef[0], gmul = this.gmul;
    const sinSub = subShape === 0, sub1 = subShape === 1, sub2 = subShape === 2;

    // ---------------- sample loop
    for (let i = 0; i < BLOCK; i++) {
      const env1 = env0.tick(ec0);
      runA.sampleOs(phA, this.other[1], 0.5 * (fbs0[0] + fbs0[1]), decA);
      const al = runA.l, ar = runA.r, am = runA.m;
      runB.sampleOs(phB, am, 0.5 * (fbs1[0] + fbs1[1]), decB);
      const bl = runB.l, br = runB.r, bm = runB.m;
      this.other[0] = am; this.other[1] = bm;
      fbs0[1] = fbs0[0]; fbs0[0] = am; fbs1[1] = fbs1[0]; fbs1[0] = bm;
      let sub = 0;
      if (subLevel > 0) {
        this.sub_ph += subInc; this.sub_ph -= Math.floor(this.sub_ph);
        const t = this.sub_ph;
        sub = subLevel * (sinSub ? Math.sin(2 * PI * t) : sub1 ? 4 * Math.abs(t - 0.5) - 1
          : sub2 ? (t < 0.5 ? 1 : -1) + polyblep(t, subInc) - polyblep(fract(t + 0.5), subInc) : 2 * t - 1 - polyblep(t, subInc));
      }
      let nz = 0;
      if (noiseLevel > 0) {
        const w = rndBipolar(this);
        if (noiseType === 0) nz = noiseLevel * w;
        else if (noiseType === 1) {
          const b = this.pink;
          b[0] = 0.99886 * b[0] + w * 0.0555179; b[1] = 0.99332 * b[1] + w * 0.0750759;
          b[2] = 0.969 * b[2] + w * 0.153852; b[3] = 0.8665 * b[3] + w * 0.3104856;
          b[4] = 0.55 * b[4] + w * 0.5329522; b[5] = -0.7616 * b[5] - w * 0.016898;
          const out = b[0] + b[1] + b[2] + b[3] + b[4] + b[5] + b[6] + w * 0.5362;
          b[6] = w * 0.115926;
          nz = noiseLevel * out * 0.22;
        } else { this.brown = (this.brown + w * 0.02) / 1.02; nz = noiseLevel * this.brown * 3.5; }
      }
      if (texLevel > 0) { // v25 texture oscillator: mixed into the Noise route
        let t;
        switch (texType) {
          case 0: t = this.txf.tick(COTX, rndBipolar(this), F_BAND) * texNorm; break;
          case 1: {
            const x = rndUnit(this) < texRate ? rndBipolar(this) * 2 : 0;
            this.tx_lp += texA * (x - this.tx_lp); this.tx_lp = flush(this.tx_lp);
            t = this.tx_lp * (1 + 6 * texColor); break;
          }
          case 2: {
            const x = rndUnit(this) < texRateC ? rndBipolar(this) * 3 : 0;
            t = this.txf.tick(COTX, x, F_BAND) * texComp * 0.6; break;
          }
          default:
            this.tx_ph += texStep;
            if (this.tx_ph >= 1) { this.tx_ph -= Math.floor(this.tx_ph); this.tx_hold = rndBipolar(this); }
            this.tx_lp += (0.15 + 0.85 * texA) * (this.tx_hold - this.tx_lp); this.tx_lp = flush(this.tx_lp);
            t = this.tx_lp;
        }
        nz += texLevel * 0.6 * clamp(t, -4, 4);
      }
      // routing
      let fl = 0, fr = 0, dl = 0, dr = 0;
      if (ra) { fl += al; fr += ar; } else { dl += al; dr += ar; }
      if (rb) { fl += bl; fr += br; } else { dl += bl; dr += br; }
      if (rs) { fl += sub; fr += sub; } else { dl += sub; dr += sub; }
      if (rn) { fl += nz; fr += nz; } else { dl += nz; dr += nz; }
      let yl = fl, yr = fr;
      if (fOn) {
        let xl = fl, xr = fr;
        if (drive > 0.001) { const inv = 1 / Math.sqrt(pre); xl = tanhFast(xl * pre) * inv; xr = tanhFast(xr * pre) * inv; }
        let wl, wr;
        if (ladder) {
          let o0 = 0, o1 = 0;
          for (let ch = 0; ch < 2; ch++) {
            const x = ch === 0 ? xl : xr, st = this.lad[ch];
            const sg = lb * (lg * lg * lg * st[0] + lg * lg * st[1] + lg * st[2] + st[3]);
            const u = tanhFast((x - lk * sg) * lden);
            let y = u, tap = 0;
            for (let k = 0; k < 4; k++) {
              const v = (y - st[k]) * lg, out = v + st[k];
              st[k] = flush(out + v); y = out;
              if (k === 1) tap = out;
            }
            const r = l12 ? tap * 1.4 : y;
            if (ch === 0) o0 = r; else o1 = r;
          }
          wl = o0; wr = o1;
        } else {
          wl = this.flt[0][0].tick(CO1, xl, fmode); wr = this.flt[1][0].tick(CO1, xr, fmode);
        }
        if (two) { wl = this.flt[0][1].tick(CO2, wl, fmode); wr = this.flt[1][1].tick(CO2, wr, fmode); }
        yl = fl + (wl - fl) * fmix; yr = fr + (wr - fr) * fmix;
      }
      const gain = env1 * ampGain * gmul;
      ol[i] += (yl + dl) * gain * pl;
      or[i] += (yr + dr) * gain * pr;
    }
    if (env0.stage === ST_IDLE || (env0.stage === ST_SUSTAIN && ec0.sus < 1e-4)) this.active = false;
  }
}

// ---------------------------------------------------------------- engine
const NM_NONE = 255, NM_DROP = 254;
const MAJOR = [1, 0, 1, 0, 1, 1, 0, 1, 0, 1, 0, 1];
const MINOR = [1, 0, 1, 1, 0, 1, 0, 1, 1, 0, 1, 0];
const LIM_CEIL = 0.95, LIM_LA = 48; // limiter ceiling; look-ahead in samples (1 ms at 48 kHz)
const softClip = (x) => { const a = Math.abs(x); return a < 0.8 ? x : Math.sign(x) * (0.8 + 0.2 * tanhFast((a - 0.8) * 5)); };

// event kinds
export const EV = { NoteOn: 0, NoteOff: 1, AllOff: 2, SoundChange: 3, Sustain: 4, Loop: 5, Drum: 6 };

export class Engine {
  /** bank: WaveBank generated with the full mip chain. */
  constructor(sr, bank) {
    this.sr = sr; this.invSr = 1 / sr; this.bank = bank;
    this.user = new Array(N_USER).fill(null); // user wavetable slots (Float32Array with the same layout as a factory table)
    this.target = defaultPatch(); this.snap = Float32Array.from(this.target);
    this.nmap = new Uint8Array(128).fill(NM_NONE); this.nzone = new Uint8Array(128);
    this.voices = Array.from({ length: MAX_VOICES }, (_, i) => new Voice(Math.imul(0x9E3779B9, i + 1)));
    // layer B (port of engine.rs v18): voice i of B mirrors voice i of A (same note / gate / age) but renders with its own patch
    this.voicesB = Array.from({ length: MAX_VOICES }, (_, i) => { const v = new Voice(Math.imul(0x85EBCA6B, i + 7)); v.age = -1; return v; });
    this.layerFx = true; this.fxB = null; this.blB = null; this.brB = null; this.bTail = 0; // layer B through its own effects chain (web addition; false = desktop behaviour: one shared chain)
    this.limRel = 1 - Math.exp(-1 / (0.15 * sr));
    this.limNeed = new Float32Array(LIM_LA).fill(1); this.limBox = new Float32Array(LIM_LA).fill(1); this.limDL = new Float32Array(LIM_LA); this.limDR = new Float32Array(LIM_LA);
    this.limW = 0; this.limEnv = 1; this.limSum = LIM_LA; this.limG = 1; this.limOn = true; // output peak limiter (web addition): gain, enable
    this.trim = 1; this.trimCur = 1; // loudness-match gain (linear), ramped per block; set by setTrimDb
    this.targetB = defaultPatch(); this.routeLow = 0; this.routeLead = 0; this.snapB = Float32Array.from(this.targetB); this.globLfoB = new Float64Array(4);
    this.ecoefB = [new EnvCoef(), new EnvCoef(), new EnvCoef()];
    this.fx = new Fx(sr);
    this.globLfo = new Float64Array(4);
    this.stack = [];
    this.perf = new Performer(); this.drums = new Drums(); this.looper = new Looper(sr);
    this.perfAct = false; this.latch = false; this.sustain = false; this.lastPitch = 60; this.age = 0; this.bendS = 0;
    this.stageL = new Float32Array(BLOCK); this.stageR = new Float32Array(BLOCK); this.pos = BLOCK;
    this.bl = new Float32Array(BLOCK); this.br = new Float32Array(BLOCK); this.dl = new Float32Array(BLOCK); this.dr = new Float32Array(BLOCK);
    this.pkL = 0; this.pkR = 0; this.scopeCtr = 0;
    this.events = []; this.bend = 0; this.modwheel = 0; this.bpmLock = false;
    this.scope = new Float32Array(SCOPE_LEN); this.scopePos = 0;
    this.voicesActive = 0; this.chordRoot = -1; this.chordMask = 0; this.loopState = 0; this.loopPos = 0; this.drumStep = -1;
    this.ecoef = [new EnvCoef(), new EnvCoef(), new EnvCoef()];
    this.rawScratch = new Float64Array(MAX_UNI);
    this.recSink = null; // optional (l, r) callback for the WAV recorder
    this._ctxB = null; // built lazily (shares tableRef / scratch with the main block context)
    this._ctx = { tableRef: (wt, f, m, run, w) => this.tableRef(wt, f, m, run, w), rawScratch: this.rawScratch }; // per-block context handed to voices
  }

  // ---- control interface (called between audio blocks)
  setParam(i, v) {
    if (i < 0 || i >= PARAM_COUNT) return;
    if (i === P.BPM && this.bpmLock) return;
    this.target[i] = clampParam(i, v);
  }
  loadPatch(vals) { for (let i = 0; i < Math.min(vals.length, PARAM_COUNT); i++) this.setParam(i, vals[i]); }
  /** Jump straight to a patch with no smoothing (used by offline renders). */
  snapNow() { this.snap.set(this.target); this.snapB.set(this.targetB); }
  /** Layer B patch (all 231 values; only its sound parameters are used). */
  loadLayer(vals) { const t = this.targetB; for (let i = 0; i < PARAM_COUNT; i++) { const x = +vals[i]; t[i] = clampParam(i, Number.isFinite(x) ? x : PARAMS[i].def); } }
  resetLayer() { this.targetB.set(defaultPatch()); }
  /** true (default): the layers are equal partners - layer B has its own effects chain (reverb, delay, chorus, distortion ... of ITS patch) and outlives a layer A whose envelope has ended - so A and B can be swapped without changing the sound. false: exactly the desktop's behaviour (one shared effects chain; B ends with A). */
  setLayerFx(on) { this.layerFx = !!on; }
  /** Output peak limiter on/off (default on). Off = the desktop's plain soft clip only. */
  setLimiter(on) { this.limOn = !!on; this.limNeed.fill(1); this.limBox.fill(1); this.limDL.fill(0); this.limDR.fill(0); this.limW = 0; this.limEnv = 1; this.limSum = LIM_LA; this.limG = 1; }
  /** Loudness-match trim in dB (web addition, not a patch parameter). Clamped to a sane range; non-numbers mean 0 dB. */
  setTrimDb(db) { const d = Number.isFinite(db) ? Math.min(24, Math.max(-36, db)) : 0; this.trim = Math.pow(10, d / 20); }
  /** Split zone routing (web addition, not a patch parameter): 0 = both layers per the crossfade, 1 = layer A only, 2 = layer B only. */
  setRoute(low, lead) { this.routeLow = low === 1 || low === 2 ? low : 0; this.routeLead = lead === 1 || lead === 2 ? lead : 0; }
  layerActive() { let n = 0; for (const v of this.voicesB) if (v.active) n++; return n; }
  push(ev) { if (this.events.length < 4096) this.events.push(ev); else this.dropped = true; }
  noteOn(n, v) { if (n >= 0 && n < 128) this.push({ k: EV.NoteOn, n, v: clamp(v | 0, 1, 127) }); }
  noteOff(n) { if (n >= 0 && n < 128) this.push({ k: EV.NoteOff, n }); }
  setBend(v) { this.bend = clamp(v, -1, 1); }
  setMod(v) { this.modwheel = clamp(v, 0, 1); }
  setUserTable(slot, data) { if (slot >= 0 && slot < N_USER) this.user[slot] = data; }

  /** Table slice reference for wavetable index wt: factory tables first, then the user slots (an empty slot plays Basic Shapes). */
  tableRef(wt, frame, mip, run, which) {
    let data;
    if (wt >= N_TABLES) data = this.user[wt - N_TABLES] || this.bank.tables[0]; else data = this.bank.tables[wt];
    const off = WaveBank.offset(frame, mip, N_MIPS);
    if (which === 0) { run.d0 = data; run.o0 = off; } else { run.d1 = data; run.o1 = off; }
  }

  mapNote(n) {
    let m = n;
    const sc = Math.min(this.snap[P.KEY_SCALE] | 0, 2);
    if (sc > 0) {
      const mask = sc === 1 ? MAJOR : MINOR, root = this.snap[P.KEY_ROOT] | 0;
      for (let i = 0; i < 12; i++) { if (mask[(((m - root) % 12) + 12) % 12]) break; m--; }
    }
    m += this.snap[P.TRANSPOSE] | 0;
    return m >= 0 && m <= 127 ? m : -1;
  }
  voiceLimit() { return clamp(this.snap[P.VOICES] | 0, 1, MAX_VOICES); }
  pickVoice(limit, note, lead) {
    const v = this.voices;
    for (let i = 0; i < limit; i++) if (v[i].active && v[i].note === note && v[i].lead === lead) return i;
    for (let i = 0; i < limit; i++) if (!v[i].active) return i;
    let best = 0, score = Infinity;
    for (let i = 0; i < limit; i++) { const x = v[i], sc = !x.gate ? x.env[0].level : 10 + x.age; if (sc < score) { score = sc; best = i; } }
    return best;
  }
  voiceNoteOn(note, vel, lead) {
    this.age++;
    const glide = this.snap[P.GLIDE] > 0.0015, start = glide ? this.lastPitch : note, mode = this.snap[P.MODE] | 0;
    if (mode === 0) {
      const i = this.pickVoice(this.voiceLimit(), note, lead);
      this.voices[i].start(note, vel, start, this.snap, this.age); this.voices[i].lead = lead;
    } else {
      this.stack = this.stack.filter((e) => e[0] !== note);
      if (this.stack.length >= 60) this.stack.shift();
      this.stack.push([note, vel]);
      const v = this.voices[0];
      if (mode === 2 && v.active && v.gate) { v.note = note; v.vel = vel / 127; v.age = this.age; }
      else v.start(note, vel, start, this.snap, this.age);
      v.lead = lead;
      for (let j = 1; j < MAX_VOICES; j++) if (this.voices[j].active && this.voices[j].gate) this.voices[j].release();
    }
    this.lastPitch = note;
  }
  voiceNoteOff(note, lead) {
    const mode = this.snap[P.MODE] | 0;
    if (mode === 0) {
      for (const v of this.voices) if (v.active && v.gate && v.note === note && v.lead === lead) { if (this.sustain) v.sustained = true; else v.release(); }
      return;
    }
    this.stack = this.stack.filter((e) => e[0] !== note);
    if (this.voices[0].note !== note) return;
    const top = this.stack[this.stack.length - 1];
    const v = this.voices[0];
    if (top) { if (mode === 1) v.start(top[0], top[1], v.pitch, this.snap, this.age); else v.note = top[0]; }
    else if (v.active && v.gate) { if (this.sustain) v.sustained = true; else v.release(); }
  }
  setSustain(on) {
    this.sustain = on;
    if (!on) {
      const holdMono = this.stack.length > 0 && (this.snap[P.MODE] | 0) !== 0;
      this.voices.forEach((v, i) => { if (v.active && v.sustained) { v.sustained = false; if (!(holdMono && i === 0)) v.release(); } });
    }
  }
  allOff() { this.stack.length = 0; this.sustain = false; for (const v of this.voices) if (v.active) { v.sustained = false; v.release(); } }
  releaseVoices(keepLead) { this.stack.length = 0; for (const v of this.voices) if (v.active && !(keepLead && v.lead)) { v.sustained = false; v.release(); } }

  /** Chord / progression / arpeggiator stage. Keys are always tracked; they reach the voices directly only while the stage is inactive. */
  runPerformance() {
    const s = this.snap;
    const act = s[P.CH_MODE] >= 0.5 || s[P.AR_ON] >= 0.5;
    const latch = (s[P.AR_ON] >= 0.5 && s[P.AR_LATCH] >= 0.5) || (s[P.CH_MODE] >= 0.5 && s[P.CH_LATCH] >= 0.5);
    if (this.latch && !latch) this.perf.unlatch();
    this.latch = latch;
    if (act && !this.perfAct) this.releaseVoices(true);
    const was = this.perfAct;
    this.perfAct = act;
    if (act || was || this.perf.infoRoot >= 0) {
      this.perf.sync = s[P.DR_SYNC] >= 0.5 ? this.drums.clock() : null; // follow the drum clock so latched chords / arps cannot drift
      this.perf.process(s, s[P.BPM], this.sr);
      for (const e of this.perf.out) { if (e.on) this.voiceNoteOn(e.note, e.vel, false); else this.voiceNoteOff(e.note, false); }
      this.chordRoot = this.perf.infoRoot; this.chordMask = this.perf.infoMask;
    }
    if (was && !act) { for (const [k, v] of this.perf.held.slice()) this.voiceNoteOn(k, v, false); } // hand held keys back to the voices
  }

  drainEvents() {
    const s = this.snap;
    if (this.dropped) { // events were lost: we cannot know which NoteOffs vanished -> release everything
      this.dropped = false; this.events.length = 0; this.nmap.fill(NM_NONE); this.nzone.fill(0); this.perf.reset(); this.allOff();
    }
    let guard = 0;
    while (this.events.length && guard++ < 256) {
      const e = this.events.shift();
      switch (e.k) {
        case EV.NoteOn: {
          const n = e.n, k = Math.min(n, 127), old = this.nmap[k];
          if (old < NM_DROP) { // release the previous mapping of this key in whichever zone it went to
            if (this.nzone[k]) this.voiceNoteOff(old, true);
            else if (old !== this.mapNote(n)) { this.perf.trackOff(old, this.latch); if (!this.perfAct) this.voiceNoteOff(old, false); }
          }
          const lead = s[P.SPLIT_ON] >= 0.5 && n >= s[P.SPLIT_KEY];
          let m = this.mapNote(n);
          if (m >= 0 && lead) { const x = m + 12 * (s[P.SPLIT_OCT] | 0); m = x >= 0 && x <= 127 ? x : -1; }
          if (m >= 0) {
            this.nmap[k] = m; this.nzone[k] = lead ? 1 : 0;
            if (lead) this.voiceNoteOn(m, e.v, true); // lead plays straight on the voices, never through chord/arp/latch
            else { this.perf.trackOn(m, e.v, this.latch); if (!this.perfAct) this.voiceNoteOn(m, e.v, false); }
          } else { this.nmap[k] = NM_DROP; this.nzone[k] = 0; }
          break;
        }
        case EV.NoteOff: {
          const k = Math.min(e.n, 127);
          let m = this.nmap[k]; this.nmap[k] = NM_NONE;
          const lead = this.nzone[k]; this.nzone[k] = 0;
          if (m === NM_DROP) break;
          if (lead) { this.voiceNoteOff(m, true); break; }
          if (m === NM_NONE) m = e.n;
          this.perf.trackOff(m, this.latch); if (!this.perfAct) this.voiceNoteOff(m, false);
          break;
        }
        case EV.AllOff: this.nmap.fill(NM_NONE); this.nzone.fill(0); this.perf.reset(); this.allOff(); break;
        case EV.SoundChange: this.releaseVoices(false); if (this.perfAct) this.perf.resync(); break;
        case EV.Sustain: this.setSustain(!!e.b); break;
        case EV.Loop: this.looper.command(e.c, s[P.LP_BARS] | 0, s[P.BPM], this.sr, s[P.DR_RUN] >= 0.5); break;
        case EV.Drum: { const t = Math.min(e.t, 7); this.drums.trigger(t, e.v / 127 * s[P.DR_V1 + t * 5]); break; }
      }
    }
  }

  /** Keeps layer B's voices mirroring layer A's lifecycle, sets the equal-power crossfade gains and refreshes B's patch (engine.rs sync_layer). */
  syncLayer() {
    const s = this.snap, A = this.voices, B = this.voicesB;
    if (s[P.LAYER_ON] < 0.5) { for (let i = 0; i < MAX_VOICES; i++) { if (A[i].ghost) { A[i].ghost = false; A[i].active = false; } A[i].gmul = 1; B[i].active = false; B[i].gate = false; B[i].age = -1; } return; }
    const sb = this.snapB, tb = this.targetB;
    for (let i = 0; i < PARAM_COUNT; i++) { const r = tb[i]; if (isDiscrete(i)) sb[i] = r; else sb[i] += (r - sb[i]) * SMOOTH; }
    const mix = Math.min(1, Math.max(0, s[P.LAYER_MIX])), velx = s[P.LAYER_VEL] >= 0.5;
    for (let i = 0; i < MAX_VOICES; i++) {
      const a = A[i], b = B[i];
      if (a.ghost && (!a.active || !b.active)) { a.ghost = false; a.active = false; } // B finished (or everything was cut): the placeholder goes too
      // slider: one position for all notes; velocity mode: the mix is the crossover velocity, soft = A, hard = B
      let p = velx ? Math.min(1, Math.max(0, (a.vel - mix) * 2 + 0.5)) : mix;
      // split routing: with the split on, each keyboard zone can be forced to layer A or layer B (0 = follow the crossfade)
      if (s[P.SPLIT_ON] >= 0.5) { const r = a.lead ? this.routeLead : this.routeLow; if (r === 1) p = 0; else if (r === 2) p = 1; }
      const ga = Math.cos(p * PI / 2), gb = Math.sin(p * PI / 2);
      a.gmul = ga; b.gmul = gb;
      if (a.active) {
        if (b.age !== a.age) { // a B voice that already finished its own envelope is not restarted while A is still held
          const fresh = a.t_since === 0;
          if (gb > 1e-3 && (a.gate || fresh)) {
            b.start(a.note, Math.round(a.vel * 127), a.pitch, sb, a.age);
            b.lead = a.lead;
            if (!a.gate) b.release();
          }
        } else if (!a.gate && b.gate) b.release();
      } else if (b.active && b.gate) b.release(); // A finished: B must not outlive its key
    }
  }

  renderBlock() {
    const s = this.snap, tg = this.target;
    for (let i = 0; i < PARAM_COUNT; i++) { const r = tg[i]; if (isDiscrete(i)) s[i] = r; else s[i] += (r - s[i]) * SMOOTH; }
    this.drainEvents();
    this.runPerformance();
    this.syncLayer();
    const invSr = this.invSr, bpm = s[P.BPM];
    const targetBend = this.bend * s[P.BEND];
    this.bendS += (targetBend - this.bendS) * 0.3;
    for (let i = 0; i < 4; i++) { const p = this.globLfo[i] + lfoRate(s, i, bpm) * BLOCK * invSr; this.globLfo[i] = p - Math.floor(p); }
    for (let e = 0; e < 3; e++) this.ecoef[e].set(s, ENV[e], this.sr);
    const g = s[P.GLIDE];
    // block context seen by Voice.render
    const ctx = this._ctx;
    ctx.snap = s; ctx.sr = this.sr; ctx.invSr = invSr; ctx.bpm = bpm; ctx.globLfo = this.globLfo; ctx.ecoef = this.ecoef;
    ctx.bend = this.bendS; ctx.modwheel = this.modwheel;
    ctx.glideK = g <= 0.0015 ? 1 : 1 - Math.exp(-(BLOCK * invSr) / (g * 0.25));
    const bl = this.bl, br = this.br; bl.fill(0); br.fill(0);
    let nact = 0;
    const sepB = this.layerFx && s[P.LAYER_ON] >= 0.5; // layer B on its own bus + effects chain
    let blB = bl, brB = br;
    if (sepB) { if (!this.fxB) { this.fxB = new Fx(this.sr); this.blB = new Float32Array(BLOCK); this.brB = new Float32Array(BLOCK); } blB = this.blB; brB = this.brB; blB.fill(0); brB.fill(0); }
    const bAct = s[P.LAYER_ON] >= 0.5 && this.voicesB.some((v) => v.active);
    if (bAct) {
      // layer B renders with its own patch (envelopes, LFOs, glide, modulation); effects stay the main patch's
      const sb = this.snapB, gl = this.globLfoB;
      for (let i = 0; i < 4; i++) { const p = gl[i] + lfoRate(sb, i, bpm) * BLOCK * invSr; gl[i] = p - Math.floor(p); }
      for (let e = 0; e < 3; e++) this.ecoefB[e].set(sb, ENV[e], this.sr);
      const gB = sb[P.GLIDE];
      const cb = this._ctxB || (this._ctxB = { tableRef: ctx.tableRef, rawScratch: ctx.rawScratch });
      cb.snap = sb; cb.sr = this.sr; cb.invSr = invSr; cb.bpm = bpm; cb.globLfo = gl; cb.ecoef = this.ecoefB;
      cb.bend = this.bendS; cb.modwheel = this.modwheel;
      cb.glideK = gB <= 0.0015 ? 1 : 1 - Math.exp(-(BLOCK * invSr) / (gB * 0.25));
      for (const v of this.voicesB) if (v.active) v.render(cb, blB, brB);
    }
    const layerOn = s[P.LAYER_ON] >= 0.5;
    for (let i = 0; i < MAX_VOICES; i++) {
      const v = this.voices[i]; if (!v.active) continue;
      if (!v.ghost) {
        v.render(ctx, bl, br);
        // A's envelope ended (e.g. a plucked stab with zero sustain) while its key is still held and layer B is still sounding:
        // keep A's slot as a silent ghost so B is not cut short - A and B are equal partners (swapping them sounds the same)
        if (!v.active && layerOn && this.layerFx && (v.gate || v.sustained)) { const b = this.voicesB[i]; if (b.active && b.age === v.age) { v.active = true; v.ghost = true; } }
      }
      nact++;
    }
    // safety net: never let a NaN/inf reach the FX state or the speakers
    let bad = false;
    for (let i = 0; i < BLOCK; i++) if (!Number.isFinite(bl[i]) || !Number.isFinite(br[i])) { bad = true; break; }
    if (sepB) for (let i = 0; i < BLOCK; i++) if (!Number.isFinite(blB[i]) || !Number.isFinite(brB[i])) { bad = true; break; }
    if (bad) { for (const v of this.voices) v.active = false; for (const v of this.voicesB) v.active = false; bl.fill(0); br.fill(0); if (sepB) { blB.fill(0); brB.fill(0); } }
    // layer B's own effects chain runs while B sounds and for 4 s afterwards (its reverb / delay tails), then sleeps
    if (bAct) this.bTail = Math.ceil(4 * this.sr / BLOCK); else if (this.bTail > 0) this.bTail--;
    const fxBOn = this.fxB && this.layerFx && this.bTail > 0;
    if (fxBOn) this.fxB.beginBlock(this.snapB, bpm);
    this.voicesActive = nact;
    this.loopState = this.looper.uiState();
    this.bpmLock = this.looper.state !== LState.Empty; // tempo is frozen while any loop content exists
    this.loopPos = this.looper.progress();
    this.drumStep = this.drums.curStep;
    this.fx.beginBlock(s, bpm);
    // level changes are click-free: a cut is followed in ~10 ms, a boost glides in over ~0.25 s so a late measurement never jumps the volume up
    this.trimCur += (this.trim - this.trimCur) * (this.trim < this.trimCur ? 0.03 : 0.0012);
    const m = s[P.MASTER], mg = m * m * 2 * this.trimCur;
    const dl = this.dl, dr = this.dr; dl.fill(0); dr.fill(0);
    this.drums.process(s, bpm, this.sr, dl, dr);
    if (this.drums.barFired || s[P.DR_RUN] < 0.5) this.looper.onBar();
    this.looper.background();
    const lvol = s[P.LP_VOL];
    const fx = this.fx, lp = this.looper;
    for (let i = 0; i < BLOCK; i++) {
      fx.process(bl[i], br[i]);
      let l = fx.outL + dl[i], r = fx.outR + dr[i];
      if (fxBOn) { this.fxB.process(sepB ? blB[i] : 0, sepB ? brB[i] : 0); l += this.fxB.outL; r += this.fxB.outR; }
      l *= mg; r *= mg;
      if (!(Number.isFinite(l) && Number.isFinite(r))) { l = 0; r = 0; }
      lp.process(l, r, lvol);
      l += lp.outL; r += lp.outR;
      if (this.limOn) {
        // peak limiter: ceiling 0.95 (about -0.4 dBFS), ~0.4 ms attack, 150 ms release; runs before the soft clip so loud random / mutated /
        // layered patches are pulled down smoothly instead of being squashed into the clipper's distortion
        const k = this.limW, pk = Math.max(Math.abs(l), Math.abs(r)), need = pk > LIM_CEIL ? LIM_CEIL / pk : 1;
        this.limNeed[k] = need;
        let m = 1; for (let j = 0; j < LIM_LA; j++) if (this.limNeed[j] < m) m = this.limNeed[j]; // lowest gain needed in the last 1 ms
        this.limEnv = m < this.limEnv ? m : this.limEnv + (m - this.limEnv) * this.limRel; // instant attack, slow release
        this.limSum += this.limEnv - this.limBox[k]; this.limBox[k] = this.limEnv; // 1 ms moving average: the gain glides down BEFORE the peak arrives
        const g = this.limSum / LIM_LA, ol = this.limDL[k], or = this.limDR[k]; this.limDL[k] = l; this.limDR[k] = r; // audio is delayed by the same 1 ms
        this.limW = k + 1 === LIM_LA ? 0 : k + 1; this.limG = g;
        l = ol * g; r = or * g;
      }
      l = softClip(l); r = softClip(r);
      this.stageL[i] = l; this.stageR[i] = r;
      this.pkL = Math.max(this.pkL * 0.9998, Math.abs(l)); this.pkR = Math.max(this.pkR * 0.9998, Math.abs(r));
      if ((++this.scopeCtr & 3) === 0) { this.scope[this.scopePos] = 0.5 * (l + r); this.scopePos = (this.scopePos + 1) % SCOPE_LEN; }
    }
    if (this.recSink) this.recSink(this.stageL, this.stageR, BLOCK);
  }

  /** Fills planar output buffers [offset, offset+n). */
  fill(outL, outR, n, offset = 0) {
    let idx = 0;
    while (idx < n) {
      if (this.pos >= BLOCK) { this.renderBlock(); this.pos = 0; }
      const k = Math.min(n - idx, BLOCK - this.pos);
      for (let j = 0; j < k; j++) { outL[offset + idx + j] = this.stageL[this.pos + j]; outR[offset + idx + j] = this.stageR[this.pos + j]; }
      idx += k; this.pos += k;
    }
  }
  status() {
    return {
      peakL: this.pkL, peakR: this.pkR, voices: this.voicesActive, layerVoices: this.layerActive(), chordRoot: this.chordRoot, chordMask: this.chordMask,
      loopState: this.loopState, loopPos: this.loopPos, drumStep: this.drumStep, bpmLock: this.bpmLock,
    };
  }
}
