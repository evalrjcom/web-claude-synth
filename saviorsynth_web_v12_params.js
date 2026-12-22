// saviorsynth_web_v12_params.js -- parameter model (port of params.rs): index constants, clamp / normalise / format helpers.
// The raw table lives in saviorsynth_web_v12_paramdata.js (generated from the Rust source).
import { PARAMDATA } from './saviorsynth_web_v12_paramdata.js';

export const VERSION = 'v12';
export const APP_ID = 'saviorsynth_web_v12';
export const APP_VERSION = '1.9.0';

export const PARAMS = PARAMDATA;
export const PARAM_COUNT = PARAMS.length;

/** key -> index (P.MASTER === 0 ...). */
export const P = Object.freeze(Object.fromEntries(PARAMS.map((p, i) => [p.k, i])));
export const indexOf = (key) => (Object.prototype.hasOwnProperty.call(P, key) ? P[key] : -1);

const nm = (k) => PARAMS[P[k]].names;
export const WT_NAMES = nm('A_WT');
export const WARP_NAMES = nm('A_WMODE');
export const MORPH_MODES = nm('A_MORPH');
export const TEX_TYPES = nm('TEX_TYPE');
export const SUB_SHAPES = nm('SUB_SHAPE');
export const NOISE_TYPES = nm('NOISE_TYPE');
export const FILTER_TYPES = nm('F_TYPE');
export const LFO_SHAPES = nm('L1_SHAPE');
export const SYNC_NAMES = nm('L1_SYNC');
export const MOD_SRCS = nm('M1_SRC');
export const MOD_DSTS = nm('M1_DST');
export const CHORD_MODES = nm('CH_MODE');
export const SCALES = nm('CH_SCALE');
export const PROG_PATS = nm('PR_PAT');
export const ARP_PATS = nm('AR_PAT');
export const ARP_RATES = nm('AR_RATE');
export const DRUM_KITS = nm('DR_KIT');
export const LOOP_BARS = nm('LP_BARS');
export const NOTE_NAMES = nm('KEY_ROOT');

export const N_TABLES = 16; // factory wavetables; indices 16..31 are the user slots
export const N_USER = 16;

// Parameter groups (ui.rs semantics)
const key = (i) => PARAMS[i].k;
export const isGlobal = (i) => { const k = key(i); return k === 'BPM' || k === 'TRANSPOSE' || k === 'KEY_ROOT' || k === 'KEY_SCALE' || k.startsWith('DR_') || k.startsWith('LP_') || k.startsWith('HUM_'); };
export const isPerf = (i) => { const k = key(i); return k.startsWith('CH_') || k.startsWith('PR_') || k.startsWith('AR_'); };
export const isSession = (i) => { const k = key(i); return k === 'TRANSPOSE' || k === 'KEY_ROOT' || k === 'KEY_SCALE' || k.startsWith('SPLIT_') || k.startsWith('LAYER_'); };
export const isSound = (i) => !isGlobal(i) && !isPerf(i) && !isSession(i);
export const carriesPerf = (cat) => cat === 'Chords' || cat === 'Progressions' || cat === 'Arps' || cat === 'Beats' || cat === 'User';

export const isDiscrete = (i) => { const k = PARAMS[i].kind; return k === 'int' || k === 'enum' || k === 'bool'; };

