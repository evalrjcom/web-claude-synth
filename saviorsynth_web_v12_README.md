# saviorsynth web v12 - guide

A browser port of the saviorsynth wavetable synthesizer (desktop v25: 231 parameters, 372 factory presets).
Everything runs client-side in an AudioWorklet; there is no server, no tracking and nothing is uploaded.

## Using it
* Open the page and press **Click to start** (browsers require a user gesture before audio can run). Loading takes about a second while the wavetable bank (16 tables x 32 frames x 10 mip levels) is generated.
* **Play**: click/touch the on-screen keys (lower on a key = louder, drag to glide), or type on the computer keyboard (`A W S E D F T G Y H U J K O L P ;`, `Z`/`X` = octave down/up). Pitch wheel springs back, mod wheel stays.
* **Presets**: category filter, search, previous/next, **Random**, **Init**. Loading a preset keeps tempo, drums, looper, transpose/key and split settings like the desktop app; Beats/User presets also bring their own drum settings; a running chord/arp stage survives plain instrument presets.
* **Knobs**: drag up/down (hold Shift for fine), mouse wheel, arrow keys, double-click or Delete = default.
* **A/B morph**: capture two sounds with A and B, then move the slider between them.
* **Undo/Redo**: ~200 steps, grouped when you pause for 350 ms.
* **Tabs**: Sound (osc A/B, sub/noise/texture, filter), Mod (3 envelopes, 4 LFOs, 8-slot matrix), FX (distortion, chorus, delay, reverb), Play (chords, progressions, arpeggiator, humanize, split, key), Drums (8x16 step grid, 9 kits, 16 patterns, looper), Tools, **Layer** (twin instruments).
* **Input** tab: *MIDI* - press Enable MIDI (Chrome/Edge/Opera; needs https or localhost), plug in any class-compliant controller; notes, pitch bend, mod wheel (CC1), sustain (CC64), CC123 all-notes-off, CC121 reset, channel pressure and program change (picks a preset) work immediately. *MIDI learn*: switch it on, click any knob/selector/switch, move a control on your device. Mappings (and channel/velocity-curve settings) are remembered in this browser. *Computer keyboard*: piano layout (`A W S E D F T G Y H U J K O L P ;`) or two-row tracker layout; `-`/`=` (or `Z`/`X` in the piano layout) change octave, `C`/`V` change velocity in the piano layout, hold `Space` for sustain, `Esc` = all notes off.
* **Tools**: record WAV (16-bit, up to 5 minutes), save/load `.scpreset` text files, save presets in this browser, import audio as a wavetable into one of the 16 user slots (kept in this browser's IndexedDB until you press *Forget imported wavetables*).
* The tempo is frozen while a loop exists, exactly like the desktop looper.

## Level matching (all presets play at the same volume)
Presets used to differ by up to ~39 LU (from about -41 to -3 LUFS). Now every sound is trimmed to the same **perceived loudness** (ITU-R BS.1770 K-weighted 400 ms momentary loudness of a held C3, velocity 100). Factory presets use a table generated offline (`tools/make_loudness.mjs`, checked by `tools/loudness_check.mjs`); random, mutated, imported, user and **layered** sounds are measured live in the background (about 2 s, on a private engine inside the audio worklet, never delaying the notes). The trim ranges -18 to +12 dB, is limited so the peak stays under -0.7 dBFS, and is smoothed so there are no clicks. It sits after your **Master** knob, so Master still works as before. The LCD shows the trim (for example `BASS · +3.2 dB`); **Tools -> Auto-level presets** switches it off (0 dB trim = the old, uneven levels). Presets that start very slowly (long swells / risers) or are extremely quiet may stay a little under target because of the +12 dB limit.

## Interface (v12)

* **Header:** preset display, scope and meters on the top row; a toolbar below with Random / Mutate / Init / Undo / Redo, A-B morph, Master, BPM and Tap. Phones keep the compact layout.
* **Preset browser:** category headings, favorites (star a preset, then choose *Favorites* in the category menu; remembered in this browser by category and name), preset count, Up/Down to step through presets, Shift+Enter to star the current one.
* **Shortcuts:** press **?** for the list. Ctrl/Cmd+K searches presets, Ctrl/Cmd+Z undoes, Ctrl/Cmd+Shift+Z redoes.

## Gain limiting (v11)

* A look-ahead peak limiter sits on the master output (ceiling 0.95, 1 ms look-ahead, instant attack, 150 ms release), so no patch, chord or layer stack can clip. Random, Mutate and layered sounds are covered too.
* Random / Mutate / loading a non-factory preset / switching Layer B on pull the level down at once (Random 8 dB below unity, Mutate 4 dB below the current trim) and then Auto-level measures the sound and sets the real trim, with a fast cut and a slow (~0.25 s) boost.
* The limiter adds 1 ms of latency. `engine.setLimiter(false)` restores the bare desktop path (used by the Rust fidelity tools).

## Random and Mutate
* **Random** builds a brand-new sound. **Mutate** makes a variation of the *current* sound - same character, different details (tuning, polyphony, filter routing, LFO sync and the mod-matrix wiring never change). Tools -> *Mutate amount*: Subtle / Medium / Wild.
* With **Layer B on** a small menu next to the buttons chooses what they change: **A + B** (both layers, independently), **A only** or **B only**. With Layer B off they act on the main sound.
* Both re-match the loudness afterwards, and Mutate marks the name with `~`.

## Layer (dual / twin instruments)
**Equal partners (v10):** each layer has its own sound *and* its own effects chain (reverb, delay, chorus, drive, ...), and a layer keeps sounding when the other one's envelope has ended. So *lead in A + stab in B* sounds the same as *stab in A + lead in B* (measured: 0.00 dB difference per band in `tools/layer_test.mjs`). Before, B had no effects of its own and was cut off when A's envelope ended (for example a plucked stab with no sustain cut a lead in B). **Swap A <-> B** exchanges the two instruments in one click. *Own effects per layer* switches back to the desktop behaviour (effects of layer A for both layers; B ends with A). Voices / mode, chords, arpeggiator, drums, looper, tempo and master still come from layer A; the CPU cost with Layer B on is about 2x per note and 2x effects.

The **Layer** tab works like the desktop's Layer B: switch *Layer B* on and every note plays two complete synths at once. Layer A is the main patch; layer B has its own oscillators, filter, envelopes, LFOs and mod matrix and is chosen with its own Category / Preset menus, **Copy main -> B** or **Init B**. The crossfade slider is equal-power (centre = both at -3 dB); *Velocity crossfade* turns it into a crossover velocity (soft = A, hard = B). Effects, drums, looper, chords/arp and globals come from the main patch. Cost: roughly twice the CPU per note. Tip: MIDI-learn the crossfade slider to morph live.

**Split routing:** on the Play tab, with *Lead split* and Layer B on, the **Lower zone plays** and **Lead zone plays** menus send each side of the keyboard to *A only*, *B only* or *Both (crossfade)* - e.g. a bass on the left hand (A) and a lead on the right (B). The choice is remembered in this browser (it is a web-only setting, not stored in presets). Saving a preset (file or browser) with Layer B on stores layer B in a `[layer]` section, and loading it restores the whole stack.

## Not ported in web v12
The desktop harmonic editor / lab windows.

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
- **v12 (1.9.0)**: two-row header without overlaps, panel grid, preset favorites / headings / keyboard navigation, shortcut help, wheel labels moved clear of the handles; **fix:** presets and MIDI mappings saved by v2 load again (the version bump had been rewriting the old storage key).
- **v11 (1.8.1)**: output look-ahead limiter; instant duck on Random/Mutate/Layer B/non-factory presets before the level is measured; asymmetric trim ramp; limiter test in CI; fuzz peak bound tightened to 1.0.
* **v10 (1.8.0)** - **layers are equal partners**: layer B gets its own effects chain and outlives a layer A whose envelope has ended (ghost voices), so swapping A and B no longer changes the sound; **Swap A <-> B** button and an *Own effects per layer* switch (off = desktop behaviour); swap-symmetry test in `tools/layer_test.mjs`; the Rust-reference fidelity check renders in desktop mode.
* **v9 (1.7.0)** - **consistent volume**: every preset (and every random / mutated / user / layered sound) is level-matched to the same perceived loudness; factory table from `tools/make_loudness.mjs`, live measurement in the worklet, Auto-level switch and a trim readout; **Random** (new sound) and **Mutate** (variation of the current sound) with an A / B / A + B target when layered; new tools `make_loudness.mjs` / `loudness_check.mjs` (part of `npm test` and CI).
* **v8 (1.6.1)** - audit release: new `tools/fuzz_test.mjs` (random + hostile notes, parameters, layer patches, split routing, sustain, loop and drum events; checks for exceptions, NaN, runaway level and stuck voices; part of `npm test` and CI); saving a preset reports storage failures instead of claiming success; loading a preset *file* no longer silently writes it into browser storage and the browser list is capped at 500; the phone preset drawer closes on Esc or a tap outside and is out of the Tab order while closed; tabs follow the WAI-ARIA pattern (arrow keys, Home/End, `aria-controls`, roving tabindex).
* **v7 (1.6.0)** - redesigned interface: an analog-faceplate look (graphite panels, amber phosphor for layer A and cyan for layer B, engraved section headers, LCD preset display with category and voice counts, glowing knobs with caps, phosphor scope and waveform views); the Layer tab lights up while Layer B is on and the crossfade slider is an A-to-B gradient; real mobile layout (preset drawer behind a menu button, scrolling control strip, 2-octave finger-sized keyboard on phones, larger touch targets, swipe-scrolling tabs); staggered panel entrance animation (disabled for reduced-motion); keyboard shortcuts and all controls unchanged.
* **v6 (1.5.0)** - **split routing**: the keyboard split can now send the lower zone and the lead zone each to layer A, layer B or the crossfade (Play tab); 6 new engine checks in `tools/layer_test.mjs` and a browser test.
* **v5 (1.4.0)** - **Layer** tab: dual / twin instruments exactly like the desktop's Layer B (own patch per layer, equal-power or velocity crossfade, Category/Preset menus, Copy main -> B, Init B); layered presets save/load a `[layer]` section (file and browser presets; hostile layer data is clamped/ignored); new engine test `tools/layer_test.mjs` (11 checks) and 4 layered cases in the golden fidelity gate, plus layer cases in the end-to-end tests.
* **v4 (1.3.0)** - new **Input** tab and `saviorsynth_web_v12_input.js`: Web MIDI with hot-plug, per-device on/off, channel filter, velocity curves, channel pressure -> mod wheel, CC121 reset, notes released when a device is unplugged, silent reconnect when permission was granted before, and MIDI learn for any control (knobs, selectors, switches) with a visible/removable mapping list and a common CC map; computer keyboard gets a second (two-row) layout, selectable velocity, `-`/`=` octave, hold-Space sustain pedal and Esc panic. Covered by the end-to-end tests with a simulated MIDI device.
* **v3 (1.2.0)** - the wavetable bank is built once in a Web Worker and handed to the audio thread zero-copy (the UI and audio threads no longer stall at start-up, and the page no longer builds it twice); a service worker makes the app start offline; imported wavetables persist in IndexedDB; the audio thread stops sending status while the tab is hidden; user presets and MIDI mappings now use version-independent storage keys (old keys are still read); new CI (`.github/workflows/ci.yml`): engine self-test, `tools/fidelity_check.mjs` (fails if the sound drifts from the Rust reference renders in `tools/golden/`), and Playwright end-to-end tests (`tests/e2e.mjs`, run all with `npm test`).
* **v2 (1.1.0)** - audit fixes: preset files with keys such as `constructor` no longer crash the loader (own-property lookups); stored MIDI mappings are validated; octave shift no longer leaves notes stuck; user-wavetable messages are length-checked in the worklet and imports capped at 2 minutes; the Sustain button works from the keyboard; recording state resets if the engine errors.
* **v1 (1.0.0)** - first release.
