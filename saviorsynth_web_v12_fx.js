// saviorsynth_web_v12_fx.js -- master FX chain (port of fx.rs): distortion -> chorus -> ping-pong delay -> reverb -> DC blocker.
import { P, SYNC_BEATS } from './saviorsynth_web_v12_params.js';
import { flush, tanhFast, Over4 } from './saviorsynth_web_v12_dsp.js';

class Comb {
  constructor(n) { this.buf = new Float32Array(Math.max(1, n)); this.pos = 0; this.store = 0; }
  tick(x, fb, damp) {
    const out = this.buf[this.pos];
    this.store = flush(out * (1 - damp) + this.store * damp);
    this.buf[this.pos] = flush(x + this.store * fb);
    if (++this.pos >= this.buf.length) this.pos = 0;
    return out;
  }
}
class Allpass {
  constructor(n) { this.buf = new Float32Array(Math.max(1, n)); this.pos = 0; }
  tick(x) {
    const b = this.buf[this.pos], out = -x + b;
    this.buf[this.pos] = flush(x + b * 0.5);
    if (++this.pos >= this.buf.length) this.pos = 0;
    return out;
  }
}
const COMB_LEN = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
const ALLP_LEN = [556, 441, 341, 225];
const nextPow2 = (n) => { let p = 1; while (p < n) p <<= 1; return p; };

export class Fx {
  constructor(sr) {
    this.sr = sr;
    this.d_on = false; this.d_type = 0; this.d_gain = 1; this.d_drive = 0; this.d_mix = 1; this.d_comp = 1;
    this.dec_cnt = [0, 0]; this.dec_hold = [0, 0];
    this.ov = [new Over4(), new Over4()]; this.dry_dl = [new Float32Array(32), new Float32Array(32)]; this.dry_pos = 0;
    this.c_on = false; this.c_rate = 0.6; this.c_depth = 0.5; this.c_delay = 12; this.c_mix = 0.4;
    const chN = nextPow2(Math.floor(0.06 * sr));
    this.ch_buf = [new Float32Array(chN), new Float32Array(chN)]; this.ch_mask = chN - 1; this.ch_pos = 0; this.ch_ph = 0;
    const dlN = Math.floor(2.1 * sr) + 8;
    this.dl_on = false; this.dl_target = 0.3 * sr; this.dl_cur = 0.3 * sr; this.dl_fb = 0.3; this.dl_lp_a = 0.5; this.dl_mix = 0.3; this.dl_pp = true;
    this.dl_buf = [new Float32Array(dlN), new Float32Array(dlN)]; this.dl_pos = 0; this.dl_lp = [0, 0];
    this.r_on = false; this.r_fb = 0.8; this.r_damp = 0.4; this.r_mix = 0.2;
    const sc = sr / 44100;
    const mkC = (extra) => COMB_LEN.map((n) => new Comb(Math.floor((n + extra) * sc)));
    const mkA = (extra) => ALLP_LEN.map((n) => new Allpass(Math.floor((n + extra) * sc)));
    this.combs = [mkC(0), mkC(23)]; this.allp = [mkA(0), mkA(23)];
    this.dc_x = [0, 0]; this.dc_y = [0, 0];
    this.wet = [0, 0];
    this.outL = 0; this.outR = 0;
    this._curve = (v) => Fx.curve(this.d_type, this.d_gain, v); // one closure for the oversampled shaper (no per-sample allocation)
  }

  beginBlock(s, bpm) {
    this.d_on = s[P.D_ON] >= 0.5;
    this.d_type = s[P.D_TYPE] | 0;
    this.d_drive = s[P.D_DRIVE];
    this.d_gain = 1 + this.d_drive * this.d_drive * 60 + this.d_drive * 2;
    this.d_mix = s[P.D_MIX];
    this.d_comp = 1 / (1 + this.d_drive * 1.3);
    this.c_on = s[P.C_ON] >= 0.5;
    this.c_rate = s[P.C_RATE]; this.c_depth = s[P.C_DEPTH]; this.c_delay = s[P.C_DELAY]; this.c_mix = s[P.C_MIX];
    this.dl_on = s[P.DL_ON] >= 0.5;
    const sync = Math.min(s[P.DL_SYNC] | 0, 11);
    const secs = sync > 0 ? SYNC_BEATS[sync] * 60 / Math.max(bpm, 1) : s[P.DL_TIME];
    this.dl_target = Math.max(Math.min(Math.max(secs, 0.01), 1.95) * this.sr, 2);
    this.dl_fb = s[P.DL_FB];
    this.dl_lp_a = 1 - Math.exp(-2 * Math.PI * s[P.DL_TONE] / this.sr);
    this.dl_mix = s[P.DL_MIX];
    this.dl_pp = s[P.DL_PP] >= 0.5;
    this.r_on = s[P.R_ON] >= 0.5;
    this.r_fb = 0.7 + 0.28 * s[P.R_SIZE];
    this.r_damp = 0.05 + 0.85 * s[P.R_DAMP];
    this.r_mix = s[P.R_MIX];
  }

  static curve(ty, g, x) {
    switch (ty) {
      case 0: return tanhFast(x * g);
      case 1: { const y = x * g; return y < -1 ? -1 : y > 1 ? 1 : y; }
      case 2: { const y = x * g; const t = (((y + 1) % 4) + 4) % 4; return t < 2 ? t - 1 : 3 - t; }
      default: return tanhFast(x * g * 0.8 + 0.3) - tanhFast(0.3);
    }
  }

