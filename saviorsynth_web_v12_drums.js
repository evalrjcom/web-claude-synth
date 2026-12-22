// saviorsynth_web_v12_drums.js -- built-in drum machine (port of drums.rs): 8 synthesised voices, 9 kits, 16-step sequencer.
import { P } from './saviorsynth_web_v12_params.js';
import { KITS, KIT_NAMES, PATTERNS } from './saviorsynth_web_v12_drumdata.js';
import { fract, polyblep } from './saviorsynth_web_v12_dsp.js';

export { KIT_NAMES, PATTERNS };
export const TRACKS = 8;
export const BLOCK = 16;
export const TRACK_NAMES = ['Kick', 'Snare', 'Clap', 'Hat C', 'Hat O', 'Tom', 'Rim', 'Perc'];
const PAN = [0, 0, 0.05, 0.25, -0.25, 0.15, -0.2, 0.3];
const TAU = Math.PI * 2;
const HAT_F = [205.3, 304.4, 369.6, 522.7, 540, 800];

/** "x..x" -> bit mask (bit 0 = first character). Any char other than '.', ' ' and '-' counts as a hit. */
export function mask(s) { let m = 0; for (let i = 0; i < Math.min(16, s.length); i++) if (!'. -'.includes(s[i])) m |= 1 << i; return m; }
export function patternMasks(i) { const p = PATTERNS[Math.min(i, PATTERNS.length - 1)]; return p.t.map(mask); }
/** Which entry of the pattern chooser describes these step masks: 0 = custom, 1 = all clear, 2+ = PATTERNS[i-2]. */
export function matchPattern(m) {
  if (m.every((x) => x === 0)) return 1;
  for (let i = 0; i < PATTERNS.length; i++) { const pm = patternMasks(i); if (pm.every((x, t) => x === m[t])) return i + 2; }
  return 0;
}

const xr = (v) => { let x = v.noise; x = (x ^ (x << 13)) >>> 0; x = (x ^ (x >>> 17)) >>> 0; x = (x ^ (x << 5)) >>> 0; v.noise = x; return (x >>> 8) / 8388608 - 1; };
const fin = (x) => (Number.isFinite(x) ? x : 0);
const fg = (fc, sr) => Math.tan(Math.PI * Math.min(Math.max(fc, 20), sr * 0.45) / sr);
const sq = (ph, dt) => (ph < 0.5 ? 1 : -1) + polyblep(ph, dt) - polyblep(fract(ph + 0.5), dt);

/** Allocation-free TPT SVF returning low/band/high through the shared tuple. */
class DSvf {
  constructor() { this.ic1 = 0; this.ic2 = 0; this.lo = 0; this.bp = 0; this.hp = 0; }
  reset() { this.ic1 = 0; this.ic2 = 0; }
  run(x, g, k) {
    const a1 = 1 / (1 + g * (g + k)), a2 = g * a1, a3 = g * a2;
    const v3 = x - this.ic2, v1 = a1 * this.ic1 + a2 * v3, v2 = this.ic2 + a2 * this.ic1 + a3 * v3;
    this.ic1 = 2 * v1 - this.ic1; this.ic2 = 2 * v2 - this.ic2;
    this.lo = v2; this.bp = v1; this.hp = x - k * v1 - v2;
  }
}

