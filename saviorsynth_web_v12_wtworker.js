// saviorsynth_web_v12_wtworker.js - builds the wavetable bank off the main thread and off the audio thread (once per page load).
// Replies with the full mip chain for the audio engine and a compact mip-0 copy (frames only) for the UI previews, both transferable.
import { WaveBank, N_MIPS, N_FRAMES, TABLE_SIZE } from './saviorsynth_web_v12_wavetable.js';

self.onmessage = (e) => {
  if (!e.data || e.data.type !== 'gen') return;
  try {
    const bank = WaveBank.generate(N_MIPS);
    const preview = bank.tables.map((full) => { // mip 0 of every frame, laid out like a 1-mip bank
      const p = new Float32Array(N_FRAMES * TABLE_SIZE);
      for (let f = 0; f < N_FRAMES; f++) p.set(full.subarray(WaveBank.offset(f, 0, N_MIPS), WaveBank.offset(f, 0, N_MIPS) + TABLE_SIZE), f * TABLE_SIZE);
      return p;
    });
    self.postMessage({ type: 'bank', tables: bank.tables, preview }, [...bank.tables.map((t) => t.buffer), ...preview.map((t) => t.buffer)]);
  } catch (err) {
    self.postMessage({ type: 'error', message: String((err && err.stack) || err) });
  }
};
