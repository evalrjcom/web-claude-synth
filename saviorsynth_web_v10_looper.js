// saviorsynth_web_v10_looper.js -- audio looper (port of looper.rs): records the live output for N bars (or free length),
// loops it with unlimited overdub passes and a one-level overdub undo. Buffers are allocated on first use.
export const MAX_SECS = 32;
const MAX_FRAMES = 4000000;
const FADE = 128;
const CLEAR_CHUNK = 8192;
export const LState = { Empty: 0, Rec: 1, Play: 2, Dub: 3, Stop: 4, Armed: 5 };
export const LCmd = { RecDub: 0, PlayStop: 1, Undo: 2, Clear: 3 };
const BARS = [0, 1, 2, 4, 8];

export class Looper {
  constructor(sr) {
    this.cap = Math.min(Math.floor(Math.max(sr, 8000)) * MAX_SECS, MAX_FRAMES);
    this.a = null; this.b = null; // interleaved stereo, allocated lazily
    this.len = 0; this.pos = 0; this.target = 0; this.state = LState.Empty;
    this.stopPending = false; this.clrA = 0; this.clrB = 0;
    this.outL = 0; this.outR = 0;
  }
  ensure() { if (!this.a) { this.a = new Float32Array(this.cap * 2); this.b = new Float32Array(this.cap * 2); } }
  /** Value published to the UI (a Rec that closes at the next bar is shown as 6). */
  uiState() { return this.state === LState.Rec && this.stopPending ? 6 : this.state; }
  startRec() { this.ensure(); this.pos = 0; this.len = 0; this.stopPending = false; this.state = LState.Rec; }
  /** Called at the first block of every drum bar (and every block while the drums are stopped). */
  onBar() {
    if (this.state === LState.Armed) this.startRec();
    else if (this.state === LState.Rec && this.stopPending) this.finishRec();
  }
  clearing() { return this.clrA > 0 || this.clrB > 0; }
  progress() {
    switch (this.state) {
      case LState.Rec: return this.target > 0 ? this.pos / this.target : Math.min(this.pos / this.cap, 1);
      case LState.Play: case LState.Dub: case LState.Stop: return this.len > 0 ? this.pos / this.len : 0;
      default: return 0;
    }
  }
  finishRec() {
    this.stopPending = false;
    const n = this.pos;
    if (n < 256) { this.state = LState.Empty; this.pos = 0; this.clrA = n; return; }
    const f = Math.min(FADE, n >> 1);
    for (let i = 0; i < f; i++) { const g = i / f; for (let c = 0; c < 2; c++) { this.a[i * 2 + c] *= g; this.a[(n - 1 - i) * 2 + c] *= g; } }
    this.len = n; this.pos = 0; this.state = LState.Play;
  }
  command(c, barsIdx, bpm, sr, drumsRun) {
    switch (c) {
      case LCmd.RecDub:
        switch (this.state) {
          case LState.Empty:
            if (!this.clearing()) {
              const bars = BARS[Math.min(barsIdx, 4)];
              let t = bars > 0 ? Math.floor(bars * 4 * 60 / Math.min(Math.max(bpm, 20), 300) * sr) : 0;
              this.target = t === 0 ? 0 : Math.min(t, this.cap);
              if (drumsRun) this.state = LState.Armed; else this.startRec(); // wait for the drum downbeat
            }
            break;
          case LState.Armed: this.state = LState.Empty; break;
          case LState.Rec: if (drumsRun && this.target === 0 && !this.stopPending) this.stopPending = true; else this.finishRec(); break;
          case LState.Play: if (this.clrB === 0) this.state = LState.Dub; break;
          case LState.Dub: this.state = LState.Play; break;
          case LState.Stop: if (this.clrB === 0 && this.len > 0) { this.pos = 0; this.state = LState.Dub; } break;
        }
        break;
      case LCmd.PlayStop:
        switch (this.state) {
          case LState.Play: case LState.Dub: this.state = LState.Stop; break;
          case LState.Stop: if (this.len > 0) { this.pos = 0; this.state = LState.Play; } break;
          case LState.Rec: this.finishRec(); break;
          case LState.Armed: this.state = LState.Empty; break;
        }
        break;
      case LCmd.Undo:
        if (this.state === LState.Play || this.state === LState.Dub || this.state === LState.Stop) {
          this.clrB = this.len; // overdub layer is muted until the progressive clear finishes
          if (this.state === LState.Dub) this.state = LState.Play;
        }
        break;
      case LCmd.Clear: {
        const used = Math.max(this.len, this.state === LState.Rec ? this.pos : 0);
        this.clrA = used; this.clrB = this.len;
        this.state = LState.Empty; this.len = 0; this.pos = 0; this.target = 0; this.stopPending = false;
        break;
      }
    }
  }
  /** Once per block: advances the background clears. */
  background() {
    if (this.clrA > 0) { const n = Math.min(this.clrA, CLEAR_CHUNK), lo = this.clrA - n; this.a.fill(0, lo * 2, this.clrA * 2); this.clrA = lo; }
    if (this.clrB > 0) { const n = Math.min(this.clrB, CLEAR_CHUNK), lo = this.clrB - n; this.b.fill(0, lo * 2, this.clrB * 2); this.clrB = lo; }
  }
  /** One stereo frame: l/r = live signal (recorded). Result (loop playback) in outL / outR. */
  process(l, r, vol) {
    this.outL = 0; this.outR = 0;
    switch (this.state) {
      case LState.Rec: {
        const i = this.pos * 2;
        this.a[i] = l; this.a[i + 1] = r; this.pos++;
        if (this.pos >= (this.target > 0 ? this.target : this.cap)) this.finishRec();
        break;
      }
      case LState.Play: case LState.Dub: {
        const i = this.pos * 2, muted = this.clrB > 0;
        const bl = muted ? 0 : this.b[i], br = muted ? 0 : this.b[i + 1];
        this.outL = (this.a[i] + bl) * vol; this.outR = (this.a[i + 1] + br) * vol;
        if (this.state === LState.Dub && !muted) {
          this.b[i] = Math.max(-2, Math.min(2, this.b[i] + l)); this.b[i + 1] = Math.max(-2, Math.min(2, this.b[i + 1] + r));
        }
        if (++this.pos >= this.len) this.pos = 0;
        break;
      }
    }
  }
}