class DVoice {
  constructor(seed) {
    this.on = false; this.t = 0; this.vel = 0; this.ph = 0; this.ph2 = 0; this.hph = new Float64Array(6);
    this.f1 = new DSvf(); this.f2 = new DSvf(); this.choke = 1; this.noise = seed >>> 0 || 1; this.kit = 1; this.held = 0; this.hc = 0; this.rv = 0;
  }
  trigger(vel, kit) {
    this.on = true; this.t = 0; this.vel = vel; this.ph = 0; this.ph2 = 0; this.hph.fill(0);
    this.f1.reset(); this.f2.reset(); this.choke = 1; this.kit = Math.min(kit, KITS.length - 1); this.held = 0; this.hc = 0;
    this.rv = xr(this); // -1..1 per-hit variation (Acoustic kit)
  }
  tick(k, tune, dec, sr) {
    if (!this.on) return 0;
    const kp = KITS[this.kit], dt = 1 / sr, t = this.t;
    const v = Math.min(Math.max(this.vel, 0), 1.5);
    const ratio = Math.pow(2, tune * 0.7) * (1 + kp.vary * this.rv);
    let x;
    switch (k) {
      case 0: { // kick
        const f = kp.k_f * ratio * (1 + kp.k_drop * Math.exp(-t * kp.k_rate));
        this.ph = fract(this.ph + f * dt);
        const atk = Math.min(t * 1000, 1);
        const body = Math.sin(this.ph * TAU) * Math.exp(-t / (kp.k_dec + kp.k_decr * dec)) * atk;
        const n = xr(this);
        this.f1.run(n, fg(kp.k_cfc, sr), 0.9);
        const click = this.f1.bp * Math.exp(-t * 800) * kp.k_click * v;
        x = Math.tanh((body + click) * kp.k_drive * (0.75 + 0.25 * v)) * 0.9;
        break;
      }
      case 1: { // snare
        const pe = 1 + kp.s_pd * Math.exp(-t * kp.s_pr);
        this.ph = fract(this.ph + kp.s_f1 * ratio * pe * dt); this.ph2 = fract(this.ph2 + kp.s_f2 * ratio * pe * dt);
        const tone = (Math.sin(this.ph * TAU) * 0.65 + Math.sin(this.ph2 * TAU) * 0.35) * Math.exp(-t / kp.s_tone);
        const n = xr(this);
        this.f1.run(n, fg(kp.s_nhp, sr), 0.9);
        this.f2.run(this.f1.hp, fg(kp.s_nlp, sr), 0.9);
        const d = kp.s_ndec + kp.s_ndecr * dec;
        const env = 0.6 * Math.exp(-t / (d * 0.3)) + 0.4 * Math.exp(-t / d);
        x = tone * kp.s_mix + this.f2.lo * env * kp.s_noise * (0.55 + 0.45 * v);
        break;
      }
      case 2: { // clap
        const n = xr(this);
        this.f1.run(n, fg(kp.c_fc, sr), kp.c_q);
        this.f2.run(this.f1.bp, fg(380, sr), 1.0);
        let burst = 0;
        for (let i = 0; i < kp.c_n; i++) { const o = i * kp.c_gap; if (t >= o) burst += Math.exp(-(t - o) * kp.c_rate) * (1 - 0.12 * i); }
        const t0 = kp.c_n * kp.c_gap;
        const tail = t > t0 ? Math.exp(-(t - t0) / (kp.c_tail + kp.c_tailr * dec)) : 0;
        x = this.f2.hp * (burst * 0.45 + tail * 0.8) * kp.c_gain;
        break;
      }
      case 3: case 4: { // hats
        let s = 0;
        for (let i = 0; i < 6; i++) { const f = HAT_F[i] * kp.h_mul * ratio; this.hph[i] = fract(this.hph[i] + f * dt); s += sq(this.hph[i], Math.min(f * dt, 0.45)); }
        const n = xr(this);
        const raw = s * (kp.h_sq / 6) + n * kp.h_noise * 0.5;
        this.f1.run(raw, fg(kp.h_bpf, sr), 0.7);
        this.f2.run(this.f1.bp + raw * 0.35, fg(kp.h_hpf, sr), 0.9);
        const d = k === 3 ? kp.h_cd + kp.h_cdr * dec : kp.h_od + kp.h_odr * dec;
        if (this.choke < 1) this.choke *= 0.97;
        const env = 0.25 * Math.exp(-t / (d * 0.2)) + 0.75 * Math.exp(-t / d);
        x = this.f2.hp * env * this.choke * kp.h_gain * (0.6 + 0.4 * v);
        break;
      }
      case 5: { // tom
        const f = kp.t_f * ratio * (1 + kp.t_drop * Math.exp(-t * kp.t_rate));
        this.ph = fract(this.ph + f * dt);
        const atk = Math.min(t * 1500, 1);
        x = (Math.sin(this.ph * TAU) * atk + xr(this) * Math.exp(-t * 500) * kp.t_click * v) * Math.exp(-t / (kp.t_dec + kp.t_decr * dec)) * 0.9;
        break;
      }
      case 6: { // rim
        this.ph = fract(this.ph + kp.r_f1 * ratio * dt); this.ph2 = fract(this.ph2 + kp.r_f2 * ratio * dt);
        const raw = Math.sin(this.ph * TAU) * 0.5 + Math.sin(this.ph2 * TAU) * 0.5 + xr(this) * kp.r_noise;
        this.f1.run(raw, fg(kp.r_fc, sr), 1.2);
        x = (raw * 0.4 + this.f1.bp * 0.9) * Math.exp(-t / (kp.r_dec + kp.r_decr * dec));
        break;
      }
      default: { // perc
        this.ph = fract(this.ph + kp.p_f1 * ratio * dt); this.ph2 = fract(this.ph2 + kp.p_f2 * ratio * dt);
        const raw = (sq(this.ph, kp.p_f1 * ratio * dt) + sq(this.ph2, kp.p_f2 * ratio * dt)) * 0.5 * (1 - kp.p_noise) + xr(this) * kp.p_noise * 1.2;
        this.f1.run(raw, fg(kp.p_fc, sr), 0.8);
        x = this.f1.bp * kp.p_gain * 0.5 * (Math.exp(-t / kp.p_d1) * 0.6 + Math.exp(-t / (kp.p_d2 + kp.p_dr * dec)) * 0.4);
      }
    }
    this.t += dt;
    if (this.t > 3 || (this.t > 0.02 && Math.abs(x) < 1e-5 && this.choke < 0.01)) this.on = false;
    if (this.t > 0.5 && Math.abs(x) < 1e-6) this.on = false;
    let y = fin(x);
    if (kp.hold > 1) { if (this.hc % kp.hold === 0) this.held = y; this.hc = (this.hc + 1) >>> 0; y = this.held; }
    if (kp.bits > 0) { const q = Math.pow(2, kp.bits - 1); y = Math.round(Math.min(Math.max(y, -1), 1) * q) / q; }
    return y * v;
  }
}

