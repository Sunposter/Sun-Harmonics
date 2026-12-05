/* ===== Scanbender DSP core: encode, effects, decode ===== */
var RATES = [44100, 48000, 96000, 192000];
var HDR = { leader: 0.2, start: 0.02, bit: 0.015, nbits: 54, f0: 1100, f1: 1300, fL: 1900, fS: 1200, amp: 0.5 };
var BB = { sync: -1.0, black: -0.5, white: 0.8 };
var MAX_SAMPLES = 32e6;

function bandParams(band, sr) {
  if (band === 2) return { fSync: 1200, fBlack: 1500, fWhite: 2300, fc: 1900, lpf: 1600 };
  if (band === 0) return { fSync: 1200, fBlack: 1500, fWhite: 2300, fc: 1900, lpf: 1200 };
  return { fSync: 0.06 * sr, fBlack: 0.09 * sr, fWhite: 0.21 * sr, fc: 0.15 * sr, lpf: 0.11 * sr };
}
function syncValue(p) {
  if (p.mode === 0) return (BB.sync - BB.black) / (BB.white - BB.black);
  var b = bandParams(p.band, p.sr);
  return (b.fSync - b.fBlack) / (b.fWhite - b.fBlack);
}
function syncLen(p) {
  if (p.mode === 0) return Math.max(12, Math.round(4 * p.spp));
  if (p.band === 0) return Math.round(0.005 * p.sr);
  return Math.max(48, Math.round(8 * p.spp));
}
function layout(p) {
  var sl = syncLen(p), porch = Math.round(sl / 2);
  var yLen = Math.round(p.w * p.spp), cw = Math.ceil(p.w / 2), cLen = Math.round(cw * p.spp);
  var o = sl + porch, scans = [];
  if (p.color === 0) { ['r', 'g', 'b'].forEach(function (c) { scans.push({ ch: c, off: o, len: yLen, px: p.w }); o += yLen; }); }
  else if (p.color === 1) { scans.push({ ch: 'y', off: o, len: yLen, px: p.w }); o += yLen; scans.push({ ch: 'c', off: o, len: cLen, px: cw }); o += cLen; }
  else { scans.push({ ch: 'y', off: o, len: yLen, px: p.w }); o += yLen; }
  return { sl: sl, porch: porch, scans: scans, lineLen: o };
}
function headerLength(sr) { return Math.round((HDR.leader + HDR.start + HDR.nbits * HDR.bit) * sr); }
function estimate(p) {
  if (p.mode === 2) { var S = stdSpec(p.std), n = Math.ceil((VIS_MS + S.pre + S.lines * S.lineMs + 50) * p.sr / 1000); return { samples: n, seconds: n / p.sr, lineLen: S.lineMs * p.sr / 1000 }; }
  var L = layout(p), n = headerLength(p.sr) + L.lineLen * p.h + Math.round(0.05 * p.sr);
  return { samples: n, seconds: n / p.sr, lineLen: L.lineLen, layout: L };
}

/* ---------- header ---------- */
function crc8(bits) {
  var c = 0;
  for (var i = 0; i < bits.length; i++) {
    var fb = ((c >> 7) & 1) ^ bits[i];
    c = (c << 1) & 255; if (fb) c ^= 0x07;
  }
  return c;
}
function packHeader(p) {
  var bits = [];
  function push(v, n) { for (var i = n - 1; i >= 0; i--) bits.push((v >> i) & 1); }
  push(11, 4); push(p.mode, 1); push(p.band || 0, 1); push(p.color, 2); push(RATES.indexOf(p.sr), 2);
  push(p.w, 14); push(p.h, 14); push(Math.round(p.spp * 4), 8);
  push(crc8(bits), 8);
  return bits;
}
function unpackHeader(bits) {
  var i = 0;
  function rd(n) { var v = 0; for (var k = 0; k < n; k++) v = (v << 1) | bits[i++]; return v; }
  if (crc8(bits.slice(0, 46)) !== (function () { var v = 0; for (var k = 46; k < 54; k++) v = (v << 1) | bits[k]; return v; })()) return null;
  if (rd(4) !== 11) return null;
  var p = { mode: rd(1), band: rd(1), color: rd(2), sr: RATES[rd(2)], w: rd(14), h: rd(14), spp: rd(8) / 4 };
  if (p.color > 2 || !p.w || !p.h || !p.spp) return null;
  return p;
}
function writeTones(out, pos0, segs, sr, amp) {
  // segs: [{t0,t1,f}] times relative to pos0 in seconds; phase continuous
  var ph = 0;
  for (var s = 0; s < segs.length; s++) {
    var a = pos0 + Math.round(segs[s].t0 * sr), b = pos0 + Math.round(segs[s].t1 * sr), w = 2 * Math.PI * segs[s].f / sr;
    for (var n = a; n < b; n++) { out[n] = amp * Math.sin(ph); ph += w; }
  }
  return ph;
}
function headerSegs(p) {
  var bits = packHeader(p), segs = [{ t0: 0, t1: HDR.leader, f: HDR.fL }, { t0: HDR.leader, t1: HDR.leader + HDR.start, f: HDR.fS }];
  var t = HDR.leader + HDR.start;
  for (var i = 0; i < bits.length; i++) { segs.push({ t0: t, t1: t + HDR.bit, f: bits[i] ? HDR.f1 : HDR.f0 }); t += HDR.bit; }
  return segs;
}
function goertzel(x, start, len, f, sr) {
  if (start < 0) { len += start; start = 0; }
  if (start + len > x.length) len = x.length - start;
  if (len <= 4) return 0;
  var w = 2 * Math.PI * f / sr, c = 2 * Math.cos(w), s1 = 0, s2 = 0;
  for (var n = 0; n < len; n++) { var s0 = x[start + n] + c * s1 - s2; s2 = s1; s1 = s0; }
  var pw = s1 * s1 + s2 * s2 - c * s1 * s2;
  return pw * 4 / (len * len); // ~ A^2 for a sinusoid of amplitude A
}
function meanSq(x, a, len) { var s = 0, e = Math.min(x.length, a + len); for (var n = Math.max(0, a); n < e; n++) s += x[n] * x[n]; return s / Math.max(1, len); }

function findHeader(x, sr) {
  var W = Math.round(0.01 * sr), hop = Math.round(W / 2);
  var maxScan = Math.min(x.length - W, Math.round(sr * 6));
  var run = 0, runStart = -1, fs = [];
  for (var p = 0; p < maxScan; p += hop) {
    var ms = meanSq(x, p, W), best = 0, bf = 0;
    if (ms > 1e-7) {
      for (var f = 1400; f <= 2400; f += 25) { var e = goertzel(x, p, W, f, sr); if (e > best) { best = e; bf = f; } }
    }
    var ok = ms > 1e-7 && best > 0.45 * 2 * ms && (run === 0 || Math.abs(bf - fs[fs.length - 1]) <= 50);
    if (ok) { if (run === 0) { runStart = p; fs = []; } run++; fs.push(bf); }
    if (!ok || p + hop >= maxScan) {
      if (run >= 10) {
        var res = tryHeaderAt(x, sr, runStart, p, fs);
        if (res) return res;
      }
      run = 0;
      if (ok === false && ms > 1e-7) { /* restart */ }
    }
  }
  return null;
}
function tryHeaderAt(x, sr, runStart, runEnd, fs) {
  // refine leader frequency
  var sorted = fs.slice().sort(function (a, b) { return a - b; }), coarse = sorted[sorted.length >> 1];
  var mid = Math.round((runStart + runEnd) / 2), WL = Math.min(Math.round(0.08 * sr), runEnd - runStart), best = 0, fL = coarse;
  for (var f = coarse - 40; f <= coarse + 40; f += 2) { var e = goertzel(x, mid - (WL >> 1), WL, f, sr); if (e > best) { best = e; fL = f; } }
  var shift = fL - HDR.fL, amp = Math.sqrt(best);
  var fS = HDR.fS + shift, W2 = Math.round(0.008 * sr), step = Math.max(1, Math.round(sr / 8000));
  var bestQ = -1, bestSc = -1e9;
  for (var q = runEnd - Math.round(0.03 * sr); q <= runEnd + Math.round(0.04 * sr); q += step) {
    var sc = goertzel(x, q, W2, fS, sr) + goertzel(x, q - W2, W2, fL, sr) - goertzel(x, q, W2, fL, sr) - goertzel(x, q - W2, W2, fS, sr);
    if (sc > bestSc) { bestSc = sc; bestQ = q; }
  }
  for (var q2 = bestQ - step; q2 <= bestQ + step; q2++) {
    var sc2 = goertzel(x, q2, W2, fS, sr) + goertzel(x, q2 - W2, W2, fL, sr) - goertzel(x, q2, W2, fL, sr) - goertzel(x, q2 - W2, W2, fS, sr);
    if (sc2 > bestSc) { bestSc = sc2; bestQ = q2; }
  }
  var origin = bestQ - Math.round(HDR.leader * sr);
  var f0 = HDR.f0 + shift, f1 = HDR.f1 + shift;
  for (var d = 0; d < 5; d++) {
    var off = [0, -1, 1, -2, 2][d] * Math.round(0.002 * sr), bits = [];
    for (var i = 0; i < HDR.nbits; i++) {
      var t0 = HDR.leader + HDR.start + i * HDR.bit;
      var a = origin + off + Math.round((t0 + HDR.bit * 0.15) * sr), len = Math.round(HDR.bit * 0.7 * sr);
      bits.push(goertzel(x, a, len, f1, sr) > goertzel(x, a, len, f0, sr) ? 1 : 0);
    }
    var p = unpackHeader(bits);
    if (p) return { params: p, origin: origin + off, dataStart: origin + off + headerLength(sr), shift: shift, amp: amp };
  }
  return null;
}

