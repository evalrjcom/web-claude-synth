# saviorsynth web v3 - guide

A browser port of the saviorsynth wavetable synthesizer (desktop v25: 231 parameters, 372 factory presets).
Everything runs client-side in an AudioWorklet; there is no server, no tracking and nothing is uploaded.

## Using it
* Open the page and press **Click to start** (browsers require a user gesture before audio can run). Loading takes about a second while the wavetable bank (16 tables x 32 frames x 10 mip levels) is generated.
* **Play**: click/touch the on-screen keys (lower on a key = louder, drag to glide), or type on the computer keyboard (`A W S E D F T G Y H U J K O L P ;`, `Z`/`X` = octave down/up). Pitch wheel springs back, mod wheel stays.
* **Presets**: category filter, search, previous/next, **Random**, **Init**. Loading a preset keeps tempo, drums, looper, transpose/key and split settings like the desktop app; Beats/User presets also bring their own drum settings; a running chord/arp stage survives plain instrument presets.
* **Knobs**: drag up/down (hold Shift for fine), mouse wheel, arrow keys, double-click or Delete = default.
* **A/B morph**: capture two sounds with A and B, then move the slider between them.
* **Undo/Redo**: ~200 steps, grouped when you pause for 350 ms.
* **Tabs**: Sound (osc A/B, sub/noise/texture, filter), Mod (3 envelopes, 4 LFOs, 8-slot matrix), FX (distortion, chorus, delay, reverb), Play (chords, progressions, arpeggiator, humanize, split, key), Drums (8x16 step grid, 9 kits, 16 patterns, looper), Tools.
* **Tools**: record WAV (16-bit, up to 5 minutes), Web MIDI input (notes, pitch bend, mod wheel, sustain, program change, MIDI-learn for any knob; mappings are remembered in this browser), save/load `.scpreset` text files, save presets in this browser, import audio as a wavetable into one of the 16 user slots (kept in this browser's IndexedDB until you press *Forget imported wavetables*).
* The tempo is frozen while a loop exists, exactly like the desktop looper.

## Not ported in web v3
The layered-preset feature (no factory preset uses it) and the desktop harmonic editor / lab windows.

## Accuracy
Wavetable data is bit-identical to the Rust implementation. The synth engine is a line-by-line JavaScript port (float64 instead of float32). Against Rust reference renders, simple patches match to roughly -60...-80 dB at note start and drift apart slowly because of float precision; patches that hinge on sample-exact gate edges or chaotic modulation can differ audibly in detail but not in character.

## Developing
* Static files only; serve the folder (`python3 -m http.server`) and open `index.html`. Modules need `http(s)://`, `file://` will not work.
* `node tools/selftest.mjs all 1.5` renders every preset headlessly and checks for NaN, silence, clipping and CPU load.
* `node tools/compare_ref.mjs <ref-dir> 2.0` compares against Rust reference renders; `tools/gen_web_data.py` and `tools/gen_web_drums.py` regenerate the data modules from the desktop source.
* `npm test` runs everything CI runs (needs `npm install` and a Chromium; set `CHROME_PATH` to use an installed browser). `node tools/make_golden.mjs <dir>` refreshes the golden references from Rust renders.
* `tools/bump_version.sh v2 [app-version]` renames every versioned file (code, CSS, this guide) and rewrites all in-file references together.

## Hosting on GitHub Pages
Settings -> Pages -> Source: *GitHub Actions* (the included workflow deploys the repo root), or *Deploy from a branch* -> `main` / root. GitHub Pages cannot send COOP/COEP headers, which is why the engine does not use SharedArrayBuffer.

## Changelog
* **v3 (1.2.0)** - the wavetable bank is built once in a Web Worker and handed to the audio thread zero-copy (the UI and audio threads no longer stall at start-up, and the page no longer builds it twice); a service worker makes the app start offline; imported wavetables persist in IndexedDB; the audio thread stops sending status while the tab is hidden; user presets and MIDI mappings now use version-independent storage keys (old keys are still read); new CI (`.github/workflows/ci.yml`): engine self-test, `tools/fidelity_check.mjs` (fails if the sound drifts from the Rust reference renders in `tools/golden/`), and Playwright end-to-end tests (`tests/e2e.mjs`, run all with `npm test`).
* **v2 (1.1.0)** - audit fixes: preset files with keys such as `constructor` no longer crash the loader (own-property lookups); stored MIDI mappings are validated; octave shift no longer leaves notes stuck; user-wavetable messages are length-checked in the worklet and imports capped at 2 minutes; the Sustain button works from the keyboard; recording state resets if the engine errors.
* **v1 (1.0.0)** - first release.
