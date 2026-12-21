// saviorsynth_web_v10_input.js - hardware MIDI controller + computer keyboard input for saviorsynth web v10.
// Everything the player touches lives here: Web MIDI (hot-plug, per-device enable, channel filter, velocity curve, pitch bend, mod wheel,
// channel pressure, sustain pedal, program change, MIDI learn for ANY control) and the computer keyboard (two layouts, octave, velocity, sustain, panic).
// The host (app) supplies sound/UI callbacks, so this module has no DOM dependency beyond the controls it builds and the key listeners it installs.

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const CURVES = { linear: (v) => v, soft: (v) => Math.round(127 * Math.pow(v / 127, 0.7)), hard: (v) => Math.round(127 * Math.pow(v / 127, 1.45)), fixed: () => 100 };
const CURVE_NAMES = { linear: 'Linear', soft: 'Soft (more sensitive)', hard: 'Hard (less sensitive)', fixed: 'Fixed 100' };

// Computer-keyboard layouts: KeyboardEvent.code (physical key, layout independent) -> semitone above the base octave's C (+12).
const LAYOUTS = {
  piano: {
    name: 'Piano (A row)',
    map: { KeyA: 0, KeyW: 1, KeyS: 2, KeyE: 3, KeyD: 4, KeyF: 5, KeyT: 6, KeyG: 7, KeyY: 8, KeyH: 9, KeyU: 10, KeyJ: 11, KeyK: 12, KeyO: 13, KeyL: 14, KeyP: 15, Semicolon: 16 },
    help: 'A W S E D F T G Y H U J K O L P ;  -  Z / X: octave  -  C / V: velocity',
  },
  tracker: {
    name: 'Two rows (tracker style)',
    map: { KeyZ: 0, KeyS: 1, KeyX: 2, KeyD: 3, KeyC: 4, KeyV: 5, KeyG: 6, KeyB: 7, KeyH: 8, KeyN: 9, KeyJ: 10, KeyM: 11, Comma: 12, KeyL: 13, Period: 14, Semicolon: 15, Slash: 16,
      KeyQ: 12, Digit2: 13, KeyW: 14, Digit3: 15, KeyE: 16, KeyR: 17, Digit5: 18, KeyT: 19, Digit6: 20, KeyY: 21, Digit7: 22, KeyU: 23, KeyI: 24, Digit9: 25, KeyO: 26, Digit0: 27, KeyP: 28 },
    help: 'Lower row Z S X D C V G B H N J M , L . ; /  -  upper row Q 2 W 3 E R 5 T 6 Y 7 U I 9 O 0 P',
  },
};
const COMMON_CC = { 7: 'MASTER', 71: 'F_RES', 72: 'E1_R', 73: 'E1_A', 74: 'F_CUT', 75: 'E1_D', 91: 'R_MIX', 93: 'C_MIX' }; // General-MIDI-ish sound controllers

