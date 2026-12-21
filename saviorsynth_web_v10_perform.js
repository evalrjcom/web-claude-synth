// saviorsynth_web_v10_perform.js -- performance stage (port of perform.rs): one-key chords, scale-degree chords,
// progressions and the arpeggiator. Sits between incoming note events and the voice engine; runs once per render block.
import { P } from './saviorsynth_web_v10_params.js';

export const BLOCK_SAMPLES = 16;
const MAXN = 32, MAXS = 96, MAXKEYS = 16, MAXOUT = 160;

export const SCALE_IV = [
  [0, 2, 4, 5, 7, 9, 11], [0, 2, 3, 5, 7, 8, 10], [0, 2, 3, 5, 7, 9, 10], [0, 2, 4, 5, 7, 9, 10], [0, 2, 3, 5, 7, 8, 11],
];
export const PROG = [
  [0, 3, 4, 0], [0, 4, 5, 3], [1, 4, 0, 0], [0, 5, 3, 4], [5, 3, 0, 4], [0, 1, 3, 0], [0, 3, 1, 4], [0, 2, 3, 4], [0, 1, 3, 4], [0, 6, 5, 4],
];
const PROG_BEATS = [8, 4, 2, 1];
const ARP_BEATS = [1, 0.5, 0.25, 0.125, 1 / 3, 1 / 6, 0.75, 0.375];

/** Sorted, de-duplicated note list with fixed capacity. */
class Notes {
  constructor() { this.n = 0; this.v = new Int32Array(MAXS); }
  copy(o) { this.n = o.n; this.v.set(o.v); return this; }
  push(x, cap) { if (this.n < Math.min(cap, MAXS)) this.v[this.n++] = x; }
  sortDedup() {
    const v = this.v;
    for (let i = 1; i < this.n; i++) { const x = v[i]; let j = i; while (j > 0 && v[j - 1] > x) { v[j] = v[j - 1]; j--; } v[j] = x; }
    let w = 0;
    for (let r = 0; r < this.n; r++) if (w === 0 || v[w - 1] !== v[r]) v[w++] = v[r];
    this.n = w;
  }
  /** Raise the lowest k notes by an octave (k-th inversion). Wraps for k >= n. */
  invert(k) {
    if (this.n < 2) return;
    const times = k % this.n;
    for (let i = 0; i < times; i++) { this.v[0] += 12; this.sortDedup(); if (this.n < 2) break; }
  }
  has(x) { for (let i = 0; i < this.n; i++) if (this.v[i] === x) return true; return false; }
}
const pos = (sc, k) => sc[k % 7] + 12 * Math.floor(k / 7);
const QUAL = [[4, 7, 11], [3, 7, 10], [3, 6, 9], [4, 8, 10]];

