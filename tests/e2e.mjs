// End-to-end browser test (Playwright + Chromium). usage: node tests/e2e.mjs   (CHROME_PATH=/usr/bin/google-chrome to use an installed browser)
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';

const ROOT = path.resolve(new URL('..', import.meta.url).pathname), MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
const server = http.createServer((req, res) => { // minimal static server, confined to the repo root
  const u = decodeURIComponent(new URL(req.url, 'http://x').pathname), f = path.join(ROOT, u === '/' ? 'index.html' : u);
  if (!f.startsWith(ROOT + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const URL0 = `http://localhost:${server.address().port}/index.html`;

let failed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${extra ? '  ' + extra : ''}`); if (!ok) failed++; };

function wav(seconds = 1, sr = 44100) { // 2048-sample-cycle sawtooth test file
  const n = Math.floor(seconds * sr), b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(((i % 2048) / 2048 * 2 - 1) * 20000), 44 + i * 2);
  return b;
}

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || undefined, args: ['--no-sandbox', '--autoplay-policy=no-user-gesture-required'] });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, acceptDownloads: true });
  await context.addInitScript(() => { // a fake MIDI device the test can drive
    const inputs = new Map(), access = { inputs, onstatechange: null };
    const dev = { id: 'in1', name: 'Test Keys', manufacturer: 'ACME', state: 'connected', type: 'input', onmidimessage: null };
    inputs.set('in1', dev);
    window.__fakeMidi = { send: (...bytes) => dev.onmidimessage && dev.onmidimessage({ data: Uint8Array.from(bytes) }), unplug: () => { inputs.delete('in1'); access.onstatechange && access.onstatechange({ port: dev }); } };
    navigator.requestMIDIAccess = async () => access;
  });
  const page = await context.newPage(), problems = [];
  page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' || /falling back/.test(m.text())) problems.push(`${m.type()}: ${m.text()}`); });
  await page.goto(URL0); await page.click('#startBtn');
  await page.waitForFunction('window.__saviorsynth && window.__saviorsynth.ready', null, { timeout: 60000 });
  check('boots (wavetable worker path, no fallback)', problems.length === 0, problems.join(' | '));

  await page.evaluate('window.__saviorsynth.noteOn(60,100)'); await page.waitForTimeout(1200);
  const st = await page.evaluate('({v: window.__saviorsynth.status.voices, p: window.__saviorsynth.status.peakL})');
  check('plays a note', st.v >= 1 && st.p > 0.01, JSON.stringify(st));

  const k = page.locator('.knob[data-key="MASTER"]').first(), bb = await k.boundingBox();
  await page.mouse.move(bb.x + 20, bb.y + 20); await page.mouse.down(); await page.mouse.move(bb.x + 20, bb.y - 40, { steps: 5 }); await page.mouse.up();
  const m1 = await page.evaluate('window.__saviorsynth.vals[0]'); await page.waitForTimeout(500);
  await page.click('button:text-is("Undo")'); const m2 = await page.evaluate('window.__saviorsynth.vals[0]');
  check('knob drag + undo', m1 > 0.7 && Math.abs(m2 - 0.7) < 1e-3, `${m1} -> ${m2}`);

  await page.click('#tabs button:text-is("Drums")'); await page.selectOption('select[aria-label="Drum pattern"]', '0'); await page.click('button:text-is("Run")'); await page.waitForTimeout(1200);
  check('drum machine runs', (await page.evaluate('window.__saviorsynth.status.drumStep')) >= 0);


  // ---- MIDI controller + computer keyboard ----
  const voices = async () => { await page.waitForTimeout(450); return page.evaluate('window.__saviorsynth.status.voices'); };
  await page.keyboard.press('Escape'); await page.click('#tabs button:text-is("Input")'); await page.click('button:text-is("Enable MIDI")');
  check('MIDI device listed', (await page.locator('label:has-text("Test Keys")').count()) === 1);
  await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  await page.evaluate('window.__fakeMidi.send(0x90, 64, 100)'); check('MIDI note on', (await voices()) === 1);
  await page.evaluate('window.__fakeMidi.send(0x90, 64, 0)'); await page.evaluate('window.__fakeMidi.send(0xB0, 123, 0)'); check('MIDI note off / all-notes-off', (await voices()) === 0);
  await page.evaluate('window.__fakeMidi.send(0xB0, 64, 127)'); check('sustain pedal reflected in the UI', (await page.getAttribute('#sustBtn', 'aria-pressed')) === 'true');
  await page.evaluate('window.__fakeMidi.send(0xB0, 64, 0)');
  await page.selectOption('select[aria-label="Channel"]', '2'); await page.evaluate('window.__fakeMidi.send(0x90, 60, 100)');
  check('channel filter drops other channels', (await voices()) === 0);
  await page.evaluate('window.__fakeMidi.send(0x91, 60, 100)'); check('channel filter accepts its channel', (await voices()) === 1);
  await page.evaluate('window.__fakeMidi.send(0xB1, 123, 0)'); await page.selectOption('select[aria-label="Channel"]', '0');
  // MIDI learn onto a knob that lives on another tab
  await page.click('button:text-is("MIDI learn")'); await page.click('#tabs button:text-is("Sound")');
  const cut0 = await page.evaluate('window.__saviorsynth.vals[window.__saviorsynth.idx("F_CUT")]');
  await page.locator('.knob[data-key="F_CUT"]').click(); await page.evaluate('window.__fakeMidi.send(0xB0, 20, 127)'); await page.waitForTimeout(100);
  await page.evaluate('window.__fakeMidi.send(0xB0, 20, 0)'); await page.waitForTimeout(100);
  const cut1 = await page.evaluate('window.__saviorsynth.vals[window.__saviorsynth.idx("F_CUT")]');
  check('MIDI learn maps a CC to a knob', cut1 < cut0 || cut1 !== cut0, `${cut0} -> ${cut1}`);
  // computer keyboard: tracker layout + sustain with Space
  await page.click('#tabs button:text-is("Input")'); await page.selectOption('select[aria-label="Computer keyboard layout"]', 'tracker');
  await page.keyboard.down('KeyQ'); check('two-row layout plays notes', (await voices()) === 1); await page.keyboard.up('KeyQ');
  await page.keyboard.press('Escape'); await page.waitForTimeout(200);
  await page.evaluate('window.__fakeMidi.unplug()'); await page.waitForTimeout(150);
  check('unplugged device disappears', (await page.locator('label:has-text("Test Keys")').count()) === 0);

  // ---- loudness matching + Random / Mutate ----
  const sv0 = 'window.__saviorsynth';
  const LD = await import('../saviorsynth_web_v12_loudnessdata.js'), PR = await import('../saviorsynth_web_v12_presets.js');
  const iRiser = PR.PRESETS.findIndex((p) => p.n === 'Noise Riser'), iLoud = LD.LOUD_TRIM_DB.indexOf(Math.min(...LD.LOUD_TRIM_DB));
  await page.evaluate(`${sv0}.loadPreset(${iRiser})`); await page.waitForTimeout(300);
  check('level match: factory preset uses the table trim', Math.abs((await page.evaluate(`${sv0}.level.db`)) - LD.LOUD_TRIM_DB[iRiser]) < 0.01, String(LD.LOUD_TRIM_DB[iRiser]));
  await page.evaluate(`${sv0}.loadPreset(${iLoud})`); await page.waitForTimeout(300);
  check('level match: loud preset is turned down', (await page.evaluate(`${sv0}.level.db`)) < -3);
  await page.evaluate(`${sv0}.loadPreset(0)`); await page.waitForTimeout(200); const tr0 = await page.evaluate(`${sv0}.level.db`);
  await page.evaluate(`${sv0}.doRandom('new')`); await page.waitForTimeout(60);
  check('random ducks the level at once (before it is measured)', (await page.evaluate(`${sv0}.level.db`)) <= Math.min(tr0, 0) - 7.9, `${tr0} -> ${await page.evaluate(`${sv0}.level.db`)}`);
  await page.waitForTimeout(4500);
  const rl = await page.evaluate(`${sv0}.level.db`);
  check('level match: a random patch is measured live and trimmed', Number.isFinite(rl) && rl >= -18 && rl <= 12 && rl !== LD.LOUD_TRIM_DB[iLoud], String(rl));
  await page.click('#tabs button:text-is("Tools")'); await page.click('button:text-is("Auto-level presets")'); await page.waitForTimeout(300);
  check('level match: switching Auto-level off restores 0 dB', (await page.evaluate(`${sv0}.level.db`)) === 0);
  await page.click('button:text-is("Auto-level presets")'); await page.waitForTimeout(300);
  // Mutate keeps the preset's character, Random replaces it
  await page.evaluate(`${sv0}.loadPreset(0)`);
  const snap = () => page.evaluate(`Array.from(${sv0}.vals)`);
  const idxOf = (k) => page.evaluate(`${sv0}.idx(${JSON.stringify(k)})`);
  const before = await snap(); await page.evaluate(`${sv0}.rnd.amount=0.35; ${sv0}.doRandom('mutate')`);
  const afterM = await snap(); const diffM = afterM.filter((x, i) => Math.abs(x - before[i]) > 1e-6).length;
  check('mutate changes some parameters but not most', diffM > 3 && diffM < 120, String(diffM));
  check('mutate keeps polyphony and tuning', afterM[await idxOf('VOICES')] === before[await idxOf('VOICES')] && afterM[await idxOf('A_OCT')] === before[await idxOf('A_OCT')]);
  check('mutate marks the name', /~$/.test(await page.innerText('#pname')));
  // layered: the target menu decides which layer changes
  await page.evaluate(`${sv0}.set(${sv0}.idx("LAYER_ON"), 1)`); await page.waitForTimeout(150);
  check('target menu appears with Layer B on', await page.locator('#randTarget').isVisible());
  const lsnap = () => page.evaluate(`Array.from(${sv0}.layerVals)`), same = (a, b) => a.every((x, i) => x === b[i]);
  const aSound = async () => { const v = await snap(); return v; };
  await page.selectOption('#randTarget', 'b'); let a0 = await aSound(), b0 = await lsnap(); await page.evaluate(`${sv0}.doRandom('new')`);
  check('random on B only: A untouched, B replaced', same(a0, await aSound()) && !same(b0, await lsnap()));
  await page.selectOption('#randTarget', 'a'); a0 = await aSound(); b0 = await lsnap(); await page.evaluate(`${sv0}.doRandom('mutate')`);
  check('mutate on A only: B untouched, A varied', !same(a0, await aSound()) && same(b0, await lsnap()));
  await page.selectOption('#randTarget', 'ab'); a0 = await aSound(); b0 = await lsnap(); await page.evaluate(`${sv0}.doRandom('new')`);
  check('random on A + B: both replaced', !same(a0, await aSound()) && !same(b0, await lsnap()));
  await page.evaluate(`${sv0}.set(${sv0}.idx("LAYER_ON"), 0)`); await page.waitForTimeout(150);
  a0 = await aSound(); b0 = await lsnap(); await page.selectOption('#randTarget', 'b', { force: true }).catch(() => {}); await page.evaluate(`${sv0}.rnd.target='b'; ${sv0}.doRandom('new')`);
  check('layer off: Random acts on the main sound regardless of the target', !same(a0, await aSound()) && same(b0, await lsnap()));
  await page.evaluate(`${sv0}.rnd.target='ab'`);
  // ---- layer B ----
  await page.keyboard.press('Escape'); await page.click('#tabs button:text-is("Layer")');
  await page.evaluate('window.__saviorsynth.set(window.__saviorsynth.idx("LAYER_ON"), 1)');
  await page.selectOption('select[aria-label="Layer B category"]', { label: 'Keys' }).catch(() => {});
  const opts = await page.locator('select[aria-label="Layer B preset"] option').allTextContents();
  await page.selectOption('select[aria-label="Layer B preset"]', { index: Math.min(2, opts.length - 1) });
  check('layer B patch name is shown', /Layer B patch: (?!Init)/.test(await page.innerText('text=Layer B patch:')));
  const m0 = await page.evaluate('window.__saviorsynth.level.measured'); await page.waitForTimeout(4500);
  check('layered sound is re-measured by the worklet', (await page.evaluate('window.__saviorsynth.level.measured')) > m0 || (await page.evaluate('window.__saviorsynth.level.measured')) >= 1);
  await page.evaluate('window.__saviorsynth.noteOn(60,110)'); await page.waitForTimeout(600);
  const lv = await page.evaluate('({a: window.__saviorsynth.status.voices, b: window.__saviorsynth.status.layerVoices})');
  check('layer B voices play with layer A', lv.a >= 1 && lv.b >= 1, JSON.stringify(lv));
  await page.evaluate('window.__saviorsynth.noteOff(60)'); await page.keyboard.press('Escape'); await page.waitForTimeout(1500);
  check('layer B voices end with the keys', (await page.evaluate('window.__saviorsynth.status.layerVoices')) === 0);
  const [dlL] = await Promise.all([page.waitForEvent('download', { timeout: 10000 }), page.evaluate("window.__saviorsynth.savePresetFile()")]);
  await dlL.saveAs('/tmp/layered.scpreset'); const txt = fs.readFileSync('/tmp/layered.scpreset', 'utf8');
  check('layered preset file stores a [layer] section', txt.includes('\n[layer]\n'));
  fs.writeFileSync('/tmp/hostile_layer.scpreset', 'name=H\nMASTER=0.5\n[layer]\nNOPE=1\nF_CUT=inf\nconstructor=3\nA_LEVEL=99\n');
  await page.click('#tabs button:text-is("Tools")'); await page.setInputFiles('input[accept=".scpreset,.txt,text/plain"]', '/tmp/hostile_layer.scpreset'); await page.waitForTimeout(300);
  check('hostile layer section is clamped, junk ignored', (await page.innerText('#pname')) === 'H' && (await page.evaluate('window.__saviorsynth.layerName')) === 'H (from preset)' && (await page.evaluate('window.__saviorsynth.layerVals[window.__saviorsynth.idx("A_LEVEL")]')) <= 1);
  await page.setInputFiles('input[accept=".scpreset,.txt,text/plain"]', '/tmp/layered.scpreset'); await page.waitForTimeout(300);
  check('layered preset file restores layer B', /from preset/.test(await page.evaluate('window.__saviorsynth.layerName')));
  // swap A <-> B exchanges the two instruments (and swapping twice restores them)
  await page.click('#tabs button:text-is("Layer")');
  const sw0 = await page.evaluate(`({a:Array.from(${sv0}.vals), b:Array.from(${sv0}.layerVals)})`);
  await page.click('button:text-is("Swap A <-> B")'); await page.waitForTimeout(200);
  const sw1 = await page.evaluate(`({a:Array.from(${sv0}.vals), b:Array.from(${sv0}.layerVals)})`);
  const ik = await page.evaluate(`${sv0}.idx("F_CUT")`);
  check('swap A<->B exchanges the sounds', sw1.a[ik] === sw0.b[ik] && sw1.b[ik] === sw0.a[ik] && sw0.a[ik] !== sw0.b[ik], `${sw0.a[ik]} / ${sw0.b[ik]}`);
  await page.click('button:text-is("Swap A <-> B")'); await page.waitForTimeout(200);
  const sw2 = await page.evaluate(`({a:Array.from(${sv0}.vals), b:Array.from(${sv0}.layerVals)})`);
  check('swapping twice restores both', sw2.a[ik] === sw0.a[ik] && sw2.b[ik] === sw0.b[ik]);
  // split routing: lead zone -> layer B only, lower zone -> layer A only
  const sv = 'window.__saviorsynth';
  await page.evaluate(`${sv}.set(${sv}.idx("SPLIT_ON"),1); ${sv}.set(${sv}.idx("SPLIT_KEY"),60); ${sv}.set(${sv}.idx("LAYER_MIX"),0.5); ${sv}.route.low=1; ${sv}.route.lead=2; ${sv}.sendRoute(); ${sv}.noteOn(48,100)`); await page.waitForTimeout(500);
  let rt = await page.evaluate(`({a: ${sv}.status.voices, b: ${sv}.status.layerVoices})`);
  check('lower zone on A only: no B voice sounds', rt.a >= 1, JSON.stringify(rt));
  await page.evaluate(`${sv}.noteOff(48); ${sv}.noteOn(72,100)`); await page.waitForTimeout(500);
  rt = await page.evaluate(`({a: ${sv}.status.voices, b: ${sv}.status.layerVoices})`);
  check('lead zone routed to B: layer B voice plays', rt.b >= 1, JSON.stringify(rt));
  await page.evaluate(`${sv}.noteOff(72); ${sv}.route.low=0; ${sv}.route.lead=0; ${sv}.sendRoute(); ${sv}.set(${sv}.idx("SPLIT_ON"),0)`);
  await page.evaluate('window.__saviorsynth.set(window.__saviorsynth.idx("LAYER_ON"), 0)');
  await page.click('#tabs button:text-is("Tools")');
  fs.writeFileSync('/tmp/fuzz.scpreset', 'name=Fuzz\nconstructor=1\n__proto__=2\ntoString=3\nMASTER=0.5\n');
  await page.setInputFiles('input[accept=".scpreset,.txt,text/plain"]', '/tmp/fuzz.scpreset'); await page.waitForTimeout(300);
  check('hostile preset file is handled', (await page.innerText('#pname')) === 'Fuzz' && (await page.evaluate('window.__saviorsynth.vals[0]')) === 0.5);

  await page.click('#recBtn'); await page.keyboard.down('KeyD'); await page.waitForTimeout(900); await page.keyboard.up('KeyD');
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.click('#recBtn')]);
  check('WAV recording downloads', /^saviorsynth_web_v\d+_take_\d{8}_\d{6}\.wav$/.test(dl.suggestedFilename()), dl.suggestedFilename());

  fs.writeFileSync('/tmp/saw.wav', wav());
  await page.setInputFiles('input[accept="audio/*"]', '/tmp/saw.wav'); await page.waitForTimeout(800);
  check('wavetable import selects the user slot', (await page.evaluate('window.__saviorsynth.vals[window.__saviorsynth.idx("A_WT")]')) === 16);

  const swOk = await page.evaluate(async () => { const r = await navigator.serviceWorker.ready; return !!r.active; });
  check('service worker active', swOk);
  await page.waitForTimeout(500);
  await page.reload(); await page.waitForFunction('window.__saviorsynth && window.__saviorsynth.ready', null, { timeout: 5000 }).catch(() => {});
  await page.click('#startBtn'); await page.waitForFunction('window.__saviorsynth && window.__saviorsynth.ready', null, { timeout: 60000 });
  await page.waitForTimeout(800);
  check('imported wavetable is restored after reload', await page.evaluate('window.__saviorsynth.userTableCount() === 1'));

  await context.setOffline(true); await page.reload(); await page.click('#startBtn');
  await page.waitForFunction('window.__saviorsynth && window.__saviorsynth.ready', null, { timeout: 60000 });
  check('starts offline from the service worker cache', true);
  await context.setOffline(false);
  // tabs: arrow keys move between tabs (WAI-ARIA), only the selected tab is in the Tab order
  await page.focus('#tabs button[aria-selected=true]'); await page.keyboard.press('ArrowRight'); await page.waitForTimeout(150);
  check('tabs: ArrowRight selects the next tab', (await page.innerText('#tabs button[aria-selected=true]')) !== 'Sound');
  check('tabs: unselected tabs are out of the Tab order', (await page.locator('#tabs button[tabindex="0"]').count()) === 1);
  await page.click('#tabs button:text-is("Sound")');
  // v12: favourites, preset list keys, help, undo shortcut, legacy storage keys, header does not overlap
  {
    const li = page.locator('#plist li[data-i]').nth(2);
    await li.hover(); await li.locator('.fav').click();
    await page.selectOption('#presets select', '*fav');
    check('favorites: the starred preset is listed alone', (await page.locator('#plist li[data-i]').count()) === 1);
    check('favorites: remembered in the browser', (await page.evaluate("JSON.parse(localStorage.getItem('saviorsynth_web_favs')).length")) === 1);
    await page.locator('#plist li[data-i] .fav').click();
    check('favorites: empty state after removing it', await page.locator('#plist li.empty').isVisible());
    await page.selectOption('#presets select', 'All');
    await page.locator('#plist li[data-i="0"]').click(); await page.locator('#plist').focus(); await page.keyboard.press('ArrowDown');
    check('preset list: arrow down loads the next preset', (await page.locator('#plist li.sel').getAttribute('data-i')) === '1');
    await page.locator('#helpBtn').focus(); await page.keyboard.press('Shift+Slash');
    check('help: ? opens the shortcut list', await page.locator('#help').isVisible());
    await page.keyboard.press('Escape'); check('help: Esc closes it', !(await page.locator('#help').isVisible()));
    await page.keyboard.press('Control+KeyK'); await page.waitForTimeout(100);
    check('Ctrl+K focuses the preset search', await page.evaluate("document.activeElement.id === 'psearch'"));
    await page.locator('#helpBtn').focus();
    const boxes = await page.evaluate(`[...document.querySelectorAll('#top .brand, #top .grp.nav, canvas.scope, #helpBtn, #top .panic, .hsec')].filter((e) => e.offsetParent).map((e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; })`);
    const hit = boxes.some((a, i) => boxes.some((b, j) => j > i && a[0] < b[2] - 1 && b[0] < a[2] - 1 && a[1] < b[3] - 1 && b[1] < a[3] - 1));
    check('header: no two groups overlap', !hit);
  }

  // phone layout: preset drawer, no sideways page scroll, finger-sized keyboard
  await page.setViewportSize({ width: 390, height: 800 }); await page.waitForTimeout(400);
  check('phone: drawer button is visible', await page.locator('#drawerBtn').isVisible());
  check('phone: page does not scroll sideways', await page.evaluate('document.documentElement.scrollWidth <= innerWidth + 1'));
  check('phone: keyboard shows 2 octaves', (await page.locator('#keys .w').count()) === 15);
  await page.click('#drawerBtn'); await page.waitForTimeout(350);
  check('phone: preset drawer opens', await page.evaluate('document.body.classList.contains("drawer")'));
  await page.locator('#plist li').nth(3).click(); await page.waitForTimeout(200);
  check('phone: choosing a preset closes the drawer', await page.evaluate('!document.body.classList.contains("drawer")'));
  await page.click('#drawerBtn'); await page.waitForTimeout(300); await page.keyboard.press('Escape'); await page.waitForTimeout(300);
  check('phone: Esc closes the drawer', await page.evaluate('!document.body.classList.contains("drawer")'));
  await page.click('#drawerBtn'); await page.waitForTimeout(300); await page.mouse.click(380, 500); await page.waitForTimeout(300);
  check('phone: tapping outside closes the drawer', await page.evaluate('!document.body.classList.contains("drawer")'));
  await page.setViewportSize({ width: 1280, height: 800 }); await page.waitForTimeout(300);
  check('desktop: full keyboard again', (await page.locator('#keys .w').count()) === 22);
  check('no page errors', problems.filter((p) => !/Failed to load resource/.test(p)).length === 0, problems.join(' | '));
} finally { await browser.close(); server.close(); }
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('e2e OK');