export function createInput(h) {
  const S = { channel: 0, curve: 'linear', pressure: true, layout: 'piano', kbVel: 100, off: [] }; // persisted settings
  const state = { access: null, ports: new Map(), map: {}, learn: false, target: null, held: new Map(), sustain: false, keys: new Map() };
  const ui = {};

  // ---- persistence (validated: storage is user-editable) ----
  try {
    const raw = JSON.parse(h.getCompat('input') || '{}');
    if (raw && typeof raw === 'object') {
      if (Number.isInteger(raw.channel) && raw.channel >= 0 && raw.channel <= 16) S.channel = raw.channel;
      if (typeof raw.curve === 'string' && Object.hasOwn(CURVES, raw.curve)) S.curve = raw.curve;
      if (typeof raw.pressure === 'boolean') S.pressure = raw.pressure;
      if (typeof raw.layout === 'string' && Object.hasOwn(LAYOUTS, raw.layout)) S.layout = raw.layout;
      if (Number.isInteger(raw.kbVel)) S.kbVel = clamp(raw.kbVel, 1, 127);
      if (Array.isArray(raw.off)) S.off = raw.off.filter((x) => typeof x === 'string').slice(0, 64);
    }
  } catch { /* defaults */ }
  try {
    const raw = JSON.parse(h.getCompat('midimap') || '{}');
    if (raw && typeof raw === 'object') for (const [cc, k] of Object.entries(raw)) if (/^\d{1,3}$/.test(cc) && +cc < 128 && typeof k === 'string' && h.indexOf(k) >= 0) state.map[cc] = k;
  } catch { state.map = {}; }
  const saveSettings = () => h.store.set(`${h.STORE}_input`, JSON.stringify(S));
  const saveMap = () => h.store.set(`${h.STORE}_midimap`, JSON.stringify(state.map));

  // ------------------------------------------------------------------ MIDI
  const portKey = (inp) => `${inp.manufacturer || ''}|${inp.name || inp.id}`; // stable across re-plugging (ids are not)
  function releasePort(id) { for (const [k, n] of state.held) if (k.startsWith(id + ':')) { state.held.delete(k); h.noteOff(n); } }
  function setSustain(on) {
    state.sustain = on; h.post({ type: 'sustain', on });
    const b = document.getElementById('sustBtn'); if (b) b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function applyCC(cc, v) {
    const key = state.map[cc]; if (key === undefined) return;
    const i = h.indexOf(key); if (i < 0) return;
    const p = h.PARAMS[i];
    if (p.max - p.min === 1 && p.min === 0 && !(p.names && p.names.length > 2)) h.set(i, v >= 64 ? 1 : 0); // on/off controls follow the 50% point
    else h.set(i, h.fromNorm(i, v / 127));
  }
  function onMessage(portId, m) {
    const d = m.data; if (!d || d.length < 1) return;
    const status = d[0]; if (status >= 0xf0 || status < 0x80) return; // system messages / running-status fragments are ignored
    const st = status & 0xf0, ch = status & 0x0f, a = d.length > 1 ? d[1] & 0x7f : 0, b = d.length > 2 ? d[2] & 0x7f : 0;
    if (S.channel > 0 && ch !== S.channel - 1) return;
    const hk = `${portId}:${ch}:${a}`;
    switch (st) {
      case 0x90: if (d.length < 3) return; if (b > 0) { if (state.held.has(hk)) h.noteOff(a); state.held.set(hk, a); h.noteOn(a, clamp(CURVES[S.curve](b), 1, 127)); break; } // vel 0 = note off
      // falls through
      case 0x80: if (state.held.has(hk)) { state.held.delete(hk); h.noteOff(a); } break;
      case 0xe0: if (d.length < 3) return; h.post({ type: 'bend', v: clamp(((b << 7 | a) - 8192) / 8192, -1, 1) }); break;
      case 0xd0: if (S.pressure) h.post({ type: 'mod', v: a / 127 }); break; // channel pressure drives the mod wheel
      case 0xc0: if (a < h.presetCount()) h.loadPreset(a); break;
      case 0xb0: {
        if (d.length < 3) return;
        if (state.learn && state.target !== null && a < 120) { state.map[a] = state.target; saveMap(); h.toast(`CC ${a} → ${h.PARAMS[h.indexOf(state.target)].n}`); stopLearn(); renderMap(); break; }
        if (a === 1) h.post({ type: 'mod', v: b / 127 });
        else if (a === 64) setSustain(b >= 64);
        else if (a === 120 || a === 123) { for (const [k, n] of state.held) { state.held.delete(k); h.noteOff(n); } h.post({ type: 'alloff' }); }
        else if (a === 121) { h.post({ type: 'bend', v: 0 }); h.post({ type: 'mod', v: 0 }); setSustain(false); } // reset all controllers
        else applyCC(a, b);
        break;
      }
      default: break;
    }
  }
  function attach(inp) {
    const key = portKey(inp), on = !S.off.includes(key);
    state.ports.set(inp.id, { key, name: inp.name || inp.id, on, state: inp.state });
    inp.onmidimessage = on && inp.state === 'connected' ? (m) => onMessage(inp.id, m) : null;
  }
  function refreshPorts() {
    const seen = new Set();
    state.access.inputs.forEach((inp) => { seen.add(inp.id); attach(inp); });
    for (const id of [...state.ports.keys()]) if (!seen.has(id)) { releasePort(id); state.ports.delete(id); } // unplugged: free its notes
    for (const [id, p] of state.ports) if (p.state !== 'connected') releasePort(id);
    renderPorts();
  }
  async function enable() {
    if (state.access) return;
    if (!navigator.requestMIDIAccess) { h.toast('Web MIDI is not supported in this browser (try Chrome, Edge or Opera; Firefox needs its MIDI permission add-on prompt)', true); return; }
    if (!window.isSecureContext) { h.toast('Web MIDI needs https:// or localhost', true); return; }
    try {
      state.access = await navigator.requestMIDIAccess({ sysex: false });
      state.access.onstatechange = refreshPorts; refreshPorts();
      ui.status.textContent = state.ports.size ? '' : 'Connected to the browser, but no MIDI device found. Plug one in - it is picked up automatically.';
    } catch (e) { h.toast('MIDI access was not granted', true); }
  }
  /** Re-connects silently when the user already granted MIDI permission earlier. */
  async function autoStart() {
    try { const p = await navigator.permissions?.query({ name: 'midi' }); if (p && p.state === 'granted') await enable(); } catch { /* permission API unavailable */ }
  }

  // ---- MIDI learn: click any control (knob, select, toggle, slider) then move a controller ----
  const learnBlock = (e) => { if (e.target.closest && e.target.closest('[data-key]')) { e.preventDefault(); e.stopPropagation(); } };
  const learnPick = (e) => {
    const t = e.target.closest && e.target.closest('[data-key]'); if (!t) return;
    e.preventDefault(); e.stopPropagation();
    state.target = t.dataset.key;
    document.querySelectorAll('.learn').forEach((n) => n.classList.remove('learn')); t.classList.add('learn');
    h.toast(`Now move a MIDI controller for "${h.PARAMS[h.indexOf(state.target)].n}"`);
  };
  function startLearn() {
    state.learn = true; state.target = null; ui.learn.setAttribute('aria-pressed', 'true');
    document.addEventListener('pointerdown', learnPick, true); document.addEventListener('mousedown', learnBlock, true); document.addEventListener('click', learnBlock, true);
    h.toast('MIDI learn: click a control, then move a knob/fader on your controller');
  }
  function stopLearn() {
    state.learn = false; state.target = null; ui.learn.setAttribute('aria-pressed', 'false');
    document.removeEventListener('pointerdown', learnPick, true); document.removeEventListener('mousedown', learnBlock, true); document.removeEventListener('click', learnBlock, true);
    document.querySelectorAll('.learn').forEach((n) => n.classList.remove('learn'));
  }

  // ------------------------------------------------------------------ computer keyboard
  const typing = (t) => t && ((t.tagName === 'INPUT' && t.type !== 'range') || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
  const interactive = (t) => t && (typing(t) || t.tagName === 'BUTTON' || t.tagName === 'A' || t.getAttribute?.('role') === 'slider' || t.tagName === 'INPUT');
  function releaseKeys() { for (const n of state.keys.values()) h.noteOff(n); state.keys.clear(); if (state.spaceDown) { state.spaceDown = false; setSustain(false); } }
  function onKeyDown(e) {
    if (!h.isReady() || e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
    if (e.code === 'Escape') { releaseKeys(); h.post({ type: 'alloff' }); return; }
    if (e.code === 'Minus' || (S.layout === 'piano' && e.code === 'KeyZ')) { if (!e.repeat) h.shiftOct(-1); e.preventDefault(); return; }
    if (e.code === 'Equal' || (S.layout === 'piano' && e.code === 'KeyX')) { if (!e.repeat) h.shiftOct(1); e.preventDefault(); return; }
    if (S.layout === 'piano' && (e.code === 'KeyC' || e.code === 'KeyV')) { if (!e.repeat) setKbVel(S.kbVel + (e.code === 'KeyV' ? 10 : -10)); e.preventDefault(); return; }
    if (e.code === 'Space' && !interactive(e.target)) { e.preventDefault(); if (!e.repeat && !state.spaceDown) { state.spaceDown = true; setSustain(true); } return; } // hold Space = sustain pedal
    const k = LAYOUTS[S.layout].map[e.code]; if (k === undefined) return;
    e.preventDefault(); if (e.repeat || state.keys.has(e.code)) return;
    const n = h.baseNote() + 12 + k; if (n > 127) return;
    state.keys.set(e.code, n); h.noteOn(n, S.kbVel);
  }
  function onKeyUp(e) {
    const n = state.keys.get(e.code); if (n !== undefined) { state.keys.delete(e.code); h.noteOff(n); }
    if (e.code === 'Space' && state.spaceDown) { state.spaceDown = false; setSustain(false); }
  }
  function setKbVel(v) { S.kbVel = clamp(Math.round(v), 10, 127); if (ui.vel) ui.vel.value = String(S.kbVel); saveSettings(); h.toast(`Keyboard velocity ${S.kbVel}`); }
  window.addEventListener('keydown', onKeyDown); window.addEventListener('keyup', onKeyUp);
  window.addEventListener('blur', releaseKeys);
  document.addEventListener('visibilitychange', () => { if (document.hidden) releaseKeys(); });

  // ------------------------------------------------------------------ UI
  const { el } = h;
  function renderPorts() {
    if (!ui.ports) return;
    ui.ports.textContent = '';
    if (!state.access) { ui.status.textContent = 'MIDI is off. Press "Enable MIDI" (the browser asks for permission).'; ui.enable.textContent = 'Enable MIDI'; return; }
    ui.enable.textContent = `MIDI on (${[...state.ports.values()].filter((p) => p.on && p.state === 'connected').length}/${state.ports.size})`;
    ui.status.textContent = state.ports.size ? '' : 'No MIDI device found. Plug one in - it is picked up automatically.';
    for (const [id, p] of state.ports) {
      const cb = el('input', { type: 'checkbox', 'aria-label': `Use ${p.name}` }); cb.checked = p.on;
      cb.addEventListener('change', () => { S.off = S.off.filter((k) => k !== p.key); if (!cb.checked) S.off.push(p.key); saveSettings(); if (!cb.checked) releasePort(id); refreshPorts(); });
      ui.ports.append(el('label', { class: 'fld', style: 'flex-direction:row;gap:6px;align-items:center;color:var(--txt)' }, cb, `${p.name}${p.state === 'connected' ? '' : ' (disconnected)'}`));
    }
  }
  function renderMap() {
    if (!ui.map) return;
    ui.map.textContent = '';
    const ccs = Object.keys(state.map).map(Number).sort((x, y) => x - y);
    if (!ccs.length) ui.map.append(el('span', { class: 'val', style: 'color:var(--dim)', text: 'No mappings yet. Use MIDI learn, or load the common CC map.' }));
    for (const cc of ccs) {
      const i = h.indexOf(state.map[cc]);
      ui.map.append(el('div', { class: 'row', style: 'gap:6px;align-items:center' }, el('span', { text: `CC ${cc} → ${i >= 0 ? h.PARAMS[i].n : state.map[cc]}` }),
        el('button', { type: 'button', text: '×', 'aria-label': `Remove CC ${cc}`, onclick: () => { delete state.map[cc]; saveMap(); renderMap(); } })));
    }
  }
  function sel(label, opts, value, onchange) {
    const s = el('select', { 'aria-label': label }, opts.map(([v, t]) => el('option', { value: v, text: t }))); s.value = String(value);
    s.addEventListener('change', () => onchange(s.value)); return el('label', { class: 'fld' }, label, s);
  }
  function panel() {
    ui.enable = el('button', { type: 'button', text: 'Enable MIDI', onclick: enable });
    ui.learn = el('button', { type: 'button', 'aria-pressed': 'false', text: 'MIDI learn', onclick: () => (state.learn ? stopLearn() : startLearn()) });
    ui.status = el('div', { class: 'val', style: 'color:var(--dim)' }); ui.ports = el('div', { class: 'row', style: 'gap:10px' }); ui.map = el('div', { style: 'display:flex;flex-wrap:wrap;gap:6px 14px' });
    const chan = sel('Channel', [['0', 'Omni (all)'], ...Array.from({ length: 16 }, (_, k) => [String(k + 1), `Channel ${k + 1}`])], S.channel, (v) => { S.channel = +v; saveSettings(); });
    const curve = sel('Velocity curve', Object.entries(CURVE_NAMES), S.curve, (v) => { S.curve = v; saveSettings(); });
    const press = el('input', { type: 'checkbox', 'aria-label': 'Channel pressure controls mod wheel' }); press.checked = S.pressure; press.addEventListener('change', () => { S.pressure = press.checked; saveSettings(); });
    const defaults = el('button', { type: 'button', text: 'Load common CC map', onclick: () => { for (const [cc, k] of Object.entries(COMMON_CC)) if (h.indexOf(k) >= 0) state.map[cc] = k; saveMap(); renderMap(); h.toast('Common CC map loaded (CC7 master, 71 res, 72/73/75 env, 74 cutoff, 91/93 fx)'); } });
    const clear = el('button', { type: 'button', text: 'Forget mappings', onclick: () => { state.map = {}; saveMap(); renderMap(); h.toast('MIDI mappings cleared'); } });
    const layout = sel('Computer keyboard layout', Object.entries(LAYOUTS).map(([k, v]) => [k, v.name]), S.layout, (v) => { releaseKeys(); S.layout = v; saveSettings(); help.textContent = LAYOUTS[v].help; });
    ui.vel = el('select', { 'aria-label': 'Keyboard velocity' }, [['40', 'Soft (40)'], ['70', 'Medium (70)'], ['100', 'Normal (100)'], ['115', 'Hard (115)'], ['127', 'Max (127)']].map(([v, t]) => el('option', { value: v, text: t })));
    if (![40, 70, 100, 115, 127].includes(S.kbVel)) ui.vel.append(el('option', { value: String(S.kbVel), text: `Custom (${S.kbVel})` }));
    ui.vel.value = String(S.kbVel); ui.vel.addEventListener('change', () => { S.kbVel = +ui.vel.value; saveSettings(); });
    const help = el('div', { class: 'val', style: 'color:var(--dim)', text: LAYOUTS[S.layout].help });
    const p = el('div', { class: 'panel', style: 'flex:1 1 100%' },
      el('h3', { text: 'MIDI controller' }),
      el('div', { class: 'row' }, ui.enable, ui.learn, defaults, clear),
      ui.status, ui.ports,
      el('div', { class: 'row' }, chan, curve, el('label', { class: 'fld', style: 'flex-direction:row;gap:6px;align-items:center' }, press, 'Channel pressure → mod wheel')),
      el('div', { class: 'val', style: 'color:var(--dim)', text: 'Notes, pitch bend, mod wheel (CC1), sustain pedal (CC64), all-notes-off (CC123), reset controllers (CC121) and program change (selects a preset) work without setup. Any other CC can be learned onto any knob, selector or switch.' }),
      ui.map,
      el('h3', { text: 'Computer keyboard', style: 'margin-top:6px' }),
      el('div', { class: 'row' }, layout, el('label', { class: 'fld' }, 'Velocity', ui.vel)),
      help,
      el('div', { class: 'val', style: 'color:var(--dim)', text: 'Octave: - / = (and Z / X in the piano layout). Hold Space = sustain pedal. Esc = all notes off.' }));
    renderPorts(); renderMap();
    return p;
  }
  return { panel, enable, autoStart, releaseKeys, settings: S };
}