const COMB_LEN = [1116, 1188, 1277, 1356, 1139, 1211, 1300, 1379];
const AP_LEN = [556, 441, 579, 464];
class Room {
  constructor() {
    this.comb = COMB_LEN.map((l) => new Float32Array(Math.floor(l * 3))); this.cidx = new Int32Array(8); this.cst = new Float64Array(8);
    this.ap = AP_LEN.map((l) => new Float32Array(Math.floor(l * 3))); this.aidx = new Int32Array(4);
    this.l = 0; this.r = 0;
  }
  process(x, scale) {
    const out = [0, 0];
    for (let side = 0; side < 2; side++) {
      let acc = 0;
      for (let c = 0; c < 4; c++) {
        const i = side * 4 + c;
        const len = Math.min(Math.max(Math.floor(COMB_LEN[i] * scale), 8), this.comb[i].length);
        if (this.cidx[i] >= len) this.cidx[i] = 0;
        const y = this.comb[i][this.cidx[i]];
        this.cst[i] = y * 0.65 + this.cst[i] * 0.35;
        if (Math.abs(this.cst[i]) < 1e-20) this.cst[i] = 0;
        this.comb[i][this.cidx[i]] = x + this.cst[i] * 0.8;
        this.cidx[i]++;
        acc += y;
      }
      if (!Number.isFinite(acc)) { // self-heal: a NaN would otherwise circulate in the feedback combs forever
        for (const b of this.comb) b.fill(0); for (const b of this.ap) b.fill(0); this.cst.fill(0);
        this.l = 0; this.r = 0; return;
      }
      let v = acc * 0.25;
      for (let a = 0; a < 2; a++) {
        const i = side * 2 + a;
        const len = Math.min(Math.max(Math.floor(AP_LEN[i] * scale), 8), this.ap[i].length);
        if (this.aidx[i] >= len) this.aidx[i] = 0;
        const b = this.ap[i][this.aidx[i]], o = -v + b;
        this.ap[i][this.aidx[i]] = v + b * 0.5;
        this.aidx[i]++;
        v = o;
      }
      out[side] = v;
    }
    this.l = out[0]; this.r = out[1];
  }
}