/** Clamp + sanitise (NaN/inf -> default, discrete -> rounded). */
export function clampParam(i, v) {
  const p = PARAMS[i];
  if (!Number.isFinite(v)) v = p.def;
  v = Math.min(p.max, Math.max(p.min, v));
  if (p.kind === 'int' || p.kind === 'enum' || p.kind === 'bool') v = Math.round(v);
  return v;
}
export function toNorm(i, v) {
  const p = PARAMS[i];
  const n = p.kind === 'exp' ? Math.log(Math.max(v, p.min) / p.min) / Math.log(p.max / p.min) : (v - p.min) / (p.max - p.min);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0;
}
export function fromNorm(i, n) {
  const p = PARAMS[i];
  n = Math.min(1, Math.max(0, n));
  const v = p.kind === 'exp' ? p.min * Math.pow(p.max / p.min, n) : p.min + n * (p.max - p.min);
  return clampParam(i, v);
}
const NN = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export function formatParam(i, v) {
  const p = PARAMS[i];
  if (p.kind === 'enum') return p.names[Math.min(p.names.length - 1, Math.max(0, Math.round(v)))];
  if (p.kind === 'bool') return v >= 0.5 ? 'On' : 'Off';
  const sgn = (x) => (x >= 0 ? '+' : '') + x.toFixed(0);
  switch (p.u) {
    case 'pct': return (v * 100).toFixed(0) + '%';
    case 'signed': return sgn(v * 100) + '%';
    case 'hz': return v >= 1000 ? (v / 1000).toFixed(2) + ' kHz' : v >= 100 ? v.toFixed(0) + ' Hz' : v.toFixed(2) + ' Hz';
    case 'sec': return v < 0.1 ? (v * 1000).toFixed(1) + ' ms' : v < 1 ? (v * 1000).toFixed(0) + ' ms' : v.toFixed(2) + ' s';
    case 'cents': return sgn(v) + ' ct';
    case 'semi': return sgn(v) + ' st';
    case 'oct': return sgn(v);
    case 'ms': return v.toFixed(1) + ' ms';
    case 'bpm': return v.toFixed(0) + ' bpm';
    case 'int': return v.toFixed(0);
    case 'note': { const n = Math.min(127, Math.max(0, Math.round(v))); return NN[n % 12] + (Math.floor(n / 12) - 1); }
    default: return v.toFixed(2);
  }
}

export const defaultPatch = () => Float32Array.from(PARAMS, (p) => p.def);

// ---- parameter-group tables used by the engine
const grp = (names) => names.map((k) => P[k]);
export const OSC = [0, 1].map((o) => {
  const x = o ? 'B' : 'A', g = (s) => P[`${x}_${s}`];
  return { on: g('ON'), wt: g('WT'), pos: g('POS'), wmode: g('WMODE'), warp: g('WARP'), oct: g('OCT'), semi: g('SEMI'), fine: g('FINE'), uni: g('UNI'), det: g('DET'), blend: g('BLEND'), phase: g('PHASE'), rand: g('RAND'), level: g('LEVEL'), pan: g('PAN'), spread: g('SPREAD'), morph: g('MORPH'), fmin: g('FMIN'), fb: g('FB') };
});
export const ENV = [1, 2, 3].map((e) => ({ a: P[`E${e}_A`], h: P[`E${e}_H`], d: P[`E${e}_D`], s: P[`E${e}_S`], r: P[`E${e}_R`] }));
export const LFO = [1, 2, 3, 4].map((l) => ({ shape: P[`L${l}_SHAPE`], rate: P[`L${l}_RATE`], sync: P[`L${l}_SYNC`], trig: P[`L${l}_TRIG`], fade: P[`L${l}_FADE`] }));
export const MODS = [1, 2, 3, 4, 5, 6, 7, 8].map((m) => ({ src: P[`M${m}_SRC`], dst: P[`M${m}_DST`], amt: P[`M${m}_AMT`] }));
export const SYNC_BEATS = [0, 4, 2, 1, 0.5, 0.25, 2 / 3, 1 / 3, 1 / 6, 1.5, 0.75, 0.375];
// modulation destination ids (index into MOD_DSTS)
export const MD = { NONE: 0, A_POS: 1, B_POS: 2, A_WARP: 3, B_WARP: 4, A_PITCH: 5, B_PITCH: 6, A_LEVEL: 7, B_LEVEL: 8, SUB: 9, NOISE: 10, CUT: 11, RES: 12, DRIVE: 13, DETUNE: 14, PAN: 15, AMP: 16, COUNT: 17 };
export { grp };
