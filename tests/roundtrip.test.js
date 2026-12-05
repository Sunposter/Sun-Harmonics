// Round-trip tests for the Sun Harmonics signal engine. Run with: npm test
const assert = require('node:assert');
const D = require('../src/dsp.js');

function testImage(W, H) {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const k = (y * W + x) * 4;
    d[k] = x / W * 255; d[k + 1] = y / H * 255; d[k + 2] = ((x >> 4) + (y >> 4)) & 1 ? 230 : 20; d[k + 3] = 255;
  }
  return { w: W, h: H, data: d };
}
function psnr(a, b) {
  let s = 0, n = 0;
  for (let i = 0; i < a.length; i++) { if (i % 4 === 3) continue; s += (a[i] - b[i]) ** 2; n++; }
  return s === 0 ? Infinity : 10 * Math.log10(255 * 255 / (s / n));
}
function luma(img) {
  const g = new Uint8ClampedArray(img.data);
  for (let i = 0; i < g.length; i += 4) { const y = 0.299 * g[i] + 0.587 * g[i + 1] + 0.114 * g[i + 2]; g[i] = g[i + 1] = g[i + 2] = y; }
  return g;
}

const img = testImage(320, 240);
const dec = { lock: true };
let failures = 0;
function check(name, fn) {
  try { fn(); console.log('ok   ' + name); }
  catch (e) { failures++; console.log('FAIL ' + name + '\n     ' + e.message); }
}

const cases = [
  ['baseband RGB', { mode: 0, color: 0, sr: 48000, spp: 1 }, 60],
  ['baseband YUV 44.1k', { mode: 0, color: 1, sr: 44100, spp: 1 }, 20],
  ['baseband mono', { mode: 0, color: 2, sr: 48000, spp: 1.5 }, 40],
  ['FM wide RGB', { mode: 1, band: 1, color: 0, sr: 48000, spp: 4 }, 22],
  ['FM wide YUV 96k', { mode: 1, band: 1, color: 1, sr: 96000, spp: 3 }, 18],
  ['FM classic SSTV', { mode: 1, band: 0, color: 0, sr: 48000, spp: 20 }, 24],
];
for (const [name, opts, minPsnr] of cases) {
  check(name + ' encodes and decodes cleanly', () => {
    const e = D.encode(img, opts);
    const r = D.decode(e.signal, opts.sr, Object.assign({ known: e }, dec));
    assert.strictEqual(r.source, 'header', 'header should be found');
    assert.strictEqual(r.locked, img.h, 'every line should lock');
    const ref = opts.color === 2 ? luma(img) : img.data;
    const q = psnr(ref, r.rgba);
    assert.ok(q >= minPsnr, `PSNR ${q.toFixed(1)} below ${minPsnr}`);
  });
}

check('header survives mistuning', () => {
  const e = D.encode(img, { mode: 1, band: 1, color: 0, sr: 48000, spp: 4 });
  const x = D.applyFx(e.signal, 48000, { mistune: { on: true, offset: -120, doppler: 0, rate: 0 } }, 1);
  const h = D.findHeader(x, 48000);
  assert.ok(h, 'header not found');
  assert.ok(Math.abs(h.shift + 120) < 10, 'measured shift ' + h.shift);
});

check('WAV round trip with leading silence', () => {
  const e = D.encode(img, { mode: 1, band: 1, color: 0, sr: 48000, spp: 4 });
  const pad = new Float32Array(e.signal.length + 12345); pad.set(e.signal, 12345);
  const w = D.readWav(D.writeWav(pad, 48000, false, true));
  const r = D.decode(w.samples, w.sr, dec);
  assert.strictEqual(r.source, 'header');
  assert.ok(psnr(img.data, r.rgba) > 22);
});

check('every effect runs and produces finite audio', () => {
  const e = D.encode(img, { mode: 1, band: 1, color: 1, sr: 48000, spp: 1 });
  const all = {
    drive: { on: true, amount: 3, clip: .9 }, multipath: { on: true, spreadMs: .3, strength: .4, paths: 3 },
    echo: { on: true, delayMs: 12, feedback: .35, mix: .4 },
    flanger: { on: true, delayMs: 1, depthMs: 1.5, rate: .25, feedback: .5, mix: .6 },
    phaser: { on: true, stages: 6, minHz: 300, maxHz: 4000, rate: .3, feedback: .4, mix: .6 },
    watterson: { on: true, delayMs: 1, spread: .5, path2: .8 }, selective: { on: true, depth: .8, delayMs: .5, rate: .25 },
    aurora: { on: true, rate: 25, depth: .6 }, mistune: { on: true, offset: 60, doppler: 20, rate: .2 },
    satellite: { on: true, doppler: 400, passPos: .5, passLen: 1, spin: .4, spinDepth: .3, floor: .08 },
    fading: { on: true, depth: .8, rate: .4 }, dropouts: { on: true, rate: .6, lengthMs: 30, depth: 1 },
    crosstalk: { on: true, level: .3, offset: 0, delay: 0 },
    interference: { on: true, freq: 3000, level: .06, sweep: 100, sweepRate: .2, hum: .02 },
    noise: { on: true, level: .05, crackle: 2, crackleLevel: .5 }, filter: { on: true, high: 50, low: 16000 },
    tape: { on: true, speed: 200, wow: .1, wowRate: .5, flutter: .05, flutterRate: 8 },
    codec: { on: true, kbps: 48, frameLog: 10 }, crush: { on: true, bits: 8, hold: 1 },
  };
  const x = D.applyFx(e.signal, 48000, all, 7, { xt: e.signal });
  for (let i = 0; i < x.length; i++) if (!Number.isFinite(x[i])) throw new Error('non-finite sample at ' + i);
  const r = D.decode(x, 48000, Object.assign({ known: e }, dec));
  assert.strictEqual(r.w, img.w);
});

check('decode cache gives identical pictures', () => {
  const e = D.encode(img, { mode: 1, band: 1, color: 1, sr: 48000, spp: 2 });
  const cache = {};
  const a = D.decode(e.signal, 48000, Object.assign({ known: e, cache }, dec));
  const b = D.decode(e.signal, 48000, Object.assign({ known: e, cache }, dec));
  assert.ok(psnr(a.rgba, b.rgba) === Infinity);
});


for (const key of Object.keys(D.STD)) {
  check('SSTV ' + D.STD[key].name + ': VIS code, timing and decode', () => {
    const m = D.STD[key], src = testImage(400, 300);
    const e = D.encode(src, { mode: 2, std: key, sr: 48000 });
    const v = D.findVIS(e.signal, 48000);
    assert.ok(v && v.std === key, 'VIS not recognised');
    const S = D.stdSpec(key), expected = 0.91 + S.pre / 1000 + S.lines * S.lineMs / 1000;
    assert.ok(Math.abs(e.signal.length / 48000 - expected) < 0.1, 'duration ' + (e.signal.length / 48000).toFixed(2) + ' s');
    const pad = new Float32Array(e.signal.length + 5000); pad.set(e.signal, 5000);
    const r = D.decode(pad, 48000, dec);
    assert.strictEqual(r.source, 'header');
    assert.ok(r.locked >= r.lines - 1, 'locked ' + r.locked + '/' + r.lines);
    const ref = D.cropResize(src, m.w, m.h), q = psnr(ref.data, r.rgba);
    assert.ok(q >= (m.fam === 'martin' || m.fam === 'scottie' ? 24 : 16), 'PSNR ' + q.toFixed(1));
  });
}

if (failures) { console.log(`\n${failures} test(s) failed`); process.exit(1); }
console.log('\nAll tests passed');