export class Drums {
  constructor() {
    this.room = null; // allocated on first use (about 100 KB)
    this.v = Array.from({ length: TRACKS }, (_, i) => new DVoice(Math.imul(0x9E3779B9, i + 7) >>> 0));
    this.step = 0; this.beat = 0; this.start = 0; this.running = false; this.rnd = 0x1234567;
    this.pend = []; // {d (samples left), t, vel}
    this.kit = 1; this.hits = new Uint32Array(TRACKS);
    this.curStep = -1; this.barFired = false;
    this.ml = new Float32Array(BLOCK); this.mr = new Float32Array(BLOCK);
  }
  /** Position in beats since the drums started (bar-aligned); null while stopped. */
  clock() { return this.running ? this.beat - this.start : null; }
  trigger(track, vel) {
    track = Math.min(track, TRACKS - 1);
    if (track === 3) this.v[4].choke = 0.999; // closed hat chokes the open hat
    this.v[track].trigger(Math.min(Math.max(vel, 0), 1.5), this.kit);
    this.hits[track]++;
  }
  rnd01() { let x = this.rnd; x = (x ^ (x << 13)) >>> 0; x = (x ^ (x >>> 17)) >>> 0; x = (x ^ (x << 5)) >>> 0; this.rnd = x; return (x >>> 8) / 16777216; }

  /** Renders one block (additive into ol/or) and advances the sequencer. */
  process(s, bpm, sr, ol, or) {
    const dt = (Math.min(Math.max(bpm, 20), 300) / 60) * BLOCK / Math.max(sr, 8000);
    this.kit = Math.min(s[P.DR_KIT] | 0, KITS.length - 1);
    const run = s[P.DR_RUN] >= 0.5;
    this.barFired = false;
    for (let i = 0; i < this.pend.length;) { // humanized hits whose delay elapsed
      const p = this.pend[i]; p.d -= BLOCK;
      if (p.d <= 0) { this.pend.splice(i, 1); this.trigger(p.t, p.vel); } else i++;
    }
    if (run) {
      if (!this.running) { this.running = true; this.start = this.beat; this.step = 0; this.pend.length = 0; }
      const end = this.beat + dt, swing = s[P.DR_SWING], st = this.start;
      const tOf = (n) => st + n * 0.25 + ((n & 1) === 1 ? swing * 0.125 : 0);
      let fired = 0;
      while (tOf(this.step) < end && fired < 4) {
        fired++;
        const bit = this.step % 16;
        this.curStep = bit;
        if (bit === 0) this.barFired = true;
        for (let k = 0; k < TRACKS; k++) {
          const m = s[P.DR_T1 + k * 5] | 0;
          if ((m & (1 << bit)) === 0 || s[P.DR_M1 + k * 5] >= 0.5) continue;
          const accent = bit % 4 === 0 ? 1 : 0.88;
          let vel = s[P.DR_V1 + k * 5] * accent;
          const hv = s[P.HUM_VEL];
          if (hv > 0) vel *= 1 + (this.rnd01() - 0.5) * 2 * hv * 0.35;
          const ht = s[P.HUM_TIME];
          const delay = ht > 0 ? this.rnd01() * ht * 0.025 * sr : 0;
          if (delay < BLOCK || this.pend.length >= 48) this.trigger(k, vel);
          else this.pend.push({ d: Math.floor(delay), t: k, vel });
        }
        this.step = (this.step + 1) >>> 0;
      }
      this.beat = end;
    } else {
      if (this.running) { this.running = false; this.pend.length = 0; }
      this.curStep = -1;
      this.beat += dt;
    }
    const vol = s[P.DR_VOL] * s[P.DR_VOL] * 1.4;
    const ml = this.ml, mr = this.mr; ml.fill(0); mr.fill(0);
    for (let k = 0; k < TRACKS; k++) {
      const v = this.v[k];
      if (!v.on) continue;
      const tune = s[P.DR_TUNE1 + k * 5], dec = s[P.DR_DEC1 + k * 5];
      const gl = 1 - Math.max(PAN[k], 0), gr = 1 + Math.min(PAN[k], 0);
      for (let n = 0; n < BLOCK; n++) { const x = v.tick(k, tune, dec, sr); ml[n] += x * gl; mr[n] += x * gr; }
    }
    for (let n = 0; n < BLOCK; n++) { // gentle bus saturation
      ol[n] += Math.tanh(ml[n] * 0.9) * (vol / 0.9);
      or[n] += Math.tanh(mr[n] * 0.9) * (vol / 0.9);
    }
    const wet = s[P.DR_ROOM] * s[P.DR_ROOM];
    if (wet > 1e-4) {
      if (!this.room) this.room = new Room();
      const scale = Math.max(sr, 8000) / 44100;
      for (let n = 0; n < BLOCK; n++) {
        this.room.process((ml[n] + mr[n]) * 0.5 * 0.35, scale);
        ol[n] += this.room.l * wet * vol * 1.6; or[n] += this.room.r * wet * vol * 1.6;
      }
    }
  }
}