/* ---------- encoder ---------- */
function makePlanes(img, color) {
  var W = img.w, H = img.h, d = img.data, N = W * H, P = {};
  if (color === 0) {
    P.r = new Float32Array(N); P.g = new Float32Array(N); P.b = new Float32Array(N);
    for (var i = 0; i < N; i++) { P.r[i] = d[i * 4] / 255; P.g[i] = d[i * 4 + 1] / 255; P.b[i] = d[i * 4 + 2] / 255; }
    return P;
  }
  P.y = new Float32Array(N);
  for (var j = 0; j < N; j++) P.y[j] = (0.299 * d[j * 4] + 0.587 * d[j * 4 + 1] + 0.114 * d[j * 4 + 2]) / 255;
  if (color === 2) return P;
  var cw = Math.ceil(W / 2);
  P.u = new Float32Array(cw * H); P.v = new Float32Array(cw * H);
  for (var y = 0; y < H; y++) for (var cx = 0; cx < cw; cx++) {
    var su = 0, sv = 0, n = 0;
    for (var dy = 0; dy < 2; dy++) for (var dx = 0; dx < 2; dx++) {
      var yy = (y & ~1) + dy, xx = cx * 2 + dx; if (yy >= H || xx >= W) continue;
      var k = yy * W + xx, R = d[k * 4] / 255, G = d[k * 4 + 1] / 255, B = d[k * 4 + 2] / 255, Y = 0.299 * R + 0.587 * G + 0.114 * B;
      su += (B - Y) * 0.564 + 0.5; sv += (R - Y) * 0.713 + 0.5; n++;
    }
    P.u[y * cw + cx] = su / n; P.v[y * cw + cx] = sv / n;
  }
  return P;
}
function encode(img, o) {
  if (o.mode === 2) return encodeStd(img, o);
  var p = { mode: o.mode, band: o.band || 0, color: o.color, sr: o.sr, spp: o.spp, w: img.w, h: img.h };
  var L = layout(p), est = estimate(p);
  if (est.samples > MAX_SAMPLES) throw new Error('Signal would be ' + (est.samples / 1e6).toFixed(1) + 'M samples; limit is ' + MAX_SAMPLES / 1e6 + 'M. Reduce size or density.');
  var out = new Float32Array(est.samples), sr = p.sr;
  writeTones(out, 0, headerSegs(p), sr, HDR.amp);
  var pos = headerLength(sr), P = makePlanes(img, p.color), vs = syncValue(p);
  var line = new Float32Array(L.lineLen), cw = Math.ceil(p.w / 2);
  var B = p.mode === 1 ? bandParams(p.band, sr) : null, ph = 0, amp = 0.7;
  for (var y = 0; y < p.h; y++) {
    for (var i = 0; i < L.sl; i++) line[i] = vs;
    for (i = L.sl; i < L.sl + L.porch; i++) line[i] = 0;
    for (var s = 0; s < L.scans.length; s++) {
      var sc = L.scans[s], plane, rowW;
      if (sc.ch === 'c') { plane = (y & 1) ? P.u : P.v; rowW = cw; } else { plane = P[sc.ch]; rowW = p.w; }
      var base = y * rowW, k = sc.px / sc.len;
      for (i = 0; i < sc.len; i++) {
        var fx = (i + 0.5) * k - 0.5; if (fx < 0) fx = 0; if (fx > sc.px - 1) fx = sc.px - 1;
        var x0 = fx | 0, x1 = Math.min(x0 + 1, sc.px - 1), t = fx - x0;
        line[sc.off + i] = plane[base + x0] * (1 - t) + plane[base + x1] * t;
      }
    }
    if (p.mode === 0) {
      for (i = 0; i < L.lineLen; i++) out[pos + i] = BB.black + line[i] * (BB.white - BB.black);
    } else {
      var kf = 2 * Math.PI / sr, span = B.fWhite - B.fBlack;
      for (i = 0; i < L.lineLen; i++) { ph += kf * (B.fBlack + line[i] * span); out[pos + i] = amp * Math.sin(ph); }
      ph %= 2 * Math.PI;
    }
    pos += L.lineLen;
  }
  return { signal: out, params: p, dataStart: headerLength(sr), lineLen: L.lineLen };
}

/* ---------- filters ---------- */
function biquadLP(fc, sr, q) {
  var w = 2 * Math.PI * Math.min(fc, sr * 0.49) / sr, al = Math.sin(w) / (2 * q), c = Math.cos(w), a0 = 1 + al;
  return [(1 - c) / 2 / a0, (1 - c) / a0, (1 - c) / 2 / a0, -2 * c / a0, (1 - al) / a0];
}
function biquadHP(fc, sr, q) {
  var w = 2 * Math.PI * Math.min(fc, sr * 0.49) / sr, al = Math.sin(w) / (2 * q), c = Math.cos(w), a0 = 1 + al;
  return [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, -2 * c / a0, (1 - al) / a0];
}
var BW_Q4 = [0.5412, 1.3066], BW_Q6 = [0.5176, 0.7071, 1.9319];
function runBiquad(x, c) {
  var b0 = c[0], b1 = c[1], b2 = c[2], a1 = c[3], a2 = c[4], x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (var n = 0; n < x.length; n++) { var xn = x[n], yn = b0 * xn + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = xn; y2 = y1; y1 = yn; x[n] = yn; }
}
function groupDelayDC(coefs) {
  // numeric group delay at low frequency of cascaded biquads
  var w = 1e-3, tot = 0;
  coefs.forEach(function (c) {
    function ph(w) {
      var nr = c[0] + c[1] * Math.cos(w) + c[2] * Math.cos(2 * w), ni = -c[1] * Math.sin(w) - c[2] * Math.sin(2 * w);
      var dr = 1 + c[3] * Math.cos(w) + c[4] * Math.cos(2 * w), di = -c[3] * Math.sin(w) - c[4] * Math.sin(2 * w);
      return Math.atan2(ni, nr) - Math.atan2(di, dr);
    }
    tot += -(ph(w) - ph(0)) / w;
  });
  return tot;
}

/* ---------- FM demodulator -> value stream ---------- */
function fastAtan2(y, x) {
  var ax = x < 0 ? -x : x, ay = y < 0 ? -y : y, mx = ax > ay ? ax : ay, mn = ax > ay ? ay : ax;
  if (mx === 0) return 0;
  var a = mn / mx, s = a * a, r = ((-0.0464964749 * s + 0.15931422) * s - 0.327622764) * s * a + a;
  if (ay > ax) r = 1.57079637 - r; if (x < 0) r = 3.14159274 - r; if (y < 0) r = -r; return r;
}
function demodFM(x, sr, band, shift) {
  var B = bandParams(band, sr), C = BW_Q6.map(function (q) { return biquadLP(B.lpf, sr, q); });
  var a0 = C[0][0], a1 = C[0][1], a2 = C[0][2], a3 = C[0][3], a4 = C[0][4];
  var b0 = C[1][0], b1 = C[1][1], b2 = C[1][2], b3 = C[1][3], b4 = C[1][4];
  var c0 = C[2][0], c1 = C[2][1], c2 = C[2][2], c3 = C[2][3], c4 = C[2][4];
  var N = x.length, out = new Float32Array(N);
  var iA1 = 0, iA2 = 0, oA1 = 0, oA2 = 0, iB1 = 0, iB2 = 0, oB1 = 0, oB2 = 0, iC1 = 0, iC2 = 0, oC1 = 0, oC2 = 0;
  var qA1 = 0, qA2 = 0, pA1 = 0, pA2 = 0, qB1 = 0, qB2 = 0, pB1 = 0, pB2 = 0, qC1 = 0, qC2 = 0, pC1 = 0, pC2 = 0;
  var w = 2 * Math.PI * B.fc / sr, cw = Math.cos(w), sw = Math.sin(w), oc = 1, os = 0, pI = 0, pQ = 0;
  var k = sr / (2 * Math.PI) / (B.fWhite - B.fBlack), base = (B.fc - shift - B.fBlack) / (B.fWhite - B.fBlack);
  for (var n = 0; n < N; n++) {
    var xv = x[n], I = xv * oc, Q = -xv * os, y;
    y = a0 * I + a1 * iA1 + a2 * iA2 - a3 * oA1 - a4 * oA2; iA2 = iA1; iA1 = I; oA2 = oA1; oA1 = y; I = y;
    y = b0 * I + b1 * iB1 + b2 * iB2 - b3 * oB1 - b4 * oB2; iB2 = iB1; iB1 = I; oB2 = oB1; oB1 = y; I = y;
    y = c0 * I + c1 * iC1 + c2 * iC2 - c3 * oC1 - c4 * oC2; iC2 = iC1; iC1 = I; oC2 = oC1; oC1 = y; I = y;
    y = a0 * Q + a1 * qA1 + a2 * qA2 - a3 * pA1 - a4 * pA2; qA2 = qA1; qA1 = Q; pA2 = pA1; pA1 = y; Q = y;
    y = b0 * Q + b1 * qB1 + b2 * qB2 - b3 * pB1 - b4 * pB2; qB2 = qB1; qB1 = Q; pB2 = pB1; pB1 = y; Q = y;
    y = c0 * Q + c1 * qC1 + c2 * qC2 - c3 * pC1 - c4 * pC2; qC2 = qC1; qC1 = Q; pC2 = pC1; pC1 = y; Q = y;
    out[n] = fastAtan2(Q * pI - I * pQ, I * pI + Q * pQ) * k + base;
    pI = I; pQ = Q;
    var t = oc * cw - os * sw; os = oc * sw + os * cw; oc = t;
    if ((n & 4095) === 0) { var m = 1 / Math.sqrt(oc * oc + os * os); oc *= m; os *= m; }
  }
  var dl = Math.round(groupDelayDC(C));
  if (dl > 0) { out.copyWithin(0, dl); for (var j = N - dl; j < N; j++) out[j] = out[N - dl - 1]; }
  return out;
}