/** Builds one chord into `n`; returns the chord-root offset. mode 1 = One-Key, 2/3 = diatonic degree. */
export function buildChord(s, mode, deg, n) {
  const sc = SCALE_IV[Math.min(s[P.CH_SCALE] | 0, 4)];
  const ext = Math.min(s[P.CH_EXT] | 0, 9);
  let t0, t3, t5, t7;
  if (mode === 1) { [t3, t5, t7] = QUAL[Math.min(s[P.CH_QUAL] | 0, 3)]; t0 = 0; }
  else { const d = Math.min(deg, 6); t0 = pos(sc, d); t3 = pos(sc, d + 2); t5 = pos(sc, d + 4); t7 = pos(sc, d + 6); }
  n.n = 0;
  const cap = MAXN;
  switch (ext) {
    case 0: n.push(t0, cap); n.push(t3, cap); n.push(t5, cap); break;
    case 1: n.push(t0, cap); n.push(t0 + 2, cap); n.push(t5, cap); break;
    case 2: n.push(t0, cap); n.push(t0 + 5, cap); n.push(t5, cap); break;
    case 3: n.push(t0, cap); n.push(t3, cap); n.push(t5, cap); n.push(t0 + 9, cap); break;
    case 4: n.push(t0, cap); n.push(t3, cap); n.push(t5, cap); n.push(t7, cap); break;
    case 5: n.push(t0, cap); n.push(t3, cap); n.push(t5, cap); n.push(t0 + 10, cap); break;
    case 6: n.push(t0, cap); n.push(t3, cap); n.push(t5, cap); n.push(t7, cap); n.push(t0 + 14, cap); break;
    case 7: n.push(t0, cap); n.push(t3, cap); n.push(t5, cap); n.push(t0 + 14, cap); break;
    case 8: n.push(t0, cap); n.push(t0 + 7, cap); n.push(t0 + 12, cap); break;
    default: n.push(t0, cap); n.push(t0 + 12, cap);
  }
  n.sortDedup();
  n.invert(Math.min(s[P.CH_INV] | 0, 3));
  if (s[P.CH_OPEN] >= 0.5 && n.n >= 3) { n.v[n.n - 2] -= 12; n.sortDedup(); } // drop-2 open voicing
  if (s[P.CH_BASS] >= 0.5) { n.push(t0 - 12, cap); n.sortDedup(); }
  return t0;
}

/** Pattern step -> index into an ascending sequence of m notes. Returns [index, cycleLength]. */
function patIndex(pat, m, step, st) {
  m = Math.max(m, 1);
  const s = step, conv = (k) => (k % 2 === 0 ? k >> 1 : m - 1 - (k >> 1));
  let i, l;
  switch (pat) {
    case 0: i = s % m; l = m; break;
    case 1: i = m - 1 - s % m; l = m; break;
    case 2: { l = Math.max(2 * m - 2, 1); const k = s % l; i = k < m ? k : 2 * m - 2 - k; break; }
    case 3: { l = Math.max(2 * m - 2, 1); const k = s % l; i = m - 1 - (k < m ? k : 2 * m - 2 - k); break; }
    case 4: { l = 2 * m; const k = s % l; i = k < m ? k : 2 * m - 1 - k; break; }
    case 5: i = s % m; l = m; break; // "Played": unsorted source handled by the caller
    case 6: { let x = st.rnd; x = (x ^ (x << 13)) >>> 0; x = (x ^ (x >>> 17)) >>> 0; x = (x ^ (x << 5)) >>> 0; st.rnd = x; i = (x >>> 8) % m; l = m; break; }
    case 7: i = conv(s % m); l = m; break;
    case 8: i = conv(m - 1 - s % m); l = m; break;
    case 9: if (m < 2) { i = 0; l = 1; } else { l = 2 * (m - 1); const k = s % l; i = k % 2 === 0 ? 0 : 1 + ((k >> 1) % (m - 1)); } break;
    case 10: if (m < 2) { i = 0; l = 1; } else { l = 2 * (m - 1); const k = s % l; i = k % 2 === 0 ? m - 1 : (k >> 1) % (m - 1); } break;
    case 11: { l = 3 * Math.max(m - 1, 1); const k = s % l; i = Math.min(Math.floor(k / 3) + [0, 1, 0][k % 3], m - 1); break; }
    case 12: { const k = s % 4; i = [0, m - 1, Math.min(1, m - 1), m - 1][k]; l = 4; break; }
    default: i = 0; l = 1;
  }
  return [Math.min(i, m - 1), Math.max(l, 1)];
}

export class Performer {
  constructor() {
    this.held = []; this.src = []; // [[note, vel]...] physical keys in press order / effective source (differs while latched)
    this.owned = []; // notes this stage currently holds on in the engine
    this.ovel = 100;
    this.pend = []; // humanized note-ons waiting {d, note, vel}
    this.out = []; // events produced by process(): {on, note, vel}
    this.beat = 0; this.start = 0; this.step = 0; this.cycle = 0; this.gateOff = -1; this.running = false; this.rnd = 0x2545F491;
    this.infoRoot = -1; this.infoMask = 0;
    this.sync = null; this.synced = false; // external beat clock (drum machine)
    this._all = new Notes(); this._shape = new Notes(); this._seq = new Notes(); this._c = new Notes();
  }
  /** Instrument change: forget which notes we think are sounding so the next block re-triggers them (keys / clock stay). */
  resync() { this.owned.length = 0; this.pend.length = 0; this.gateOff = -1; }
  reset() { this.held.length = 0; this.src.length = 0; this.running = false; }

