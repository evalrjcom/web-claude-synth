import { PRESETS } from '../saviorsynth_web_v8_presets.js';
import { PARAMS, formatParam } from '../saviorsynth_web_v8_params.js';
const p = PRESETS[+process.argv[2]];
console.log(p.c, '/', p.n);
console.log(PARAMS.map((d, i) => (p.v[i] !== d.def ? `${d.k}=${formatParam(i, p.v[i])}` : null)).filter(Boolean).join('  '));