/* ---------- decoder ---------- */
function resampleLinear(x, from, to) {
  if (from === to) return x;
  var r = from / to, N = Math.floor((x.length - 1) / r), out = new Float32Array(N);
  for (var n = 0; n < N; n++) { var t = n * r, i = t | 0, f = t - i; out[n] = x[i] * (1 - f) + x[i + 1] * f; }
  return out;
}
function cget(pc, H, cw, yy, c0, c1, tt) { yy = yy < 0 ? 0 : yy > H - 1 ? H - 1 : yy; var r = yy * cw; return pc[r + c0] * (1 - tt) + pc[r + c1] * tt; }
function decode(x, xsr, d) {
  // d: {known, manual, useManual, lock, ppm, hoff, lineAgc, autotune}
  var cache = d.cache || null, hdr = null, p, start, shift = 0, gain = 1, src = 'header';
  if (!d.useManual) {
    if (cache && cache.hx === x) hdr = cache.hdr;
    else {
      var vis = function () { var r = findVIS(x, xsr); return r ? { params: stdParams(r.std, xsr), dataStart: r.dataStart, shift: r.shift, amp: r.amp } : null; };
      hdr = d.known && d.known.params.mode === 2 ? (vis() || findHeader(x, xsr)) : (findHeader(x, xsr) || vis());
      if (cache) { cache.hx = x; cache.hdr = hdr; }
    }
  }
  if (hdr) { p = hdr.params; start = hdr.dataStart; shift = hdr.shift; gain = hdr.amp / HDR.amp; }
  else if (!d.useManual && d.known) { p = d.known.params; start = Math.round(d.known.dataStart * xsr / p.sr); src = 'assumed'; }
  else if (d.manual) { p = d.manual; start = Math.round((d.manual.startSec || 0) * xsr); src = 'manual'; }
  else return { error: 'No header found. Enter parameters manually.' };
  if (p.mode === 2) {
    p = stdParams(p.std, xsr);
    var sh2 = d.autotune ? shift : 0, key2 = 'std|' + sh2 + '|' + xsr, v2;
    if (cache && cache.vx === x && cache.vkey === key2) v2 = cache.v; else { v2 = demodFM(x, xsr, 2, sh2); if (cache) { cache.vx = x; cache.vkey = key2; cache.v = v2; } }
    return decodeStd(v2, xsr, p, start, d, shift, src);
  }
  if (!p.sr) p.sr = xsr;
  var sr = p.sr, sig = x, startE = start;
  if (xsr !== sr) { sig = resampleLinear(x, xsr, sr); startE = Math.round(start * sr / xsr); }
  var L = layout(p), W = p.w, H = p.h, scale = 1 + (d.ppm || 0) * 1e-6, LL = L.lineLen * scale;
  var v = sig;
  if (p.mode === 1) {
    var sh = d.autotune ? shift * (sr / xsr) : 0, key = p.band + '|' + sh + '|' + sr + '|' + xsr;
    if (cache && cache.vx === x && cache.vkey === key) v = cache.v;
    else { v = demodFM(sig, sr, p.band, sh); if (cache) { cache.vx = x; cache.vkey = key; cache.v = v; } }
  }
  var N = v.length, sl = L.sl, porch = L.porch, vsync = syncValue(p);
  var expContrast = p.mode === 1 ? -vsync : (BB.black - BB.sync) * (gain || 1);
  var R = Math.round(sl * 2 + L.lineLen * 0.02);
  var starts = new Float64Array(H), sMean = new Float32Array(H), pMean = new Float32Array(H), locked = 0;
  var pos = startE;
  function wmean(a, len) { var s = 0, e = Math.min(N, a + len), c = 0; for (var i = Math.max(0, a); i < e; i++) { s += v[i]; c++; } return c ? s / c : 0; }
  for (var y = 0; y < H; y++) {
    var exp = y === 0 ? startE : pos + LL, st = exp;
    if (d.lock) {
      var a = Math.round(exp - R), b = Math.round(exp + R), sum = 0, best = 1e9, bq = -1;
      if (a < 0) a = 0;
      if (b + sl < N && a < b) {
        for (var i = a; i < a + sl; i++) sum += v[i];
        for (var q = a; q <= b; q++) { if (sum < best) { best = sum; bq = q; } sum += v[q + sl] - v[q]; }
        var sm = best / sl, pm = wmean(bq + sl + 1, Math.max(2, porch - 2));
        if (pm - sm > expContrast * 0.45) { st = bq; locked++; }
      }
    }
    starts[y] = st; pos = st;
    sMean[y] = wmean(Math.round(st) + 1, sl - 2); pMean[y] = wmean(Math.round(st) + sl + 1, Math.max(2, porch - 2));
  }
  // baseband level calibration
  var blk = new Float32Array(H), wht = new Float32Array(H);
  if (p.mode === 0) {
    var ss = Array.prototype.slice.call(sMean).sort(function (a, b) { return a - b; }), ps = Array.prototype.slice.call(pMean).sort(function (a, b) { return a - b; });
    var gs = ss[ss.length >> 1], gp = ps[ps.length >> 1];
    if (!(gp - gs > 0.02)) { gs = BB.sync * gain; gp = BB.black * gain; }
    var K = (BB.white - BB.black) / (BB.black - BB.sync);
    for (y = 0; y < H; y++) {
      var bs = gs, bp = gp;
      if (d.lineAgc) {
        var a2 = 0, b2 = 0, c2 = 0;
        for (var j = Math.max(0, y - 3); j <= Math.min(H - 1, y + 3); j++) { a2 += sMean[j]; b2 += pMean[j]; c2++; }
        bs = a2 / c2; bp = b2 / c2; if (!(bp - bs > 0.01)) { bs = gs; bp = gp; }
      }
      blk[y] = bp; wht[y] = bp + (bp - bs) * K;
    }
  } else { for (y = 0; y < H; y++) { blk[y] = 0; wht[y] = 1; } }
  // sample pixels
  var hoffS = (d.hoff || 0) * p.spp, cw = Math.ceil(W / 2);
  var planes = {}; L.scans.forEach(function (sc) { if (!planes[sc.ch]) planes[sc.ch] = new Float32Array(sc.px * H); });
  var chromaIsV = new Uint8Array(H);
  for (y = 0; y < H; y++) {
    var b0 = blk[y], ks = 1 / (wht[y] - b0);
    for (var s = 0; s < L.scans.length; s++) {
      var sc = L.scans[s], spx = sc.len / sc.px * scale, o = starts[y] + sc.off * scale + hoffS, pl = planes[sc.ch], row = y * sc.px;
      for (var xx = 0; xx < sc.px; xx++) {
        var i0 = Math.round(o + xx * spx), i1 = Math.round(o + (xx + 1) * spx); if (i1 <= i0) i1 = i0 + 1;
        var acc = 0, cnt = 0;
        for (var ii = i0; ii < i1; ii++) { if (ii >= 0 && ii < N) { acc += v[ii]; cnt++; } }
        pl[row + xx] = cnt ? ((acc / cnt) - b0) * ks : 0;
      }
    }
    chromaIsV[y] = (y & 1) ? 0 : 1;
  }
  // colour
  var rgba = new Uint8ClampedArray(W * H * 4);
  function cl(t) { return t < 0 ? 0 : t > 1 ? 255 : t * 255; }
  for (y = 0; y < H; y++) for (var x2 = 0; x2 < W; x2++) {
    var k = y * W + x2, R, G, Bc;
    if (p.color === 0) { R = planes.r[k]; G = planes.g[k]; Bc = planes.b[k]; }
    else if (p.color === 2) { R = G = Bc = planes.y[k]; }
    else {
      var Y = planes.y[k], fxc = (x2 - 0.5) / 2; if (fxc < 0) fxc = 0; var c0 = fxc | 0, c1 = Math.min(c0 + 1, cw - 1), tt = fxc - c0;

      var V, U;
      if (y & 1) { U = cget(planes.c, H, cw, y, c0, c1, tt); V = y + 1 < H ? (cget(planes.c, H, cw, y - 1, c0, c1, tt) + cget(planes.c, H, cw, y + 1, c0, c1, tt)) / 2 : cget(planes.c, H, cw, y - 1, c0, c1, tt); }
      else { V = cget(planes.c, H, cw, y, c0, c1, tt); U = y > 0 && y + 1 < H ? (cget(planes.c, H, cw, y - 1, c0, c1, tt) + cget(planes.c, H, cw, y + 1, c0, c1, tt)) / 2 : cget(planes.c, H, cw, y > 0 ? y - 1 : y + 1, c0, c1, tt); }
      R = Y + (V - 0.5) / 0.713; Bc = Y + (U - 0.5) / 0.564; G = (Y - 0.299 * R - 0.114 * Bc) / 0.587;
    }
    rgba[k * 4] = cl(R); rgba[k * 4 + 1] = cl(G); rgba[k * 4 + 2] = cl(Bc); rgba[k * 4 + 3] = 255;
  }
  return { w: W, h: H, rgba: rgba, params: p, source: src, locked: locked, shift: shift, lineLen: L.lineLen };
}