  trackOn(n, v, latch) {
    if (latch && this.held.length === 0) { this.src.length = 0; this.running = false; } // new gesture replaces the latched set
    let i = this.held.findIndex((k) => k[0] === n); if (i >= 0) this.held.splice(i, 1);
    if (this.held.length === MAXKEYS) this.held.shift();
    this.held.push([n, v]);
    i = this.src.findIndex((k) => k[0] === n); if (i >= 0) this.src.splice(i, 1);
    if (this.src.length === MAXKEYS) this.src.shift();
    if (this.src.length === 0) this.running = false;
    this.src.push([n, v]);
  }
  trackOff(n, latch) {
    let i = this.held.findIndex((k) => k[0] === n); if (i >= 0) this.held.splice(i, 1);
    if (!latch) { i = this.src.findIndex((k) => k[0] === n); if (i >= 0) this.src.splice(i, 1); }
  }
  /** Latch switched off: drop the latched set unless keys are really held. */
  unlatch() { this.src = this.held.map((k) => k.slice()); }

  emit(on, note, vel) {
    if (note < 0 || note > 127 || this.out.length >= MAXOUT) return;
    if (on) { if (this.owned.length < 64 && !this.owned.includes(note)) this.owned.push(note); }
    else { const i = this.owned.indexOf(note); if (i >= 0) this.owned.splice(i, 1); }
    this.out.push({ on, note, vel });
  }
  releaseOwned() {
    this.pend.length = 0;
    while (this.owned.length > 0 && this.out.length < MAXOUT) this.emit(false, this.owned[this.owned.length - 1], 0);
  }
  rnd01() { let x = this.rnd; x = (x ^ (x << 13)) >>> 0; x = (x ^ (x >>> 17)) >>> 0; x = (x ^ (x << 5)) >>> 0; this.rnd = x; return (x >>> 8) / 16777216; }
  isPending(note) { return this.pend.some((p) => p.note === note); }

  /** Note-on with optional humanization (late timing + velocity spread). maxDelay (samples) keeps it inside the note's step. */
  emitOnH(note, vel, s, sr, maxDelay) {
    const ht = s[P.HUM_TIME], hv = s[P.HUM_VEL];
    const v = hv > 0 ? Math.min(127, Math.max(1, Math.floor(vel * (1 + (this.rnd01() - 0.5) * 2 * hv * 0.3)))) : vel;
    const delay = ht > 0 ? Math.min(this.rnd01() * ht * 0.035 * sr, Math.max(maxDelay, 0)) : 0;
    if (delay < BLOCK_SAMPLES || this.pend.length >= 64 || note < 0 || note > 127) this.emit(true, note, v);
    else this.pend.push({ d: Math.floor(delay), note, vel: v });
  }

  /** Chord shape (absolute MIDI notes, ascending) for the current source keys into this._all; sets rootMask. */
  shape(s, deg) {
    const mode = Math.min(s[P.CH_MODE] | 0, 3), all = this._all;
    all.n = 0;
    let root = -1, mask = 0;
    if (mode === 0) { for (const k of this.src) all.push(k[0], MAXN); }
    else if (mode === 1) {
      for (let i = 0; i < Math.min(this.src.length, 8); i++) {
        const k = this.src[i], c = this._c, t0 = buildChord(s, 1, 0, c);
        for (let j = 0; j < c.n; j++) all.push(k[0] + c.v[j], MAXN);
        if (i === 0) { root = k[0] + t0; mask = chordMask(c, t0); }
      }
    } else if (this.src.length > 0) {
      const tonic = this.src[this.src.length - 1][0], c = this._c, t0 = buildChord(s, mode, deg, c);
      for (let j = 0; j < c.n; j++) all.push(tonic + c.v[j], MAXN);
      root = tonic + t0; mask = chordMask(c, t0);
    }
    all.sortDedup();
    this._root = root; this._mask = mask;
    return all;
  }

