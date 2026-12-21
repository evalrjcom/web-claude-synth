// saviorsynth_web_v10_worklet.js - AudioWorklet host for the saviorsynth engine (saviorsynth_web_v10).
// The main thread talks to it only through plain messages; nothing here touches the DOM.
import { WaveBank, N_TABLES } from './saviorsynth_web_v10_wavetable.js';
import { Engine, EV } from './saviorsynth_web_v10_engine.js';
import { PARAM_COUNT } from './saviorsynth_web_v10_params.js';
import { makeProbe } from './saviorsynth_web_v10_loudness.js';

const BANK_TABLE_LEN = 32 * 10 * 2048;
const USER_TABLE_LEN = 32 * 10 * 2048; // frames x mips x table size; anything else would read out of range (v2 check)

const STATUS_EVERY = 2048;   // samples between status posts (~23 Hz at 48 kHz)
const REC_CHUNK = 8192;      // frames per recording chunk

class SaviorSynthProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.engine = null; this.sinceStatus = 0; this.pending = []; this.visible = true;
    this.job = null; this.bank = null; // background loudness probe (one at a time; a newer request replaces an older one)
    this.rec = null; this.recL = null; this.recR = null; this.recFill = 0;
    this.port.onmessage = (e) => this.onMsg(e.data);
  }

  onMsg(m) {
    if (!m || typeof m.type !== 'string') return;
    if (m.type === 'init') return this.init(m.tables);
    if (!this.engine) { if (this.pending.length < 2048) this.pending.push(m); return; }
    this.apply(m);
  }

  /** `tables` = bank built by the page's worker (transferred, zero-copy); without it (worker unavailable) the bank is generated here (~0.5 s). */
  init(tables) {
    try {
      let bank;
      if (Array.isArray(tables) && tables.length === N_TABLES && tables.every((t) => t instanceof Float32Array && t.length === BANK_TABLE_LEN)) { bank = new WaveBank(); bank.tables = tables; }
      else bank = WaveBank.generate();
      this.bank = bank; this.engine = new Engine(sampleRate, bank);
      new Engine(sampleRate, bank); // warm-up: keeps the first loudness probe (which builds an engine) from costing audio-thread time
      for (const m of this.pending) this.apply(m);
      this.pending.length = 0;
      this.engine.snapNow();
      this.port.postMessage({ type: 'ready', sampleRate });
    } catch (err) {
      this.port.postMessage({ type: 'error', message: String(err && err.stack || err) });
    }
  }

  apply(m) {
    const en = this.engine;
    switch (m.type) {
      case 'p': en.setParam(m.i | 0, +m.v); break;
      case 'patch': en.loadPatch(m.v); if (m.snap) en.snapNow(); break;
      case 'on': en.noteOn(m.n | 0, m.v | 0); break;
      case 'off': en.noteOff(m.n | 0); break;
      case 'alloff': en.push({ k: EV.AllOff }); break;
      case 'sound': en.push({ k: EV.SoundChange }); break;
      case 'sustain': en.push({ k: EV.Sustain, b: !!m.on }); break;
      case 'bend': en.setBend(+m.v); break;
      case 'mod': en.setMod(+m.v); break;
      case 'loop': en.push({ k: EV.Loop, c: m.c | 0 }); break;
      case 'drum': en.push({ k: EV.Drum, t: m.t | 0, v: m.v | 0 }); break;
      case 'usertable': en.setUserTable(m.slot | 0, m.data instanceof Float32Array && m.data.length === USER_TABLE_LEN ? m.data : null); break;
      case 'rec': this.setRec(!!m.on); break;
      case 'trim': en.setTrimDb(+m.db); break; // loudness-match gain in dB
      case 'probe': this.startProbe(m); break; // measure a patch's loudness in the background (result: 'level')
      case 'layerfx': en.setLayerFx(!!m.on); break; // equal-partner layers (own effects per layer) on/off
      case 'route': en.setRoute(m.low | 0, m.lead | 0); break; // split-zone instrument routing
      case 'layer': if (m.v === null) en.resetLayer(); else if (Array.isArray(m.v) && m.v.length === PARAM_COUNT) en.loadLayer(m.v); break; // layer B patch (null = Init)
      case 'ui': this.visible = !!m.visible; break; // hidden tab: no status traffic
    }
  }

  /** Starts a loudness measurement of m.patch (+ m.layer) on a private engine; it advances a few samples per audio callback. */
  startProbe(m) {
    this.job = null;
    if (!Array.isArray(m.patch) || m.patch.length !== PARAM_COUNT || !this.bank) return;
    const layered = Array.isArray(m.layer) && m.layer.length === PARAM_COUNT;
    try { this.job = { id: m.id | 0, probe: makeProbe(Engine, this.bank, sampleRate, m.patch, layered ? m.layer : null), per: layered ? 128 : 256 }; }
    catch (err) { this.job = null; this.port.postMessage({ type: 'level', id: m.id | 0, lufs: null, peak: 0 }); }
  }
  stepProbe() {
    const j = this.job; if (!j) return;
    try {
      if (j.probe.step(j.per)) { const r = j.probe.result(); this.job = null; this.port.postMessage({ type: 'level', id: j.id, lufs: Number.isFinite(r.lufs) ? r.lufs : null, peak: r.peak }); }
    } catch (err) { this.job = null; this.port.postMessage({ type: 'level', id: j.id, lufs: null, peak: 0 }); }
  }

  setRec(on) {
    if (on === !!this.rec) return;
    if (on) {
      this.recL = new Float32Array(REC_CHUNK); this.recR = new Float32Array(REC_CHUNK); this.recFill = 0; this.rec = true;
      this.engine.recSink = (l, r, n) => {
        for (let i = 0; i < n; i++) {
          this.recL[this.recFill] = l[i]; this.recR[this.recFill] = r[i];
          if (++this.recFill === REC_CHUNK) this.flushRec();
        }
      };
    } else {
      this.engine.recSink = null; this.rec = false;
      this.flushRec(); this.port.postMessage({ type: 'recDone' });
    }
  }

  flushRec() {
    if (!this.recFill) return;
    const l = this.recL.slice(0, this.recFill), r = this.recR.slice(0, this.recFill);
    this.recFill = 0;
    this.port.postMessage({ type: 'recChunk', l, r }, [l.buffer, r.buffer]);
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || !out.length) return true;
    const L = out[0], R = out[1] || out[0], n = L.length;
    if (!this.engine) { L.fill(0); if (R !== L) R.fill(0); return true; }
    try {
      this.engine.fill(L, R, n, 0);
    } catch (err) { // never let an exception kill the audio thread silently
      L.fill(0); if (R !== L) R.fill(0);
      this.port.postMessage({ type: 'error', message: String(err && err.stack || err) });
      this.engine = null; return true;
    }
    if (this.job) this.stepProbe(); // after the real audio is rendered, so a heavy probe can never delay the notes
    this.sinceStatus += n;
    if (this.sinceStatus >= STATUS_EVERY) {
      this.sinceStatus = 0;
      if (!this.visible) return true;
      const st = this.engine.status(), sc = this.engine.scope, len = sc.length, pos = this.engine.scopePos;
      const scope = new Float32Array(len); // unroll ring: oldest first
      scope.set(sc.subarray(pos), 0); scope.set(sc.subarray(0, pos), len - pos);
      st.type = 'status'; st.scope = scope;
      this.port.postMessage(st, [scope.buffer]);
    }
    return true;
  }
}
registerProcessor('saviorsynth-web-v10', SaviorSynthProcessor);