/* ---------- effects ---------- */
function rng(seed) { var a = seed >>> 0; return function () { a = (a + 0x6D2B79F5) >>> 0; var t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
var _gS = null, _gR = null;
function gauss(r) { if (_gR === r && _gS !== null) { var s = _gS; _gS = null; return s; } var u = r() || 1e-9, v = r(), m = Math.sqrt(-2 * Math.log(u)), a = 6.283185307 * v; _gS = m * Math.sin(a); _gR = r; return m * Math.cos(a); }
var HA = [0.6923878, 0.9360654322959, 0.9882295226860, 0.9987488452737], HB = [0.4021921162426, 0.8561710882420, 0.9722909545651, 0.9952884791278];
function freqShift(x, sr, off, depth, rate) {
  var A = Analytic(), ph = 0;
  for (var n = 0; n < x.length; n++) {
    var z = A(x[n]), f = off + depth * Math.sin(2 * Math.PI * rate * n / sr);
    ph += 2 * Math.PI * f / sr; if (ph > 1e4) ph %= 2 * Math.PI;
    x[n] = z[0] * Math.cos(ph) - z[1] * Math.sin(ph);
  }
}
/* analytic-signal stream: returns [re, im] of x as an analytic signal (90-degree allpass pair) */
function Analytic() {
  var sa = HA.map(function () { return [0, 0, 0, 0]; }), sb = HB.map(function () { return [0, 0, 0, 0]; }), prevA = 0, out = [0, 0];
  function ap(c, s, v) { var y = c * c * (v + s[3]) - s[1]; s[1] = s[0]; s[0] = v; s[3] = s[2]; s[2] = y; return y; }
  return function (v) {
    var a = v, b = v, i;
    for (i = 0; i < 4; i++) a = ap(HA[i], sa[i], a);
    for (i = 0; i < 4; i++) b = ap(HB[i], sb[i], b);
    out[0] = prevA; out[1] = -b; prevA = a; return out;
  };
}
/* smooth complex Gaussian process with roughly `spread` Hz bandwidth (Rayleigh fading gain) */
function GaussProc(r, spread, sr) {
  var M = Math.max(8, Math.round(sr / Math.max(0.01, spread * 3))), k = M, a = [gauss(r) * .7071, gauss(r) * .7071], b = [gauss(r) * .7071, gauss(r) * .7071], out = [0, 0];
  return function () {
    if (k >= M) { k = 0; a = b; b = [gauss(r) * .7071, gauss(r) * .7071]; }
    var t = 0.5 - 0.5 * Math.cos(Math.PI * k / M), w = 1 / Math.sqrt(t * t + (1 - t) * (1 - t)); k++;
    out[0] = (a[0] * (1 - t) + b[0] * t) * w; out[1] = (a[1] * (1 - t) + b[1] * t) * w; return out;
  };
}
function resizeRGBA(im, W, H) {
  if (im.w === W && im.h === H) return im;
  var d = new Uint8ClampedArray(W * H * 4), sx = im.w / W, sy = im.h / H;
  for (var y = 0; y < H; y++) {
    var fy = Math.min(im.h - 1, Math.max(0, (y + .5) * sy - .5)), y0 = fy | 0, y1 = Math.min(y0 + 1, im.h - 1), ty = fy - y0;
    for (var x = 0; x < W; x++) {
      var fx = Math.min(im.w - 1, Math.max(0, (x + .5) * sx - .5)), x0 = fx | 0, x1 = Math.min(x0 + 1, im.w - 1), tx = fx - x0;
      for (var c = 0; c < 4; c++) {
        var v = (im.data[(y0 * im.w + x0) * 4 + c] * (1 - tx) + im.data[(y0 * im.w + x1) * 4 + c] * tx) * (1 - ty) + (im.data[(y1 * im.w + x0) * 4 + c] * (1 - tx) + im.data[(y1 * im.w + x1) * 4 + c] * tx) * ty;
        d[(y * W + x) * 4 + c] = v;
      }
    }
  }
  return { w: W, h: H, data: d };
}
/* lossy transform codec: 50%-overlap sqrt-Hann STFT, masking threshold, coarse quantising, band limit */
function lossyCodec(x, sr, kbps, frame) {
  var Nf = frame, hop = Nf / 2, N = x.length, out = new Float32Array(N), win = new Float64Array(Nf), re = new Float64Array(Nf), im = new Float64Array(Nf);
  for (var i = 0; i < Nf; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / Nf));
  var cutoff = Math.min(sr * 0.49, 4000 + kbps * 100), cb = Math.min(Nf / 2, Math.round(cutoff / sr * Nf)), dyn = Math.pow(10, -(20 + kbps * 0.25) / 20), stepK = 1.2 * 32 / kbps;
  var edges = [0]; for (var e = 2; e < Nf / 2; e = Math.ceil(e * 1.35)) edges.push(e); edges.push(Nf / 2);
  for (var s = -hop; s < N; s += hop) {
    for (i = 0; i < Nf; i++) { var k = s + i; re[i] = (k >= 0 && k < N ? x[k] : 0) * win[i]; im[i] = 0; }
    fft(re, im);
    var mx = 0; for (i = 0; i <= Nf / 2; i++) { var m = re[i] * re[i] + im[i] * im[i]; if (m > mx) mx = m; }
    var thr = Math.sqrt(mx) * dyn;
    for (var bi = 0; bi < edges.length - 1; bi++) {
      var b0 = edges[bi], b1 = edges[bi + 1], en = 0;
      for (i = b0; i < b1; i++) en += re[i] * re[i] + im[i] * im[i];
      var step = Math.max(1e-9, Math.sqrt(en / (b1 - b0)) * stepK);
      for (i = b0; i < b1; i++) {
        if (i >= cb || Math.sqrt(re[i] * re[i] + im[i] * im[i]) < thr) { re[i] = 0; im[i] = 0; }
        else { re[i] = Math.round(re[i] / step) * step; im[i] = Math.round(im[i] / step) * step; }
      }
    }
    re[Nf / 2] = 0; im[Nf / 2] = 0;
    for (i = 1; i < Nf / 2; i++) { re[Nf - i] = re[i]; im[Nf - i] = -im[i]; }
    for (i = 0; i < Nf; i++) im[i] = -im[i];
    fft(re, im);
    for (i = 0; i < Nf; i++) { var k2 = s + i; if (k2 >= 0 && k2 < N) out[k2] += re[i] / Nf * win[i]; }
  }
  return out;
}
var _GT = null;
function gaussTable() { if (_GT) return _GT; var r = rng(12345); _GT = new Float32Array(65536); for (var i = 0; i < 65536; i++) _GT[i] = gauss(r); return _GT; }
function applyFx(src, sr, fx, seed, extra) {
  var x = new Float32Array(src), N = x.length, r = rng(seed || 1), n, i;
  var on = function (k) { return fx[k] && fx[k].on; };
  if (on('drive')) {
    var g = fx.drive.amount, cl = fx.drive.clip, nrm = Math.tanh(g);
    for (n = 0; n < N; n++) { var t = Math.tanh(g * x[n]) / nrm; x[n] = t > cl ? cl : t < -cl ? -cl : t; }
  }
  if (on('multipath')) {
    var m = fx.multipath, paths = [];
    for (i = 0; i < m.paths; i++) paths.push({ d: Math.max(1, Math.round(r() * m.spreadMs * sr / 1000)), g: m.strength * (0.35 + 0.65 * r()) * (r() < 0.5 ? -1 : 1) });
    var maxd = Math.max.apply(null, paths.map(function (p) { return p.d; }));
    for (n = N - 1; n >= maxd; n--) { var acc = x[n]; for (i = 0; i < paths.length; i++) acc += paths[i].g * x[n - paths[i].d]; x[n] = acc; }
  }
  if (on('echo')) {
    var e = fx.echo, d = Math.max(1, Math.round(e.delayMs * sr / 1000)), buf = new Float32Array(d), bi = 0;
    for (n = 0; n < N; n++) { var dl = buf[bi], xn = x[n]; buf[bi] = xn + e.feedback * dl; bi = (bi + 1) % d; x[n] = xn + e.mix * dl; }
  }
  if (on('flanger')) {
    var fz = fx.flanger, L3 = Math.ceil((fz.delayMs + fz.depthMs) * sr / 1000) + 6, hb = new Float32Array(L3), hq = 0;
    for (n = 0; n < N; n++) {
      var dd2 = (fz.delayMs + fz.depthMs * 0.5 * (1 - Math.cos(6.283 * fz.rate * n / sr))) * sr / 1000; if (dd2 < 1) dd2 = 1;
      var di2 = dd2 | 0, df2 = dd2 - di2, dv = hb[(hq - di2 + L3 * 2) % L3] * (1 - df2) + hb[(hq - di2 - 1 + L3 * 2) % L3] * df2;
      hb[hq] = x[n] + fz.feedback * dv; hq = (hq + 1) % L3; x[n] = (x[n] + fz.mix * dv) / (1 + fz.mix * 0.5);
    }
  }
  if (on('phaser')) {
    var pz = fx.phaser, pst = Math.max(1, pz.stages | 0), pzx = new Float64Array(pst), pzy = new Float64Array(pst), plo = Math.max(10, Math.min(pz.minHz, pz.maxHz)), phi = Math.min(sr * 0.45, Math.max(pz.minHz, pz.maxHz, plo + 1)), plr = Math.log(phi / plo), pfb = 0;
    for (n = 0; n < N; n++) {
      var lfo = 0.5 - 0.5 * Math.cos(6.283 * pz.rate * n / sr), tq = Math.tan(Math.PI * plo * Math.exp(plr * lfo) / sr), ac = (tq - 1) / (tq + 1), pv = x[n] + pz.feedback * pfb;
      for (i = 0; i < pst; i++) { var yv2 = ac * pv + pzx[i] - ac * pzy[i]; pzx[i] = pv; pzy[i] = yv2; pv = yv2; }
      pfb = pv; x[n] = (x[n] + pz.mix * pv) / (1 + pz.mix * 0.5);
    }
  }
  if (on('watterson')) {
    var wt = fx.watterson, A1 = Analytic(), d2 = Math.max(1, Math.round(wt.delayMs * sr / 1000)), bR = new Float32Array(d2), bI = new Float32Array(d2), ri = 0, g1 = GaussProc(r, wt.spread, sr), g2 = GaussProc(r, wt.spread, sr), nw = 1 / Math.sqrt(1 + wt.path2 * wt.path2);
    for (n = 0; n < N; n++) {
      var z = A1(x[n]), c1 = g1(), yv = z[0] * c1[0] - z[1] * c1[1], zr = bR[ri], zi = bI[ri];
      bR[ri] = z[0]; bI[ri] = z[1]; ri = (ri + 1) % d2;
      var c2 = g2(); x[n] = (yv + wt.path2 * (zr * c2[0] - zi * c2[1])) * nw;
    }
  }
  if (on('selective')) {
    var se = fx.selective, maxD = Math.ceil(se.delayMs * 1.6 * sr / 1000) + 4, hist = new Float32Array(maxD + 2), hp = 0, sp1 = r() * 6.28, sp2 = r() * 6.28;
    for (n = 0; n < N; n++) {
      hist[hp] = x[n];
      var tt0 = n / sr, dd = se.delayMs * sr / 1000 * (1 + 0.45 * Math.sin(6.283 * se.rate * tt0 + sp1) + 0.15 * Math.sin(6.283 * se.rate * 2.7 * tt0 + sp2));
      if (dd < 1) dd = 1; if (dd > maxD) dd = maxD;
      var di = dd | 0, df = dd - di, L2 = hist.length, a1 = hist[(hp - di + L2 * 2) % L2], a2 = hist[(hp - di - 1 + L2 * 2) % L2];
      x[n] = (x[n] - se.depth * (a1 * (1 - df) + a2 * df)) / (1 + se.depth * 0.5);
      hp = (hp + 1) % L2;
    }
  }
  if (on('aurora')) {
    var au = fx.aurora, A2 = Analytic(), gp = GaussProc(r, au.rate, sr), st = Math.sqrt(1 - au.depth), fl = Math.sqrt(au.depth);
    for (n = 0; n < N; n++) { var z2 = A2(x[n]), c = gp(), cr = st + fl * c[0], ci = fl * c[1]; x[n] = z2[0] * cr - z2[1] * ci; }
  }
  if (on('mistune')) freqShift(x, sr, fx.mistune.offset, fx.mistune.doppler, fx.mistune.rate);
  if (on('satellite')) {
    var sa = fx.satellite, A3 = Analytic(), phs = 0, half = Math.max(1e-3, sa.passLen / 2);
    for (n = 0; n < N; n++) {
      var u = (n / N - sa.passPos) / half, el = Math.abs(u) < 1 ? Math.pow(Math.cos(u * Math.PI / 2), 1.5) : 0;
      var gg = (sa.floor + (1 - sa.floor) * el) * (1 - sa.spinDepth * 0.5 * (1 + Math.cos(6.283 * sa.spin * n / sr)));
      phs += 6.283 * (-sa.doppler * Math.tanh(3 * u)) / sr; if (phs > 1e4 || phs < -1e4) phs %= 6.283;
      var z3 = A3(x[n]); x[n] = gg * (z3[0] * Math.cos(phs) - z3[1] * Math.sin(phs));
    }
  }
  if (on('fading')) {
    var f = fx.fading, p1 = r() * 6.28, p2 = r() * 6.28;
    for (n = 0; n < N; n++) { var tt = n / sr, l = 0.5 + 0.5 * (0.6 * Math.sin(6.283 * f.rate * tt + p1) + 0.4 * Math.sin(6.283 * f.rate * 2.37 * tt + p2)); x[n] *= 1 - f.depth * l * l; }
  }
  if (on('dropouts')) {
    var dr = fx.dropouts, tpos = 0;
    while (true) {
      tpos += -Math.log(r() || 1e-9) / Math.max(0.001, dr.rate) * sr; if (tpos >= N) break;
      var len = Math.round(-Math.log(r() || 1e-9) * dr.lengthMs * sr / 1000), ramp = Math.round(0.001 * sr) + 1;
      for (n = Math.round(tpos); n < Math.min(N, tpos + len + 2 * ramp); n++) {
        var k = n - tpos, w = k < ramp ? k / ramp : k > len + ramp ? 1 - (k - len - ramp) / ramp : 1;
        x[n] *= 1 - dr.depth * Math.max(0, Math.min(1, w));
      }
      tpos += len;
    }
  }
  if (on('crosstalk') && extra && extra.xt) {
    var xc = fx.crosstalk, xt = extra.xt, A4 = Analytic(), phx = 0, off0 = Math.round(xc.delay * sr);
    for (n = 0; n < N; n++) {
      var k3 = n - off0; if (k3 < 0) continue; if (k3 >= xt.length) break;
      var z4 = A4(xt[k3]); phx += 6.283 * xc.offset / sr; if (phx > 1e4) phx %= 6.283;
      x[n] += xc.level * (z4[0] * Math.cos(phx) - z4[1] * Math.sin(phx));
    }
  }
  if (on('interference')) {
    var it = fx.interference, ph = 0, ph50 = 0, mf = fx.interference.mains || 50;
    for (n = 0; n < N; n++) {
      var fr = it.freq + it.sweep * Math.sin(6.283 * it.sweepRate * n / sr); ph += 6.283 * fr / sr; ph50 += 6.283 * mf / sr;
      x[n] += it.level * Math.sin(ph) + it.hum * (Math.sin(ph50) + 0.5 * Math.sin(3 * ph50) + 0.25 * Math.sin(5 * ph50));
      if (ph > 1e4) ph %= 6.283; if (ph50 > 1e4) ph50 %= 6.283;
    }
  }
  if (on('noise')) {
    var nz = fx.noise, sg = nz.level;
    if (sg > 0) {
      var G = gaussTable(), xs = (Math.floor(r() * 4294967295) | 1) >>> 0;
      for (n = 0; n < N; n++) { xs ^= xs << 13; xs ^= xs >>> 17; xs ^= xs << 5; x[n] += sg * G[xs & 65535]; }
    }
    if (nz.crackle > 0 && nz.crackleLevel > 0) {
      var cp = 0;
      while (true) {
        cp += -Math.log(r() || 1e-9) / nz.crackle * sr; if (cp >= N) break;
        var a0 = nz.crackleLevel * (0.3 + 0.7 * r()) * (r() < 0.5 ? -1 : 1), dec = Math.exp(-1 / (0.0002 * sr + 1)), fr2 = 0.05 + r() * 0.3;
        for (n = Math.round(cp), i = 0; n < N && i < 0.003 * sr; n++, i++) { x[n] += a0 * Math.cos(6.283 * fr2 * i); a0 *= dec; }
      }
    }
  }
  if (on('filter')) {
    var fl = fx.filter;
    if (fl.high > 1) BW_Q4.forEach(function (q) { runBiquad(x, biquadHP(fl.high, sr, q)); });
    if (fl.low < sr * 0.49) BW_Q4.forEach(function (q) { runBiquad(x, biquadLP(fl.low, sr, q)); });
  }
  if (on('tape')) {
    var tp = fx.tape, out = new Float32Array(Math.ceil(N * 1.1) + 16), rp = 0, o = 0, fp = r() * 6.28;
    while (rp < N - 1 && o < out.length) {
      var ri = rp | 0, rf = rp - ri; out[o] = x[ri] * (1 - rf) + x[ri + 1] * rf;
      var tm = o / sr;
      rp += 1 + tp.speed * 1e-6 + tp.wow * 0.01 * Math.sin(6.283 * tp.wowRate * tm) + tp.flutter * 0.01 * Math.sin(6.283 * tp.flutterRate * tm + fp);
      o++;
    }
    x = out.slice(0, o); N = o;
  }
  if (on('codec')) x = lossyCodec(x, sr, fx.codec.kbps, fx.codec.frameLog ? 1 << fx.codec.frameLog : (fx.codec.frame || 1024));
  if (on('crush')) {
    var cr = fx.crush, qn = Math.pow(2, cr.bits - 1), hold = Math.max(1, Math.round(cr.hold)), hv = 0;
    for (n = 0; n < N; n++) { if (n % hold === 0) hv = Math.round(x[n] * qn) / qn; x[n] = hv; }
  }
  return x;
}

/* ---------- spectrogram ---------- */
function fft(re, im) {
  var n = re.length;
  for (var i = 1, j = 0; i < n; i++) { var bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { var t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (var len = 2; len <= n; len <<= 1) {
    var a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for (i = 0; i < n; i += len) { var cr = 1, ci = 0; for (var k = 0; k < len / 2; k++) { var ur = re[i + k], ui = im[i + k], vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci, vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr; re[i + k] = ur + vr; im[i + k] = ui + vi; re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi; var nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr; } }
  }
}
function spectrogram(x, sr, maxF, cols, rows) {
  var binHz = maxF / rows, size = 256; while (size < sr / binHz && size < 8192) size <<= 1;
  var out = new Uint8Array(cols * rows), re = new Float64Array(size), im = new Float64Array(size), win = new Float64Array(size), mags = new Float32Array(cols * rows), mx = -1e9;
  for (var i = 0; i < size; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (size - 1));
  for (var c = 0; c < cols; c++) {
    var ctr = Math.round((c + 0.5) * x.length / cols), a = ctr - size / 2;
    for (i = 0; i < size; i++) { var k = a + i; re[i] = (k >= 0 && k < x.length ? x[k] : 0) * win[i]; im[i] = 0; }
    fft(re, im);
    for (var r = 0; r < rows; r++) {
      var fb = (r + 0.5) * binHz / (sr / size), b0 = Math.floor(fb), b1 = Math.max(b0 + 1, Math.floor(fb + binHz / (sr / size))), m = 0;
      for (var b = b0; b < b1 && b < size / 2; b++) m = Math.max(m, re[b] * re[b] + im[b] * im[b]);
      var db = 10 * Math.log10(m + 1e-12); mags[c * rows + r] = db; if (db > mx) mx = db;
    }
  }
  for (i = 0; i < mags.length; i++) { var v = (mags[i] - (mx - 80)) / 80; out[i] = v < 0 ? 0 : v > 1 ? 255 : v * 255; }
  return { data: out, cols: cols, rows: rows, maxF: maxF };
}

/* ---------- WAV ---------- */
function writeWav(x, sr, float32, normalize) {
  var N = x.length, peak = 0;
  for (var n = 0; n < N; n++) { var a = Math.abs(x[n]); if (a > peak) peak = a; }
  var g = normalize && peak > 0.99 ? 0.99 / peak : 1, bps = float32 ? 4 : 2, dataLen = N * bps;
  var buf = new ArrayBuffer(44 + dataLen), dv = new DataView(buf);
  function str(o, s) { for (var i = 0; i < s.length; i++) dv.setUint8(o + i, s.charCodeAt(i)); }
  str(0, 'RIFF'); dv.setUint32(4, 36 + dataLen, true); str(8, 'WAVE'); str(12, 'fmt '); dv.setUint32(16, 16, true);
  dv.setUint16(20, float32 ? 3 : 1, true); dv.setUint16(22, 1, true); dv.setUint32(24, sr, true); dv.setUint32(28, sr * bps, true);
  dv.setUint16(32, bps, true); dv.setUint16(34, bps * 8, true); str(36, 'data'); dv.setUint32(40, dataLen, true);
  if (float32) { var f = new Float32Array(buf, 44, N); for (n = 0; n < N; n++) f[n] = x[n] * g; }
  else { for (n = 0; n < N; n++) { var s = Math.max(-1, Math.min(1, x[n] * g)); dv.setInt16(44 + n * 2, s < 0 ? s * 32768 : s * 32767, true); } }
  return buf;
}
function readWav(buf) {
  var dv = new DataView(buf);
  function str(o, l) { var s = ''; for (var i = 0; i < l; i++) s += String.fromCharCode(dv.getUint8(o + i)); return s; }
  if (buf.byteLength < 44 || str(0, 4) !== 'RIFF' || str(8, 4) !== 'WAVE') return null;
  var o = 12, fmt = null, data = null;
  while (o + 8 <= buf.byteLength) {
    var id = str(o, 4), len = dv.getUint32(o + 4, true);
    if (id === 'fmt ') fmt = { tag: dv.getUint16(o + 8, true), ch: dv.getUint16(o + 10, true), sr: dv.getUint32(o + 12, true), bits: dv.getUint16(o + 22, true) };
    if (id === 'data') { data = { o: o + 8, len: Math.min(len, buf.byteLength - o - 8) }; }
    o += 8 + len + (len & 1);
  }
  if (!fmt || !data) return null;
  var tag = fmt.tag === 65534 ? (fmt.bits === 32 ? 3 : 1) : fmt.tag;
  if (fmt.tag === 65534 && fmt.bits === 32) { try { tag = dv.getUint16(36 + 8 + 24, true) === 3 ? 3 : 1; } catch (e) { } }
  var bps = fmt.bits / 8, fr = Math.floor(data.len / (bps * fmt.ch)), out = new Float32Array(fr);
  for (var n = 0; n < fr; n++) {
    var p = data.o + n * bps * fmt.ch, v;
    if (tag === 3 && bps === 4) v = dv.getFloat32(p, true);
    else if (tag === 3 && bps === 8) v = dv.getFloat64(p, true);
    else if (bps === 1) v = (dv.getUint8(p) - 128) / 128;
    else if (bps === 2) v = dv.getInt16(p, true) / 32768;
    else if (bps === 3) { var b = dv.getUint8(p) | (dv.getUint8(p + 1) << 8) | (dv.getInt8(p + 2) << 16); v = b / 8388608; }
    else if (bps === 4) v = dv.getInt32(p, true) / 2147483648;
    else return null;
    out[n] = v;
  }
  return { samples: out, sr: fmt.sr };
}
/* stored zip (for hosts that only allow .zip downloads) */
var CRC_T = (function () { var t = new Uint32Array(256); for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(u8) { var c = 0xFFFFFFFF; for (var i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function zipStore(name, data) {
  var u8 = new Uint8Array(data), nm = [], i; for (i = 0; i < name.length; i++) nm.push(name.charCodeAt(i) & 255);
  var crc = crc32(u8), sz = u8.length, lh = new ArrayBuffer(30 + nm.length), d = new DataView(lh);
  d.setUint32(0, 0x04034b50, true); d.setUint16(4, 20, true); d.setUint16(8, 0, true); d.setUint32(14, crc, true); d.setUint32(18, sz, true); d.setUint32(22, sz, true); d.setUint16(26, nm.length, true);
  new Uint8Array(lh).set(nm, 30);
  var ch = new ArrayBuffer(46 + nm.length), c = new DataView(ch);
  c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint32(16, crc, true); c.setUint32(20, sz, true); c.setUint32(24, sz, true); c.setUint16(28, nm.length, true); c.setUint32(42, 0, true);
  new Uint8Array(ch).set(nm, 46);
  var eo = new ArrayBuffer(22), e = new DataView(eo);
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, 1, true); e.setUint16(10, 1, true); e.setUint32(12, ch.byteLength, true); e.setUint32(16, lh.byteLength + sz, true);
  return [lh, u8, ch, eo];
}

/* ---------- standard SSTV modes (real timings + VIS, decodable by MMSSTV/QSSTV/slowrx) ---------- */
var STD = {
  M1: { name: 'Martin M1', vis: 44, fam: 'martin', w: 320, h: 256, T: 146.432 },
  M2: { name: 'Martin M2', vis: 40, fam: 'martin', w: 320, h: 256, T: 73.216 },
  S1: { name: 'Scottie S1', vis: 60, fam: 'scottie', w: 320, h: 256, T: 138.24 },
  S2: { name: 'Scottie S2', vis: 56, fam: 'scottie', w: 320, h: 256, T: 88.064 },
  SDX: { name: 'Scottie DX', vis: 76, fam: 'scottie', w: 320, h: 256, T: 345.6 },
  R36: { name: 'Robot 36', vis: 8, fam: 'r36', w: 320, h: 240 },
  R72: { name: 'Robot 72', vis: 12, fam: 'r72', w: 320, h: 240 },
  PD50: { name: 'PD-50', vis: 93, fam: 'pd', w: 320, h: 256, px: 0.286 },
  PD90: { name: 'PD-90', vis: 99, fam: 'pd', w: 320, h: 256, px: 0.532 },
  PD120: { name: 'PD-120', vis: 95, fam: 'pd', w: 640, h: 496, px: 0.19 },
  PD160: { name: 'PD-160', vis: 98, fam: 'pd', w: 512, h: 400, px: 0.382 },
  PD180: { name: 'PD-180', vis: 96, fam: 'pd', w: 640, h: 496, px: 0.286 },
  PD240: { name: 'PD-240', vis: 97, fam: 'pd', w: 640, h: 496, px: 0.382 },
  PD290: { name: 'PD-290', vis: 94, fam: 'pd', w: 800, h: 616, px: 0.286 }
};
var VIS_MS = 910;
// one transmitted line as segments in ms: {ms, f} tone or {ms, ch, px} scan; 'sep36' = Robot 36 separator (1500 even / 2300 odd)
function stdSpec(key) {
  var m = STD[key], s = [], syncOff = 0, rows = 1, pre = 0;
  if (m.fam === 'martin') s = [{ ms: 4.862, f: 1200 }, { ms: 0.572, f: 1500 }, { ms: m.T, ch: 'g', px: m.w }, { ms: 0.572, f: 1500 }, { ms: m.T, ch: 'b', px: m.w }, { ms: 0.572, f: 1500 }, { ms: m.T, ch: 'r', px: m.w }, { ms: 0.572, f: 1500 }];
  else if (m.fam === 'scottie') { s = [{ ms: 1.5, f: 1500 }, { ms: m.T, ch: 'g', px: m.w }, { ms: 1.5, f: 1500 }, { ms: m.T, ch: 'b', px: m.w }, { ms: 9, f: 1200 }, { ms: 1.5, f: 1500 }, { ms: m.T, ch: 'r', px: m.w }]; syncOff = 3 + 2 * m.T; pre = 9; }
  else if (m.fam === 'r36') s = [{ ms: 9, f: 1200 }, { ms: 3, f: 1500 }, { ms: 88, ch: 'y', px: m.w }, { ms: 4.5, f: 'sep36' }, { ms: 1.5, f: 1900 }, { ms: 44, ch: 'c', px: m.w / 2 }];
  else if (m.fam === 'r72') s = [{ ms: 9, f: 1200 }, { ms: 3, f: 1500 }, { ms: 138, ch: 'y', px: m.w }, { ms: 4.5, f: 1500 }, { ms: 1.5, f: 1900 }, { ms: 69, ch: 'v', px: m.w / 2 }, { ms: 4.5, f: 2300 }, { ms: 1.5, f: 1900 }, { ms: 69, ch: 'u', px: m.w / 2 }];
  else { var T = m.px * m.w; s = [{ ms: 20, f: 1200 }, { ms: 2.08, f: 1500 }, { ms: T, ch: 'y0', px: m.w }, { ms: T, ch: 'v', px: m.w }, { ms: T, ch: 'u', px: m.w }, { ms: T, ch: 'y1', px: m.w }]; rows = 2; }
  var t = 0; s.forEach(function (g) { g.t = t; t += g.ms; });
  return { m: m, segs: s, lineMs: t, syncOff: syncOff, syncMs: s.filter(function (g) { return g.f === 1200; })[0].ms, rows: rows, lines: m.h / rows, pre: pre };
}
function stdParams(key, sr) { var S = stdSpec(key), sc = S.segs.filter(function (g) { return g.ch; })[0]; return { mode: 2, std: key, band: 0, color: 0, sr: sr, w: S.m.w, h: S.m.h, spp: +(sc.ms / sc.px * sr / 1000).toFixed(2) }; }
function timing(p) {
  if (p.mode === 2) { var S = stdSpec(p.std); return { start: (VIS_MS + S.pre) * p.sr / 1000, lineLen: S.lineMs * p.sr / 1000, rows: S.rows, lines: S.lines }; }
  return { start: headerLength(p.sr), lineLen: layout(p).lineLen, rows: 1, lines: p.h };
}
function cropResize(img, W, H) {
  var ar = W / H, iar = img.w / img.h, cw = img.w, ch = img.h, cx = 0, cy = 0;
  if (iar > ar) { cw = Math.round(img.h * ar); cx = Math.floor((img.w - cw) / 2); } else if (iar < ar) { ch = Math.round(img.w / ar); cy = Math.floor((img.h - ch) / 2); }
  if (cx || cy || cw !== img.w || ch !== img.h) { var d = new Uint8ClampedArray(cw * ch * 4); for (var y = 0; y < ch; y++) d.set(img.data.subarray(((y + cy) * img.w + cx) * 4, ((y + cy) * img.w + cx + cw) * 4), y * cw * 4); img = { w: cw, h: ch, data: d }; }
  return resizeRGBA(img, W, H);
}
function encodeStd(img, o) {
  var S = stdSpec(o.std), m = S.m, sr = o.sr, p = stdParams(o.std, sr), im = cropResize(img, m.w, m.h), D = im.data, W = m.w, H = m.h;
  var total = VIS_MS + S.pre + S.lines * S.lineMs + 50, N = Math.ceil(total * sr / 1000);
  if (N > MAX_SAMPLES) throw new Error('Signal would be ' + (N / 1e6).toFixed(1) + 'M samples; limit is ' + MAX_SAMPLES / 1e6 + 'M. Lower the sample rate.');
  var out = new Float32Array(N), fv = function (f) { return (f - 1500) / 800; };
  function fill(t0, t1, v) { var a = Math.round(t0 * sr / 1000), b = Math.min(N, Math.round(t1 * sr / 1000)); for (var n = a; n < b; n++) out[n] = v; }
  // VIS: leader, break, leader, start bit, 7 data bits LSB first (1 = 1100 Hz), even parity, stop bit
  var t = 0, bits = [], ones = 0; for (var i = 0; i < 7; i++) { var b = (m.vis >> i) & 1; bits.push(b); ones += b; } bits.push(ones & 1);
  fill(0, 300, fv(1900)); fill(300, 310, fv(1200)); fill(310, 610, fv(1900)); fill(610, 640, fv(1200));
  for (i = 0; i < 8; i++) fill(640 + i * 30, 670 + i * 30, fv(bits[i] ? 1100 : 1300));
  fill(880, 910, fv(1200)); t = VIS_MS;
  if (S.pre) { fill(t, t + S.pre, fv(1200)); t += S.pre; }
  // colour planes
  var P = {}, Np = W * H;
  function rgb(k) { return [D[k * 4], D[k * 4 + 1], D[k * 4 + 2]]; }
  if (m.fam === 'martin' || m.fam === 'scottie') { P.r = new Float32Array(Np); P.g = new Float32Array(Np); P.b = new Float32Array(Np); for (i = 0; i < Np; i++) { P.r[i] = D[i * 4] / 255; P.g[i] = D[i * 4 + 1] / 255; P.b[i] = D[i * 4 + 2] / 255; } }
  else {
    P.Y = new Float32Array(Np); P.V = new Float32Array(Np); P.U = new Float32Array(Np);
    for (i = 0; i < Np; i++) { var c = rgb(i); P.Y[i] = (16 + (65.738 * c[0] + 129.057 * c[1] + 25.064 * c[2]) / 256) / 255; P.V[i] = (128 + (112.439 * c[0] - 94.154 * c[1] - 18.285 * c[2]) / 256) / 255; P.U[i] = (128 + (-37.945 * c[0] - 74.494 * c[1] + 112.439 * c[2]) / 256) / 255; }
  }
  function rowVal(plane, row, px, frac) { var x = frac * px - 0.5; if (x < 0) x = 0; if (x > px - 1) x = px - 1; var x0 = x | 0, x1 = Math.min(x0 + 1, px - 1), f = x - x0; return plane[row * W + Math.min(W - 1, Math.floor(x0 * W / px))] * (1 - f) + plane[row * W + Math.min(W - 1, Math.floor(x1 * W / px))] * f; }
  function pairAvg(plane, y0) { var a = new Float32Array(W), y1 = Math.min(H - 1, y0 + 1); for (var x = 0; x < W; x++) a[x] = (plane[y0 * W + x] + plane[y1 * W + x]) / 2; return a; }
  for (var L = 0; L < S.lines; L++) {
    var t0 = t + L * S.lineMs;
    for (var s = 0; s < S.segs.length; s++) {
      var g = S.segs[s], a = Math.round((t0 + g.t) * sr / 1000), e = Math.min(N, Math.round((t0 + g.t + g.ms) * sr / 1000));
      if (g.f) { var f = g.f === 'sep36' ? (L & 1 ? 2300 : 1500) : g.f; for (var n = a; n < e; n++) out[n] = fv(f); continue; }
      var plane, row = L, src = null;
      if (g.ch === 'r' || g.ch === 'g' || g.ch === 'b') plane = P[g.ch];
      else if (g.ch === 'y') plane = P.Y;
      else if (g.ch === 'y0') { plane = P.Y; row = 2 * L; } else if (g.ch === 'y1') { plane = P.Y; row = 2 * L + 1; }
      else if (m.fam === 'pd') src = pairAvg(g.ch === 'v' ? P.V : P.U, 2 * L);
      else if (g.ch === 'c') src = pairAvg(L & 1 ? P.U : P.V, L & ~1);
      else src = pairAvg(g.ch === 'v' ? P.V : P.U, L & ~1);
      var len = e - a;
      for (n = a; n < e; n++) {
        var fr = (n - a + 0.5) / len;
        if (src) { var xx = fr * W - 0.5; if (xx < 0) xx = 0; if (xx > W - 1) xx = W - 1; var i0 = xx | 0, i1 = Math.min(i0 + 1, W - 1), ff = xx - i0; out[n] = src[i0] * (1 - ff) + src[i1] * ff; }
        else out[n] = rowVal(plane, row, W, fr);
      }
    }
  }
  var ph = 0, kf = 2 * Math.PI / sr, end = Math.round((t + S.lines * S.lineMs) * sr / 1000);
  for (var q = 0; q < N; q++) { if (q >= end) { out[q] = 0; continue; } ph += kf * (1500 + out[q] * 800); out[q] = 0.7 * Math.sin(ph); if (ph > 1e4) ph %= 2 * Math.PI; }
  return { signal: out, params: p, dataStart: (VIS_MS + S.pre) * sr / 1000, lineLen: S.lineMs * sr / 1000 };
}
function findVIS(x, sr) {
  var W = Math.round(0.01 * sr), hop = Math.round(W / 2), maxScan = Math.min(x.length - W, Math.round(sr * 12)), run = 0, runStart = -1, fs = [];
  for (var p = 0; p < maxScan; p += hop) {
    var ms = meanSq(x, p, W), best = 0, bf = 0;
    if (ms > 1e-7) for (var f = 1600; f <= 2200; f += 25) { var e = goertzel(x, p, W, f, sr); if (e > best) { best = e; bf = f; } }
    var ok = ms > 1e-7 && best > 0.45 * 2 * ms && (run === 0 || Math.abs(bf - fs[fs.length - 1]) <= 50);
    if (ok) { if (run === 0) { runStart = p; fs = []; } run++; fs.push(bf); }
    if ((!ok || p + hop >= maxScan) && run >= 16) { var r = tryVIS(x, sr, runStart, p, fs); if (r) return r; }
    if (!ok) run = 0;
  }
  return null;
}
function tryVIS(x, sr, runStart, runEnd, fs) {
  var sorted = fs.slice().sort(function (a, b) { return a - b; }), coarse = sorted[sorted.length >> 1];
  var mid = Math.round((runStart + runEnd) / 2), WL = Math.min(Math.round(0.1 * sr), runEnd - runStart), best = 0, fL = coarse;
  for (var f = coarse - 40; f <= coarse + 40; f += 2) { var e = goertzel(x, mid - (WL >> 1), WL, f, sr); if (e > best) { best = e; fL = f; } }
  var sh = fL - 1900, f12 = 1200 + sh, W2 = Math.round(0.008 * sr), step = Math.max(1, Math.round(sr / 8000)), bq = -1, bs = -1e9;
  function score(q) { return goertzel(x, q, W2, f12, sr) + goertzel(x, q - W2, W2, fL, sr) - goertzel(x, q, W2, fL, sr) - goertzel(x, q - W2, W2, f12, sr); }
  for (var q = runEnd - Math.round(0.03 * sr); q <= runEnd + Math.round(0.03 * sr); q += step) { var sc = score(q); if (sc > bs) { bs = sc; bq = q; } }
  for (var q2 = bq - step; q2 <= bq + step; q2++) { var s2 = score(q2); if (s2 > bs) { bs = s2; bq = q2; } }
  var bw = Math.round(0.03 * sr), cw = Math.round(0.018 * sr);
  function win(t) { return bq + Math.round(t * sr) + Math.round(0.006 * sr); }
  if (goertzel(x, win(0), cw, f12, sr) < goertzel(x, win(0), cw, fL, sr)) return null; // start bit must be 1200
  var code = 0, ones = 0;
  for (var i = 0; i < 8; i++) { var a = win(0.03 + i * 0.03), b1 = goertzel(x, a, cw, 1100 + sh, sr), b0 = goertzel(x, a, cw, 1300 + sh, sr), bit = b1 > b0 ? 1 : 0; if (i < 7) code |= bit << i; ones += bit; }
  if (ones & 1) return null;
  if (goertzel(x, win(0.27), cw, f12, sr) < goertzel(x, win(0.27), cw, fL, sr)) return null;
  for (var k in STD) if (STD[k].vis === code) { var S = stdSpec(k); return { std: k, dataStart: bq + Math.round((0.3 + S.pre / 1000) * sr), shift: sh, amp: Math.sqrt(best) }; }
  return null;
}
function decodeStd(v, sr, p, start, d, shift, src) {
  var S = stdSpec(p.std), m = S.m, W = m.w, H = m.h, k = sr / 1000, scale = 1 + (d.ppm || 0) * 1e-6, LL = S.lineMs * k * scale, N = v.length;
  var sl = Math.round(S.syncMs * k), so = S.syncOff * k * scale, porch = Math.max(4, Math.round(1.5 * k)), R = Math.round(sl * 2 + S.lineMs * k * 0.02), expC = 0.375;
  var hoffS = (d.hoff || 0) * (S.segs.filter(function (g) { return g.ch; })[0].ms / W) * k;
  var planes = {}; S.segs.forEach(function (g) { if (g.ch && !planes[g.ch]) planes[g.ch] = new Float32Array(g.px * S.lines); });
  var pos = start, locked = 0;
  function wmean(a, len) { var s = 0, e = Math.min(N, a + len), c = 0; for (var i = Math.max(0, a); i < e; i++) { s += v[i]; c++; } return c ? s / c : 0; }
  for (var L = 0; L < S.lines; L++) {
    var st = L === 0 ? start : pos + LL;
    if (d.lock) {
      var exp = st + so, a = Math.max(0, Math.round(exp - R)), b = Math.round(exp + R), sum = 0, best = 1e9, bq = -1;
      if (b + sl < N && a < b) {
        for (var i = a; i < a + sl; i++) sum += v[i];
        for (var q = a; q <= b; q++) { if (sum < best) { best = sum; bq = q; } sum += v[q + sl] - v[q]; }
        if (wmean(bq + sl + 1, porch - 2) - best / sl > expC * 0.45) { st = bq - so; locked++; }
      }
    }
    pos = st;
    for (var s = 0; s < S.segs.length; s++) {
      var g = S.segs[s]; if (!g.ch) continue;
      var o = st + g.t * k * scale + hoffS, spx = g.ms * k * scale / g.px, pl = planes[g.ch], row = L * g.px;
      for (var xx = 0; xx < g.px; xx++) {
        var i0 = Math.round(o + xx * spx), i1 = Math.round(o + (xx + 1) * spx); if (i1 <= i0) i1 = i0 + 1;
        var acc = 0, cnt = 0; for (var ii = i0; ii < i1; ii++) if (ii >= 0 && ii < N) { acc += v[ii]; cnt++; }
        pl[row + xx] = cnt ? acc / cnt : 0;
      }
    }
  }
  var rgba = new Uint8ClampedArray(W * H * 4);
  function put(y, x, R0, G0, B0) { var o = (y * W + x) * 4; rgba[o] = R0 * 255; rgba[o + 1] = G0 * 255; rgba[o + 2] = B0 * 255; rgba[o + 3] = 255; }
  function yuv(Y, V, U) { Y = Y * 255 - 16; V = V * 255 - 128; U = U * 255 - 128; return [(1.164 * Y + 1.596 * V) / 255, (1.164 * Y - 0.813 * V - 0.391 * U) / 255, (1.164 * Y + 2.018 * U) / 255]; }
  function ch(plane, px, line, x) { line = line < 0 ? 0 : line >= S.lines ? S.lines - 1 : line; var f = (x + 0.5) * px / W - 0.5; if (f < 0) f = 0; if (f > px - 1) f = px - 1; var a = f | 0, b = Math.min(a + 1, px - 1), t = f - a; return plane[line * px + a] * (1 - t) + plane[line * px + b] * t; }
  var y, x, c;
  if (m.fam === 'martin' || m.fam === 'scottie') { for (y = 0; y < H; y++) for (x = 0; x < W; x++) put(y, x, planes.r[y * W + x], planes.g[y * W + x], planes.b[y * W + x]); }
  else if (m.fam === 'pd') { for (y = 0; y < H; y++) { var Lp = y >> 1, yp = y & 1 ? planes.y1 : planes.y0; for (x = 0; x < W; x++) { c = yuv(yp[Lp * W + x], planes.v[Lp * W + x], planes.u[Lp * W + x]); put(y, x, c[0], c[1], c[2]); } } }
  else if (m.fam === 'r72') { for (y = 0; y < H; y++) for (x = 0; x < W; x++) { c = yuv(planes.y[y * W + x], ch(planes.v, W / 2, y, x), ch(planes.u, W / 2, y, x)); put(y, x, c[0], c[1], c[2]); } }
  else { var cp = W / 2; for (y = 0; y < H; y++) for (x = 0; x < W; x++) { var V, U; if (y & 1) { U = ch(planes.c, cp, y, x); V = y + 1 < H ? (ch(planes.c, cp, y - 1, x) + ch(planes.c, cp, y + 1, x)) / 2 : ch(planes.c, cp, y - 1, x); } else { V = ch(planes.c, cp, y, x); U = y > 0 && y + 1 < H ? (ch(planes.c, cp, y - 1, x) + ch(planes.c, cp, y + 1, x)) / 2 : ch(planes.c, cp, y > 0 ? y - 1 : y + 1, x); } c = yuv(planes.y[y * W + x], V, U); put(y, x, c[0], c[1], c[2]); } }
  return { w: W, h: H, rgba: rgba, params: p, source: src, locked: locked, shift: shift, lineLen: LL, lines: S.lines };
}

if (typeof module !== 'undefined') module.exports = { cropResize: cropResize, STD: STD, stdSpec: stdSpec, timing: timing, findVIS: findVIS, resizeRGBA: resizeRGBA, encode: encode, decode: decode, applyFx: applyFx, findHeader: findHeader, estimate: estimate, writeWav: writeWav, readWav: readWav, spectrogram: spectrogram, zipStore: zipStore, crc32: crc32 };