  /** Advances one render block; events are left in this.out. */
  process(s, bpm, sr) {
    this.out.length = 0;
    const mode = Math.min(s[P.CH_MODE] | 0, 3), arp = s[P.AR_ON] >= 0.5;
    if ((mode === 0 && !arp) || this.src.length === 0) this.pend.length = 0;
    for (let i = 0; i < this.pend.length;) { // humanized notes whose delay elapsed
      const p = this.pend[i]; p.d -= BLOCK_SAMPLES;
      if (p.d <= 0) { this.pend.splice(i, 1); this.emit(true, p.note, p.vel); } else i++;
    }
    const dt = (Math.min(Math.max(bpm, 20), 300) / 60) * BLOCK_SAMPLES / Math.max(sr, 8000);
    const ext = this.sync; this.sync = null;
    if ((ext !== null) !== this.synced) { this.synced = ext !== null; this.running = false; this.gateOff = -1; }
    if (ext !== null) this.beat = ext;
    if ((mode === 0 && !arp) || this.src.length === 0) { this.releaseOwned(); this.running = false; this.beat += dt; this.infoRoot = -1; return this.out.length; }
    if (!this.running) {
      this.running = true; this.start = this.beat; this.step = 0; this.cycle = 0; this.gateOff = -1;
      if (this.synced) { // auto-quantize the start to the drum grid
        const q = mode === 3 ? Math.min(PROG_BEATS[Math.min(s[P.PR_LEN] | 0, 3)], 4) : arp ? ARP_BEATS[Math.min(s[P.AR_RATE] | 0, 7)] : 0;
        if (q > 0) this.start = Math.max(Math.ceil(this.beat / q - 1e-9), 0) * q;
      }
    }
    const end = this.beat + dt;
    if (this.synced && this.start >= end) { this.releaseOwned(); this.beat = end; return this.out.length; }

    let deg = Math.min(s[P.CH_DEG] | 0, 6);
    if (mode === 3) {
      const len = PROG_BEATS[Math.min(s[P.PR_LEN] | 0, 3)];
      const ps = Math.floor(Math.max(this.beat - this.start, 0) / len) % 4;
      const pat = Math.min(s[P.PR_PAT] | 0, 10);
      deg = pat >= 10 ? Math.min(s[P.PR_S1 + ps] | 0, 6) : PROG[pat][ps];
    }
    const base = this.shape(s, deg);
    this.infoRoot = this._root; this.infoMask = this._mask;
    this.ovel = Math.max(this.src[this.src.length - 1][1], 1);
    const vel = this.ovel;

    if (!arp) { // sustained chord: diff the desired note set against what is sounding (or about to sound)
      for (let i = 0; i < this.owned.length && this.out.length < MAXOUT;) { const n = this.owned[i]; if (!base.has(n)) this.emit(false, n, 0); else i++; }
      for (let j = 0; j < this.pend.length;) { if (base.has(this.pend[j].note)) j++; else this.pend.splice(j, 1); }
      for (let j = 0; j < base.n; j++) {
        const n = base.v[j];
        if (!this.owned.includes(Math.min(127, Math.max(0, n))) && !this.isPending(n)) this.emitOnH(n, vel, s, sr, sr * 0.1);
      }
      this.beat = end;
      return this.out.length;
    }

    // ---- arpeggiator
    const l = ARP_BEATS[Math.min(s[P.AR_RATE] | 0, 7)], swing = s[P.AR_SWING], st = this.start;
    const tOf = (n) => st + n * l + ((n & 1) === 1 ? swing * l * 0.5 : 0);
    if (this.gateOff >= 0 && this.gateOff < this.beat) { this.releaseOwned(); this.gateOff = -1; }
    const octs = Math.min(s[P.AR_OCT] | 0, 3) + 1, pat = Math.min(s[P.AR_PAT] | 0, 13), invm = Math.min(s[P.AR_INVM] | 0, 3);
    let fired = 0;
    while (tOf(this.step) < end && fired < 4) {
      fired++;
      this.releaseOwned();
      const shape = this._shape.copy(base);
      if (pat === 5 && mode === 0) { shape.n = 0; for (const k of this.src) shape.push(k[0], MAXN); } // "Played": key-press order
      else if (shape.n > 1 && invm !== 0) {
        const n = shape.n;
        let k;
        if (invm === 1) k = this.cycle % n;
        else if (invm === 2) k = (n - this.cycle % n) % n;
        else { const p = this.cycle % Math.max(2 * n - 2, 1); k = p < n ? p : 2 * n - 2 - p; }
        shape.invert(k);
      }
      const seq = this._seq; seq.n = 0;
      for (let o = 0; o < octs; o++) for (let j = 0; j < shape.n; j++) { const x = shape.v[j] + 12 * o; if (x <= 127) seq.push(x, MAXS); }
      if (seq.n === 0) { this.step++; continue; }
      const acc = s[P.AR_ACC];
      const accent = this.step % 4 === 0 ? 1 + 0.3 * acc : 1 - 0.15 * acc;
      const v = Math.min(127, Math.max(1, Math.floor(vel * accent)));
      const [idx, cycLen] = patIndex(pat, seq.n, this.step, this);
      const stepSamples = (l * 60 / Math.min(Math.max(bpm, 20), 300)) * sr, maxd = stepSamples * 0.45;
      if (pat === 13) { for (let j = 0; j < shape.n; j++) this.emitOnH(shape.v[j], v, s, sr, maxd); }
      else this.emitOnH(seq.v[idx], v, s, sr, maxd);
      const hg = s[P.HUM_GATE];
      const gate = hg > 0 ? Math.min(1, Math.max(0.02, s[P.AR_GATE] * (1 + (this.rnd01() - 0.5) * hg * 0.8))) : s[P.AR_GATE];
      this.gateOff = tOf(this.step) + gate * l;
      this.step++;
      if (this.step % cycLen === 0) this.cycle++;
    }
    if (this.gateOff >= 0 && this.gateOff < end) { this.releaseOwned(); this.gateOff = -1; }
    this.beat = end;
    return this.out.length;
  }
}

function chordMask(c, t0) {
  let m = 0;
  for (let j = 0; j < c.n; j++) { const d = c.v[j] - t0; if (d >= 0 && d < 24) m |= 1 << d; }
  return m >>> 0;
}

const NN = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
/** Human-readable chord name from a root note and interval mask. */
export function chordName(root, mask) {
  if (root < 0 || root > 127) return '';
  const has = (d) => (mask & (1 << d)) !== 0;
  let s = NN[root % 12];
  if (has(7) && has(12) && !has(3) && !has(4)) return s + '5';
  if (has(2) && !has(3) && !has(4)) return s + 'sus2' + (has(10) ? '7' : '');
  if (has(5) && !has(3) && !has(4)) return s + 'sus4' + (has(10) ? '7' : '');
  const minor = has(3);
  if (minor && has(6) && !has(7)) return s + (has(9) ? 'dim7' : 'dim');
  if (has(4) && has(8) && !has(7)) return s + 'aug';
  if (minor) s += 'm';
  if (has(14)) s += has(10) ? '9' : has(11) ? 'maj9' : 'add9';
  else if (has(11)) s += 'maj7';
  else if (has(10)) s += '7';
  else if (has(9)) s += '6';
  return s;
}