  shape(ch, x) {
    if (this.d_type <= 3) return this.ov[ch].process(x, this._curve);
    if (this.d_type === 4) {
      const bits = 16 - this.d_drive * 14, lv = Math.pow(2, Math.max(bits, 2)) * 0.5;
      return Math.round(x * lv) / lv;
    }
    const n = 1 + this.d_drive * this.d_drive * 40;
    this.dec_cnt[ch] += 1;
    if (this.dec_cnt[ch] >= n) { this.dec_cnt[ch] -= n; this.dec_hold[ch] = x; }
    return this.dec_hold[ch];
  }

  /** Processes one stereo frame; result in this.outL / this.outR. */
  process(l, r) {
    if (this.d_on) {
      const lat = this.d_type <= 3 ? Over4.latency() : 0;
      let dl = l, dr = r;
      this.dry_dl[0][this.dry_pos] = l; this.dry_dl[1][this.dry_pos] = r;
      if (lat > 0) { const i = (this.dry_pos + 32 - lat) & 31; dl = this.dry_dl[0][i]; dr = this.dry_dl[1][i]; }
      this.dry_pos = (this.dry_pos + 1) & 31;
      const wl = this.shape(0, l) * this.d_comp, wr = this.shape(1, r) * this.d_comp;
      l = dl + (wl - dl) * this.d_mix; r = dr + (wr - dr) * this.d_mix;
    }
    { // chorus (the buffer is always fed so switching it on is click-free)
      const p = this.ch_pos;
      this.ch_buf[0][p] = l; this.ch_buf[1][p] = r;
      if (this.c_on) {
        this.ch_ph += this.c_rate / this.sr; if (this.ch_ph >= 1) this.ch_ph -= 1;
        for (let ch = 0; ch < 2; ch++) {
          let acc = 0;
          for (let tap = 0; tap < 2; tap++) {
            const off = ch * 0.25 + tap * 0.5;
            const lfo = Math.sin(2 * Math.PI * (this.ch_ph + off));
            const dms = Math.max(this.c_delay + this.c_depth * 8 * lfo, 0.5);
            const d = dms * 0.001 * this.sr;
            const rp = p - d, ri = Math.floor(rp), fr = rp - ri;
            const i0 = ((ri % (this.ch_mask + 1)) + this.ch_mask + 1) % (this.ch_mask + 1), i1 = (i0 + 1) & this.ch_mask;
            acc += this.ch_buf[ch][i0] * (1 - fr) + this.ch_buf[ch][i1] * fr;
          }
          this.wet[ch] = acc * 0.5;
        }
        l = l * (1 - this.c_mix * 0.5) + this.wet[0] * this.c_mix;
        r = r * (1 - this.c_mix * 0.5) + this.wet[1] * this.c_mix;
      }
      this.ch_pos = (p + 1) & this.ch_mask;
    }
    if (this.dl_on) {
      this.dl_cur += (this.dl_target - this.dl_cur) * 0.0004;
      const n = this.dl_buf[0].length;
      const rp = this.dl_pos - this.dl_cur, ri = Math.floor(rp), fr = rp - ri;
      const i0 = ((ri % n) + n) % n, i1 = i0 + 1 >= n ? 0 : i0 + 1;
      const dl = this.dl_buf[0][i0] * (1 - fr) + this.dl_buf[0][i1] * fr;
      const dr = this.dl_buf[1][i0] * (1 - fr) + this.dl_buf[1][i1] * fr;
      this.dl_lp[0] = flush(this.dl_lp[0] + (dl - this.dl_lp[0]) * this.dl_lp_a);
      this.dl_lp[1] = flush(this.dl_lp[1] + (dr - this.dl_lp[1]) * this.dl_lp_a);
      let wl, wr;
      if (this.dl_pp) { wl = (l + r) * 0.5 + this.dl_lp[1] * this.dl_fb; wr = this.dl_lp[0] * this.dl_fb; }
      else { wl = l + this.dl_lp[0] * this.dl_fb; wr = r + this.dl_lp[1] * this.dl_fb; }
      this.dl_buf[0][this.dl_pos] = flush(tanhFast(wl)); this.dl_buf[1][this.dl_pos] = flush(tanhFast(wr));
      if (++this.dl_pos >= n) this.dl_pos = 0;
      l += dl * this.dl_mix; r += dr * this.dl_mix;
    }
    if (this.r_on) {
      const inp = (l + r) * 0.5 * 0.015;
      let wl = 0, wr = 0;
      for (const c of this.combs[0]) wl += c.tick(inp, this.r_fb, this.r_damp);
      for (const c of this.combs[1]) wr += c.tick(inp, this.r_fb, this.r_damp);
      for (const a of this.allp[0]) wl = a.tick(wl);
      for (const a of this.allp[1]) wr = a.tick(wr);
      l = l * (1 - this.r_mix * 0.4) + wl * 3 * this.r_mix;
      r = r * (1 - this.r_mix * 0.4) + wr * 3 * this.r_mix;
    }
    const ol = l - this.dc_x[0] + 0.9995 * this.dc_y[0]; this.dc_x[0] = l; this.dc_y[0] = flush(ol);
    const or = r - this.dc_x[1] + 0.9995 * this.dc_y[1]; this.dc_x[1] = r; this.dc_y[1] = flush(or);
    this.outL = ol; this.outR = or;
  }
}
