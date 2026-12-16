/*
  Oblique-Light Topography (OLT): Auswertung im Browser (und in Node fuer Tests): Portierung der Python-Pipeline
  (Versatzkorrektur, robuste Normierung, Masken, normierte Differenzen,
  Gradient ueber Lichtrichtungen pro Pixel, Frankot-Chellappa-Integration).

  Alle Bilder: Float32Array, Zeilen zuerst (Index y*W + x), linear,
  skaliert auf 0..4095 (wie 12-Bit-RAW, damit die Konstanten passen).
  Koordinaten: Bild-x nach rechts, Bild-y nach unten. Laengen in mm werden
  ueber pxPerMm in Pixel umgerechnet.

  NAEHERUNGEN: LED als Punkt, Kamera senkrecht (orthographisch), lineares
  Modell Signal ~ Steigung in Lichtrichtung (Kennlinie unkalibriert),
  Schichten planparallel. Ergebnis ist eine relative Form ohne Einheit.
*/
(function (root) {
  'use strict';
  const DEG = Math.PI / 180;
  const ANGLES = [45, 135, 225, 315];

  const DEFAULTS = {
    dishDiameterMm: 90,
    stickRadiusMm: 50,
    ledsPerStick: 8,
    pitchMm: 6.4,
    ledHeightMm: 3.0,                 // LED-Mitte ueber der Probenoberflaeche
    layers: [{ t: 2.0, n: 1.5 }],     // Schichten unter der Probenoberflaeche bis zum Schirm
    autoRotation: true,
    rotationDeg: -94.8,               // Bildwinkel = rotationDeg + mirror * Laborwinkel
    mirror: -1,
    dishInner: 0.93,                  // Maske fuer Normierung (Anteil des Radius)
    dishCrop: 0.90,                   // Auswertebereich (Anteil des Radius)
    glintRatio: 1.6,                  // Glanzpunkt: >= 60 % heller als Umgebung
    smooth: true,
    normSigmaMm: 4.0,                 // Glaettung der Hintergrundschaetzung
    highpassMm: 3.4,                  // tiefe Frequenzen der Hoehe entfernen (0 = aus)
    sign: 1,
    useReference: true,               // Referenzbilder ohne Probe nutzen, falls alle 4 vorhanden
    refMinFrac: 0.02,                 // Referenz dunkler als 2 % ihres 99-%-Werts -> ungueltig
    autoReflect: true,                // LED-Spiegelungen automatisch maskieren
    reflectRatio: 2.0,                // Kern: >= 2x heller als die Umgebung (Top-Hat, je Richtung)
    reflectLowRatio: 1.1,             // Rand: vom Kern aus wachsen, solange >= 1.1x (Hysterese)
    reflectUnique: 1.3,               // in dieser Richtung >= 1.3x staerker als in jeder anderen
    reflectSizeMm: 2.0,               // Strukturgroesse: Punkte kleiner als das gelten als Spiegelung
    reflectDilateMm: 0.5,
    reflectMaxAreaMm2: 12,            // groessere zusammenhaengende Flaechen sind keine Spiegelung
    calib: null,                      // { k, nRef, nSample } -> Steigung und Hoehe in um
  };

  // ---------------- Grundoperationen ----------------
  function boxesForGauss(sigma, n) {
    const wIdeal = Math.sqrt((12 * sigma * sigma / n) + 1);
    let wl = Math.floor(wIdeal); if (wl % 2 === 0) wl--;
    const wu = wl + 2;
    const m = Math.round((12 * sigma * sigma - n * wl * wl - 4 * n * wl - 3 * n) / (-4 * wl - 4));
    const s = []; for (let i = 0; i < n; i++) s.push(i < m ? wl : wu);
    return s;
  }
  function boxH(src, dst, W, H, r) {
    const k = 1 / (2 * r + 1);
    for (let y = 0; y < H; y++) {
      const o = y * W; let acc = 0;
      for (let j = -r; j <= r; j++) acc += src[o + Math.min(W - 1, Math.max(0, j))];
      for (let x = 0; x < W; x++) {
        dst[o + x] = acc * k;
        acc += src[o + Math.min(W - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
      }
    }
  }
  function boxV(src, dst, W, H, r) {
    const k = 1 / (2 * r + 1);
    for (let x = 0; x < W; x++) {
      let acc = 0;
      for (let j = -r; j <= r; j++) acc += src[Math.min(H - 1, Math.max(0, j)) * W + x];
      for (let y = 0; y < H; y++) {
        dst[y * W + x] = acc * k;
        acc += src[Math.min(H - 1, y + r + 1) * W + x] - src[Math.max(0, y - r) * W + x];
      }
    }
  }
  // Gaussfilter, angenaehert durch drei Boxfilter
  function blur(src, W, H, sigma) {
    const a = Float32Array.from(src);
    if (!(sigma >= 0.5)) return a;
    const b = new Float32Array(a.length);
    for (const w of boxesForGauss(sigma, 3)) {
      const r = (w - 1) >> 1; if (r < 1) continue;
      boxH(a, b, W, H, r); boxV(b, a, W, H, r);
    }
    return a;
  }
  function rankFilter(src, W, H, w, isMax) {
    const r = w >> 1, tmp = new Float32Array(src.length), out = new Float32Array(src.length);
    const f = isMax ? Math.max : Math.min;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let v = src[y * W + x];
      for (let j = Math.max(0, x - r); j <= Math.min(W - 1, x + r); j++) v = f(v, src[y * W + j]);
      tmp[y * W + x] = v;
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      let v = tmp[y * W + x];
      for (let j = Math.max(0, y - r); j <= Math.min(H - 1, y + r); j++) v = f(v, tmp[j * W + x]);
      out[y * W + x] = v;
    }
    return out;
  }
  function dilate(mask, W, H, r) {
    if (r < 1) return mask.slice();
    const f = rankFilter(Float32Array.from(mask), W, H, 2 * r + 1, true);
    const o = new Uint8Array(mask.length); for (let i = 0; i < o.length; i++) o[i] = f[i] > 0.5 ? 1 : 0;
    return o;
  }
  function reflect(i, n) {                       // wie OpenCV BORDER_REFLECT
    if (n === 1) return 0;
    while (i < 0 || i >= n) i = i < 0 ? -i - 1 : 2 * n - i - 1;
    return i;
  }
  function sample(img, W, H, fx, fy) {
    const x0 = Math.floor(fx), y0 = Math.floor(fy), ax = fx - x0, ay = fy - y0;
    const xa = reflect(x0, W), xb = reflect(x0 + 1, W), ya = reflect(y0, H), yb = reflect(y0 + 1, H);
    return (img[ya * W + xa] * (1 - ax) + img[ya * W + xb] * ax) * (1 - ay) +
           (img[yb * W + xa] * (1 - ax) + img[yb * W + xb] * ax) * ay;
  }
  function remap(img, W, H, sx, sy) {
    const o = new Float32Array(img.length);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x; o[i] = sample(img, W, H, x + sx[i], y + sy[i]);
    }
    return o;
  }
  function medianOf(arr, mask, step) {
    const v = [];
    for (let i = 0; i < arr.length; i += step) if (mask[i]) v.push(arr[i]);
    if (!v.length) return 0;
    v.sort((a, b) => a - b); return v[v.length >> 1];
  }
  function circleMask(W, H, cx, cy, r) {
    const m = new Uint8Array(W * H), r2 = r * r;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
      m[y * W + x] = ((x - cx) ** 2 + (y - cy) ** 2) < r2 ? 1 : 0;
    return m;
  }

  function percentileOf(arr, mask, q, step) {
    const v = [];
    for (let i = 0; i < arr.length; i += step) if (mask[i]) v.push(arr[i]);
    if (!v.length) return 0;
    v.sort((a, b) => a - b); return v[Math.min(v.length - 1, Math.floor(q * v.length))];
  }
  // Zusammenhaengende Flaechen (4er-Nachbarschaft) groesser maxArea entfernen
  function dropLargeRegions(mask, W, H, maxArea) {
    const lab = new Int32Array(mask.length), out = Uint8Array.from(mask), stack = new Int32Array(mask.length);
    let id = 0;
    for (let s0 = 0; s0 < mask.length; s0++) {
      if (!mask[s0] || lab[s0]) continue;
      id++; let sp = 0, n = 0; stack[sp++] = s0; lab[s0] = id;
      const members = [];
      while (sp) {
        const i = stack[--sp]; members.push(i); n++;
        const x = i % W, y = (i / W) | 0;
        const nb = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1];
        for (const j of nb) if (j >= 0 && mask[j] && !lab[j]) { lab[j] = id; stack[sp++] = j; }
      }
      if (n > maxArea) for (const i of members) out[i] = 0;
    }
    return out;
  }
  // LED-Spiegelungen (z. B. Spiegelbilder der LEDs in Schalenwand/Deckel):
  // kleine, kompakte helle Punkte, die nur in EINER Richtung auftreten.
  // Kriterium je Richtung: Top-Hat T = log I - Oeffnung(log I) mit Fenster
  // reflectSizeMm (Helligkeit relativ zur direkten Umgebung), Kern T > ln(reflectRatio)
  // und T um ln(reflectUnique) groesser als in jeder anderen Richtung; Rand per
  // Hysterese bis ln(reflectLowRatio). Flaechen > reflectMaxAreaMm2 werden
  // verworfen (grossflaechige Helligkeit ist Brechung/Beleuchtung, kein LED-Bild).
  // Echte Lackfleck-Serie (Okt. 2026): weiche LED-Spiegelbilder in der
  // Schalenwand haben nur ~1,6x Kontrast, genauso viel wie Glanzsicheln der
  // Lackflecken -> lokal nicht trennbar. Deshalb konservativ (Kern >= 2x, nur
  // kraeftige kompakte Punkte). Zuverlaessiger: Referenzbilder ohne Probe; dort
  // sind Spiegelungen von Schale/Deckel ebenfalls enthalten und kuerzen sich.
  function reflectionMask(L, W, H, dish, p, mm) {
    const N = W * H, ow = Math.max(3, (Math.round(mm(p.reflectSizeMm)) | 1));
    const T = {};
    for (const a of ANGLES) {
      const op = rankFilter(rankFilter(L[a], W, H, ow, false), W, H, ow, true);
      const t = new Float32Array(N); for (let i = 0; i < N; i++) t[i] = L[a][i] - op[i];
      T[a] = t;
    }
    const hi = Math.log(p.reflectRatio), lo = Math.log(p.reflectLowRatio || p.reflectRatio), un = Math.log(p.reflectUnique);
    const m = new Uint8Array(N), best = new Int8Array(N).fill(-1), tb = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (!dish[i]) continue;
      let k1 = -1, v1 = -Infinity, v2 = -Infinity;
      for (let k = 0; k < 4; k++) { const v = T[ANGLES[k]][i]; if (v > v1) { v2 = v1; v1 = v; k1 = k; } else if (v > v2) v2 = v; }
      best[i] = k1; tb[i] = v1;
      if (v1 > hi && v1 - Math.max(v2, 0) > un) m[i] = 1;
    }
    const stack = [];
    for (let i = 0; i < N; i++) if (m[i]) stack.push(i);
    while (stack.length) {
      const i = stack.pop(), x = i % W, y = (i / W) | 0;
      const nb = [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, y > 0 ? i - W : -1, y < H - 1 ? i + W : -1];
      for (const j of nb) if (j >= 0 && !m[j] && dish[j] && best[j] === best[i] && tb[j] > lo) { m[j] = 1; stack.push(j); }
    }
    const kept = dropLargeRegions(m, W, H, p.reflectMaxAreaMm2 * mm(1) * mm(1));
    return dilate(kept, W, H, Math.max(1, Math.round(mm(p.reflectDilateMm))));
  }
  // ---------------- Bilddrehung aus Helligkeitsverlauf ----------------
  // Richtung zur LED je Bild = mittlerer Gradient von log(Tiefpass); Modell:
  // Bildwinkel = th0 + s * Laborwinkel (Sticks exakt 90 Grad versetzt).
  function fitRotation(I, W, H, mask, pxPerMm) {
    const ang = {};
    for (const a of ANGLES) {
      const L = blur(I[a], W, H, 3.4 * pxPerMm);
      let gx = 0, gy = 0;
      for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
        const i = y * W + x; if (!mask[i]) continue;
        gx += Math.log(L[i + 1] + 1) - Math.log(L[i - 1] + 1);
        gy += Math.log(L[i + W] + 1) - Math.log(L[i - W] + 1);
      }
      ang[a] = Math.atan2(gy, gx) / DEG;
    }
    let best = null;
    for (const s of [1, -1]) {
      let re = 0, im = 0;
      for (const a of ANGLES) { const d = (ang[a] - s * a) * DEG; re += Math.cos(d); im += Math.sin(d); }
      const th = Math.atan2(im, re) / DEG;
      const res = ANGLES.map(a => ((ang[a] - (th + s * a) + 540) % 360) - 180);
      const rms = Math.sqrt(res.reduce((q, v) => q + v * v, 0) / res.length);
      if (!best || rms < best.rms) best = { rotationDeg: th, mirror: s, rms, residuals: res, measured: ang };
    }
    return best;
  }

  // ---------------- Geometrie: Versatz und Lichtrichtung je Pixel ----------------
  function geometry(W, H, cx, cy, pxPerMm, p, rotationDeg, mirror) {
    const out = {};
    const e = p.ledHeightMm, nL = p.ledsPerStick;
    for (const a of ANGLES) {
      const phi = (rotationDeg + mirror * a) * DEG;
      const c0 = p.stickRadiusMm * Math.cos(phi), c1 = p.stickRadiusMm * Math.sin(phi);
      const t0 = -Math.sin(phi), t1 = Math.cos(phi);
      const leds = [];
      for (let k = 0; k < nL; k++) { const o = (k - (nL - 1) / 2) * p.pitchMm; leds.push([c0 + o * t0, c1 + o * t1]); }
      const sx = new Float32Array(W * H), sy = new Float32Array(W * H);
      const ux = new Float32Array(W * H), uy = new Float32Array(W * H);
      let smin = Infinity, smax = 0;
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const X = (x - cx) / pxPerMm, Y = (y - cy) / pxPerMm;
        let nx = 0, ny = 0, dx = 0, dy = 0, den = 0;
        for (const L of leds) {
          const vx = X - L[0], vy = Y - L[1], d = Math.hypot(vx, vy) + 1e-6;
          const hyp = Math.hypot(d, e), sinb = e / hyp, cosb = d / hyp;
          let delta = 0;
          for (const ly of p.layers) { const st = cosb / ly.n; delta += ly.t * st / Math.sqrt(1 - st * st); }
          const w = sinb / (d * d);
          nx += w * delta * vx / d; ny += w * delta * vy / d;
          dx -= w * vx / d; dy -= w * vy / d; den += w;
        }
        const i = y * W + x;
        sx[i] = nx / den * pxPerMm; sy[i] = ny / den * pxPerMm;
        const nn = Math.hypot(dx, dy) + 1e-12; ux[i] = dx / nn; uy[i] = dy / nn;
        const m = Math.hypot(nx, ny) / den; if (m < smin) smin = m; if (m > smax) smax = m;
      }
      out[a] = { sx, sy, ux, uy, shiftMinMm: smin, shiftMaxMm: smax };
    }
    return out;
  }

  // ---------------- Normierung, Fuellen, Glaetten ----------------
  // Gewichteter Tiefpass mit lokaler Ebene (normierte Faltung 1. Ordnung):
  // je Pixel gewichtete Ausgleichsebene I ~ A + B*u + C*v ueber die gueltigen
  // Nachbarn (Gausgewicht). Anders als ein lokaler Mittelwert ist das am Rand
  // der Maske fuer lineare Helligkeitsverlaeufe ohne systematischen Fehler.
  // Wo bei sigma zu wenige gueltige Nachbarn liegen: 3x bzw. 9x groesserer Radius.
  function normConv(im, w, W, H, sigma) {
    const N = im.length, s = 1 / Math.max(W, H);
    const mk = f => { const o = new Float32Array(N); for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; o[i] = f(i, (x - W / 2) * s, (y - H / 2) * s); } return o; };
    const src = {
      S0: mk(i => w[i]), Su: mk((i, u) => w[i] * u), Sv: mk((i, u, v) => w[i] * v),
      Suu: mk((i, u) => w[i] * u * u), Svv: mk((i, u, v) => w[i] * v * v), Suv: mk((i, u, v) => w[i] * u * v),
      T: mk(i => w[i] * im[i]), Tu: mk((i, u) => w[i] * im[i] * u), Tv: mk((i, u, v) => w[i] * im[i] * v),
    };
    const bg = new Float32Array(N), done = new Uint8Array(N);
    const sig = [sigma, 3 * sigma, 9 * sigma];
    for (const sg of sig) {
      const b = {}; for (const k in src) b[k] = blur(src[k], W, H, sg);
      const last = sg === sig[sig.length - 1];
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x; if (done[i]) continue;
        const S0 = b.S0[i]; if (!(S0 > 0.2) && !last) continue;
        const u = (x - W / 2) * s, v = (y - H / 2) * s;
        // zentrierte Momente (numerisch stabiler)
        const mu = b.Su[i] / S0, mv = b.Sv[i] / S0;
        const cuu = b.Suu[i] / S0 - mu * mu, cvv = b.Svv[i] / S0 - mv * mv, cuv = b.Suv[i] / S0 - mu * mv;
        const mt = b.T[i] / S0, ctu = b.Tu[i] / S0 - mt * mu, ctv = b.Tv[i] / S0 - mt * mv;
        const det = cuu * cvv - cuv * cuv, scale = (sg * s) ** 4;
        if (det > 1e-3 * scale) {
          const B = (ctu * cvv - ctv * cuv) / det, C = (ctv * cuu - ctu * cuv) / det;
          bg[i] = mt + B * (u - mu) + C * (v - mv);
        } else {
          bg[i] = mt;                                 // zu einseitig: lokaler Mittelwert
        }
        if (!isFinite(bg[i])) bg[i] = 0;
        done[i] = 1;
      }
    }
    return bg;
  }
  // Ein robuster Durchgang (kein iteratives Ausschliessen: das schaukelt sich
  // am Rand der Maske auf, weil die Schaetzung dort immer einseitiger wird)
  function normRobust(im, W, H, valid, sigma) {
    const w = Float32Array.from(valid);
    const bg0 = normConv(im, w, W, H, sigma);
    const dev = new Float32Array(im.length);
    for (let i = 0; i < im.length; i++) dev[i] = Math.abs(im[i] / (bg0[i] + 1) - 1);
    const thr = Math.max(4 * medianOf(dev, valid, 7), 0.01);
    for (let i = 0; i < im.length; i++) w[i] = (valid[i] && dev[i] < thr) ? 1 : 0;
    const bg = normConv(im, w, W, H, sigma);
    const o = new Float32Array(im.length); for (let i = 0; i < im.length; i++) o[i] = im[i] / (bg[i] + 1);
    return o;
  }
  function fillHoles(d, W, H, holes, sigmasPx) {
    const res = Float32Array.from(d), w = new Float32Array(d.length), dw = new Float32Array(d.length);
    const todo = Uint8Array.from(holes);
    for (let i = 0; i < d.length; i++) { w[i] = holes[i] ? 0 : 1; dw[i] = holes[i] ? 0 : (isFinite(d[i]) ? d[i] : 0); }
    for (const s of sigmasPx) {
      const ws = blur(w, W, H, s), es = blur(dw, W, H, s);
      for (let i = 0; i < d.length; i++) if (todo[i] && ws[i] > 0.05) { res[i] = es[i] / (ws[i] + 1e-6); todo[i] = 0; }
    }
    for (let i = 0; i < d.length; i++) if (todo[i]) res[i] = 0;
    return res;
  }
  function bilateral(src, W, H, sigmaS, sigmaR) {
    const r = Math.max(1, Math.ceil(1.5 * sigmaS)), o = new Float32Array(src.length);
    const ks = 1 / (2 * sigmaS * sigmaS), kr = 1 / (2 * sigmaR * sigmaR);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const c = src[y * W + x]; let sw = 0, sv = 0;
      for (let j = -r; j <= r; j++) {
        const yy = Math.min(H - 1, Math.max(0, y + j));
        for (let k = -r; k <= r; k++) {
          const xx = Math.min(W - 1, Math.max(0, x + k)), v = src[yy * W + xx];
          const wgt = Math.exp(-(j * j + k * k) * ks - (v - c) * (v - c) * kr);
          sw += wgt; sv += wgt * v;
        }
      }
      o[y * W + x] = sv / sw;
    }
    return o;
  }

  // ---------------- FFT und Frankot-Chellappa ----------------
  function fft1d(re, im, inverse) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit;
      if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = 2 * Math.PI / len * (inverse ? 1 : -1), wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const a = i + k, b = a + len / 2;
          const xr = re[b] * cr - im[b] * ci, xi = re[b] * ci + im[b] * cr;
          re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
          const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
  function fft2d(re, im, W, H, inverse) {
    const rr = new Float64Array(W), ri = new Float64Array(W);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) { rr[x] = re[y * W + x]; ri[x] = im[y * W + x]; }
      fft1d(rr, ri, inverse);
      for (let x = 0; x < W; x++) { re[y * W + x] = rr[x]; im[y * W + x] = ri[x]; }
    }
    const cr = new Float64Array(H), ci = new Float64Array(H);
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) { cr[y] = re[y * W + x]; ci[y] = im[y * W + x]; }
      fft1d(cr, ci, inverse);
      for (let y = 0; y < H; y++) { re[y * W + x] = cr[y]; im[y * W + x] = ci[y]; }
    }
  }
  // wie _ps.frankot_chellappa im Python-Paket (gespiegelt gepolstert)
  function frankotChellappa(gc, gr, W, H) {
    const W2 = 2 * W, H2 = 2 * H;
    if ((W2 & (W2 - 1)) || (H2 & (H2 - 1))) throw new Error('working resolution must be a power of two');
    const cRe = new Float64Array(W2 * H2), cIm = new Float64Array(W2 * H2);
    const rRe = new Float64Array(W2 * H2), rIm = new Float64Array(W2 * H2);
    for (let y = 0; y < H2; y++) for (let x = 0; x < W2; x++) {
      const fy = y >= H, fx = x >= W, sy = fy ? H2 - 1 - y : y, sx = fx ? W2 - 1 - x : x;
      const i = sy * W + sx;
      cRe[y * W2 + x] = fx ? -gc[i] : gc[i];
      rRe[y * W2 + x] = fy ? -gr[i] : gr[i];
    }
    fft2d(cRe, cIm, W2, H2, false); fft2d(rRe, rIm, W2, H2, false);
    const zRe = new Float64Array(W2 * H2), zIm = new Float64Array(W2 * H2);
    for (let y = 0; y < H2; y++) {
      const wr = 2 * Math.PI * (y < H2 / 2 ? y : y - H2) / H2;
      for (let x = 0; x < W2; x++) {
        const wc = 2 * Math.PI * (x < W2 / 2 ? x : x - W2) / W2, i = y * W2 + x;
        const den = (x === 0 && y === 0) ? 1 : wc * wc + wr * wr;
        // (-i*wc*C - i*wr*R) / den
        zRe[i] = (wc * cIm[i] + wr * rIm[i]) / den;
        zIm[i] = -(wc * cRe[i] + wr * rRe[i]) / den;
      }
    }
    zRe[0] = 0; zIm[0] = 0;
    fft2d(zRe, zIm, W2, H2, true);
    const z = new Float32Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) z[y * W + x] = zRe[y * W2 + x];
    return z;
  }

  // ---------------- Gesamtablauf ----------------
  // input: { W, H, dark, img:{45,135,225,315}, sat (Uint8Array), cx, cy, rPx,
  //          inImage (Uint8Array, 0 = ausserhalb des Fotos), userMask (optional),
  //          ref:{45,135,225,315} (optional, Referenzbilder ohne Probe, gleiche Aufbereitung),
  //          refDark (optional, sonst dark), refSat (optional, Uint8Array) }
  // progress(text): Rueckmeldung; gibt Promise zurueck (zwischen Stufen kurz an den Browser abgeben)
  async function run(input, params, progress) {
    const p = Object.assign({}, DEFAULTS, params || {});
    const say = async (t) => { if (progress) progress(t); await new Promise(r => setTimeout(r, 0)); };
    const { W, H, cx, cy, rPx } = input, N = W * H;
    const pxPerMm = rPx / (p.dishDiameterMm / 2);
    const mm = v => v * pxPerMm;
    await say('Subtracting dark frame');
    const I = {};
    for (const a of ANGLES) {
      const o = new Float32Array(N), s = input.img[a];
      for (let i = 0; i < N; i++) o[i] = Math.max(0, s[i] - input.dark[i]);
      I[a] = o;
    }
    // Referenzbilder ohne Probe (gleiche Beleuchtung, gleiche Kameraposition)
    const useRef = p.useReference !== false && input.ref && ANGLES.every(a => input.ref[a]);
    const R = {};
    if (useRef) {
      const rd = input.refDark || input.dark;
      for (const a of ANGLES) {
        const o = new Float32Array(N), s = input.ref[a];
        for (let i = 0; i < N; i++) o[i] = Math.max(0, s[i] - rd[i]);
        R[a] = o;
      }
    }
    // Fotorand: 1,5 mm Abstand halten (an der Kante liefert die Normierung Ausreisser)
    let inImg = null;
    if (input.inImage) {
      const out = new Uint8Array(N); for (let i = 0; i < N; i++) out[i] = input.inImage[i] ? 0 : 1;
      const grown = dilate(out, W, H, Math.max(1, Math.round(1.5 * pxPerMm)));
      inImg = new Uint8Array(N); for (let i = 0; i < N; i++) inImg[i] = grown[i] ? 0 : 1;
    }
    const dish = circleMask(W, H, cx, cy, p.dishInner * rPx);
    if (inImg) for (let i = 0; i < N; i++) if (!inImg[i]) dish[i] = 0;
    let rot = { rotationDeg: p.rotationDeg, mirror: p.mirror, rms: null, residuals: null };
    if (p.autoRotation) { await say('Estimating image rotation'); rot = fitRotation(I, W, H, dish, pxPerMm); }
    await say('Geometry (shift, light direction)');
    const G = geometry(W, H, cx, cy, pxPerMm, p, rot.rotationDeg, rot.mirror);

    await say('Masks');
    const sum = new Float32Array(N); for (const a of ANGLES) for (let i = 0; i < N; i++) sum[i] += I[a][i];
    const lB = new Float32Array(N); for (let i = 0; i < N; i++) lB[i] = Math.log1p(sum[i]);
    const ow = Math.max(3, (Math.round(mm(0.51)) | 1));
    const opened = rankFilter(rankFilter(lB, W, H, ow, false), W, H, ow, true);
    let glint = new Uint8Array(N); for (let i = 0; i < N; i++) glint[i] = (lB[i] - opened[i]) > Math.log(p.glintRatio) ? 1 : 0;
    const dr = Math.max(1, Math.round(mm(0.14)));
    glint = dilate(glint, W, H, dr);
    const sat = dilate(input.sat || new Uint8Array(N), W, H, dr);
    // Referenz: zu dunkle oder gesaettigte Stellen unbrauchbar
    const refBad = new Uint8Array(N);
    if (useRef) {
      if (input.refSat) { const rs = dilate(input.refSat, W, H, dr); for (let i = 0; i < N; i++) if (rs[i]) refBad[i] = 1; }
      for (const a of ANGLES) {
        const thr = p.refMinFrac * percentileOf(R[a], dish, 0.99, 7);
        for (let i = 0; i < N; i++) if (R[a][i] <= thr) refBad[i] = 1;
      }
    }
    // LED-Spiegelungen: lokale Suche je Richtung auf log-Helligkeit (mit Referenz: log Bild/Referenz)
    let reflect = new Uint8Array(N);
    if (p.autoReflect) {
      const base = new Uint8Array(N); for (let i = 0; i < N; i++) base[i] = dish[i] && !refBad[i] ? 1 : 0;
      const Lg = {};
      for (const a of ANGLES) {
        const q = new Float32Array(N);
        if (useRef) for (let i = 0; i < N; i++) q[i] = Math.log((I[a][i] + 1) / (R[a][i] + 1));
        else for (let i = 0; i < N; i++) q[i] = Math.log1p(I[a][i]);
        Lg[a] = q;
      }
      reflect = reflectionMask(Lg, W, H, base, p, mm);
    }
    const valid = new Uint8Array(N);
    let nSat = 0, nGl = 0, nD = 0, nRf = 0, nRb = 0;
    for (let i = 0; i < N; i++) {
      valid[i] = dish[i] && !sat[i] && !glint[i] && !reflect[i] && !refBad[i] ? 1 : 0;
      if (dish[i]) { nD++; if (sat[i]) nSat++; if (glint[i]) nGl++; if (reflect[i]) nRf++; if (refBad[i]) nRb++; }
    }

    await say('Correcting shift and normalising');
    const Nm = {}, vmask = Uint8Array.from(valid), vf = Float32Array.from(valid);
    for (const a of ANGLES) {
      if (useRef) {
        // Quotient Bild/Referenz enthaelt Hintergrund und LED-Helligkeit bereits.
        // Nur ein globaler Faktor je Richtung (Belichtung/LED-Drift zwischen den
        // Aufnahmen); keine lokale Normierung, die wuerde grossflaechige
        // Steigungen (Linsen, Kuppen > normSigmaMm) mit entfernen.
        const q = new Float32Array(N);
        for (let i = 0; i < N; i++) q[i] = refBad[i] ? 0 : I[a][i] / (R[a][i] + 1e-3);
        const P = remap(q, W, H, G[a].sx, G[a].sy);
        const med = medianOf(P, valid, 7) || 1;
        for (let i = 0; i < N; i++) P[i] /= med;
        Nm[a] = P;
      } else {
        const P = remap(I[a], W, H, G[a].sx, G[a].sy);
        Nm[a] = normRobust(P, W, H, valid, mm(p.normSigmaMm));
      }
      const vm = remap(vf, W, H, G[a].sx, G[a].sy);
      for (let i = 0; i < N; i++) if (vm[i] <= 0.5) vmask[i] = 0;
      await say('Correcting shift and normalising (' + a + '°)');
    }
    const nd = (A, B) => { const o = new Float32Array(N); for (let i = 0; i < N; i++) o[i] = (A[i] - B[i]) / (A[i] + B[i] + 1e-3); return o; };
    let d1 = nd(Nm[45], Nm[225]), d2 = nd(Nm[135], Nm[315]);

    await say('Filling gaps');
    const crop = circleMask(W, H, cx, cy, p.dishCrop * rPx);
    if (inImg) for (let i = 0; i < N; i++) if (!inImg[i]) crop[i] = 0;
    const holes = new Uint8Array(N); let nH = 0, nC = 0;
    for (let i = 0; i < N; i++) {
      holes[i] = crop[i] && (!vmask[i] || (input.userMask && input.userMask[i])) ? 1 : 0;
      if (crop[i]) { nC++; if (holes[i]) nH++; }
    }
    const sig = [0.34, 1.14, 2.84].map(mm);
    d1 = fillHoles(d1, W, H, holes, sig); d2 = fillHoles(d2, W, H, holes, sig);
    for (let i = 0; i < N; i++) if (!crop[i]) { d1[i] = 0; d2[i] = 0; }
    if (p.smooth) {
      await say('Smoothing');
      const ss = Math.max(0.8, mm(0.17));
      d1 = bilateral(d1, W, H, ss, 0.15); d2 = bilateral(d2, W, H, ss, 0.15);
      for (let i = 0; i < N; i++) if (!crop[i]) { d1[i] = 0; d2[i] = 0; }
    }

    await say('Gradient');
    const gx = new Float32Array(N), gy = new Float32Array(N), mag = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      if (!crop[i]) continue;
      const e1x = (G[45].ux[i] - G[225].ux[i]) / 2, e1y = (G[45].uy[i] - G[225].uy[i]) / 2;
      const e2x = (G[135].ux[i] - G[315].ux[i]) / 2, e2y = (G[135].uy[i] - G[315].uy[i]) / 2;
      const det = e1x * e2y - e1y * e2x + 1e-6;
      gx[i] = p.sign * (d1[i] * e2y - d2[i] * e1y) / det;
      gy[i] = p.sign * (e1x * d2[i] - e2x * d1[i]) / det;
      mag[i] = Math.hypot(d1[i], d2[i]);
    }
    // Kalibrierung: Signal -> echte Steigung (dz/dx, einheitenlos).
    // NAEHERUNG duennes Prisma: Ablenkung ~ (n-1) * Steigung, daher fuer eine
    // Probe mit anderem Brechungsindex Faktor (nRef-1)/(nSample-1). Gilt nur fuer
    // brechende (transparente) Proben im selben Aufbau und kleine Steigungen.
    let calibFactor = 1, zUnit = null;
    if (p.calib && isFinite(p.calib.k) && p.calib.k !== 0) {
      calibFactor = p.calib.k;
      if (p.calib.nRef > 1 && p.calib.nSample > 1) calibFactor *= (p.calib.nRef - 1) / (p.calib.nSample - 1);
      for (let i = 0; i < N; i++) { gx[i] *= calibFactor; gy[i] *= calibFactor; }
      zUnit = 'µm';
    }
    await say('Integrating (Frankot-Chellappa)');
    let z = frankotChellappa(gx, gy, W, H);
    if (zUnit) { const f = 1000 / pxPerMm; for (let i = 0; i < N; i++) z[i] *= f; }   // Pixel -> um
    if (p.highpassMm > 0) {
      const zl = blur(z, W, H, mm(p.highpassMm));
      for (let i = 0; i < N; i++) z[i] = crop[i] ? z[i] - zl[i] : NaN;
    } else {
      // ohne Hochpass: Mittelwert im Auswertebereich abziehen (Offset ist ohnehin unbestimmt)
      let sm = 0, n = 0; for (let i = 0; i < N; i++) if (crop[i]) { sm += z[i]; n++; }
      const mz = n ? sm / n : 0;
      for (let i = 0; i < N; i++) z[i] = crop[i] ? z[i] - mz : NaN;
    }
    await say('Showing result');
    return {
      W, H, pxPerMm, d1, d2, gx, gy, mag, z, crop, holes, I, reflect,
      rotation: rot,
      shiftMm: ANGLES.map(a => [G[a].shiftMinMm, G[a].shiftMaxMm]),
      usedReference: !!useRef, calibFactor, zUnit,
      stats: { satPct: 100 * nSat / nD, glintPct: 100 * nGl / nD, filledPct: 100 * nH / nC,
               reflectPct: 100 * nRf / nD, refBadPct: 100 * nRb / nD },
      params: p,
    };
  }

  // ---------------- Kalibrierung an einer Kugelkappe (Linse) ----------------
  // opts: { cx, cy, rPx (Ergebnis-Pixel, Rand der Kappe), radiusMm (Kruemmungsradius R),
  //         convex (true = gewoelbt nach oben), nRef (Brechungsindex des Objekts, optional) }
  // Wahre Steigung: dz/dx = -/+ x / sqrt(R^2 - r^2) (konvex: Hoehe faellt nach aussen).
  // Fit g_true = k * g_meas + c (c je Achse: globale Schraeglage), innere 90 % des Radius.
  // Verwendet die Gradienten vor dem Hochpass; ein bereits kalibriertes Ergebnis
  // wird ueber result.calibFactor zurueckgerechnet.
  function calibrateSphere(result, opts) {
    const { W, H, pxPerMm } = result;
    const R = opts.radiusMm, sg = opts.convex === false ? 1 : -1;
    const rin = 0.9 * opts.rPx, f = result.calibFactor || 1;
    if (!(R > 0) || !(opts.rPx > 0)) throw new Error('radius missing');
    if (opts.rPx / pxPerMm >= R) throw new Error('cap radius must be smaller than the radius of curvature');
    const T = [], M = [], AX = [], RAD = [];
    for (let y = Math.max(0, Math.floor(opts.cy - rin)); y <= Math.min(H - 1, Math.ceil(opts.cy + rin)); y++) {
      for (let x = Math.max(0, Math.floor(opts.cx - rin)); x <= Math.min(W - 1, Math.ceil(opts.cx + rin)); x++) {
        const dx = x - opts.cx, dy = y - opts.cy, rp = Math.hypot(dx, dy);
        if (rp > rin) continue;
        const i = y * W + x;
        if (!result.crop[i] || (result.holes && result.holes[i])) continue;
        const gx = result.gx[i] / f, gy = result.gy[i] / f;
        if (!isFinite(gx) || !isFinite(gy)) continue;
        const X = dx / pxPerMm, Y = dy / pxPerMm, den = Math.sqrt(R * R - X * X - Y * Y);
        const tx = sg * X / den, ty = sg * Y / den;
        T.push(tx, ty); M.push(gx, gy); AX.push(0, 1);
        RAD.push(rp > 0 ? (sg * (X * X + Y * Y) / (rp / pxPerMm) / den) : 0, rp > 0 ? (gx * dx + gy * dy) / rp : 0);
      }
    }
    const n = T.length / 2;
    if (n < 20) throw new Error('too few valid pixels inside the cap');
    // Normalgleichungen fuer [k, cx, cy]
    const fitK = (sel) => {
      let Smm = 0, Sm0 = 0, Sm1 = 0, St0 = 0, St1 = 0, Smt = 0, n0 = 0, n1 = 0;
      for (let j = 0; j < T.length; j++) {
        if (!sel(j)) continue;
        const m = M[j], t = T[j];
        Smm += m * m; Smt += m * t;
        if (AX[j] === 0) { Sm0 += m; St0 += t; n0++; } else { Sm1 += m; St1 += t; n1++; }
      }
      // k = Cov(m,t)/Var(m) mit getrennten Mittelwerten je Achse
      const num = Smt - (n0 ? Sm0 * St0 / n0 : 0) - (n1 ? Sm1 * St1 / n1 : 0);
      const den = Smm - (n0 ? Sm0 * Sm0 / n0 : 0) - (n1 ? Sm1 * Sm1 / n1 : 0);
      const k = num / den;
      return { k, c0: n0 ? (St0 - k * Sm0) / n0 : 0, c1: n1 ? (St1 - k * Sm1) / n1 : 0 };
    };
    const all = fitK(() => true), fx = fitK(j => AX[j] === 0), fy = fitK(j => AX[j] === 1);
    let ssr = 0, sst = 0, tm = 0, tmax = 0;
    for (let j = 0; j < T.length; j++) tm += T[j]; tm /= T.length;
    for (let j = 0; j < T.length; j++) {
      const pr = all.k * M[j] + (AX[j] === 0 ? all.c0 : all.c1);
      ssr += (T[j] - pr) ** 2; sst += (T[j] - tm) ** 2; tmax = Math.max(tmax, Math.abs(T[j]));
    }
    // Linearitaet: radiale Komponente, 8 Klassen der wahren Steigung
    const nb = 8, bins = [];
    for (let b = 0; b < nb; b++) bins.push({ tSum: 0, mSum: 0, n: 0 });
    for (let j = 0; j < RAD.length; j += 2) {
      const t = RAD[j], m = RAD[j + 1], b = Math.min(nb - 1, Math.floor(Math.abs(t) / (tmax + 1e-12) * nb));
      bins[b].tSum += t; bins[b].mSum += m; bins[b].n++;
    }
    return {
      k: all.k, kx: fx.k, ky: fy.k, offset: [all.c0, all.c1],
      r2: 1 - ssr / (sst + 1e-30), rms: Math.sqrt(ssr / T.length), slopeMax: tmax, n,
      linearity: bins.filter(b => b.n).map(b => ({ trueSlope: b.tSum / b.n, measured: b.mSum / b.n, n: b.n })),
      nRef: opts.nRef || null, radiusMm: R, capRadiusMm: opts.rPx / pxPerMm,
    };
  }

  // Kreis durch drei Punkte
  function circleFrom3(p1, p2, p3) {
    const ax = p1[0], ay = p1[1], bx = p2[0], by = p2[1], cx = p3[0], cy = p3[1];
    const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
    if (Math.abs(d) < 1e-9) return null;
    const ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / d;
    const uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / d;
    return { cx: ux, cy: uy, r: Math.hypot(ax - ux, ay - uy) };
  }
  // sRGB -> linear, Ergebnis 0..4095
  function srgbToLinear4095(v8) {
    const c = v8 / 255;
    return 4095 * (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
  }

  const api = {
    ANGLES, DEFAULTS, run, blur, fitRotation, geometry, frankotChellappa, circleFrom3, srgbToLinear4095,
    calibrateSphere,
    _internal: { remap, normRobust, normConv, fillHoles, bilateral, rankFilter, circleMask, reflectionMask, dropLargeRegions },
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.OLT = api;
})(typeof self !== 'undefined' ? self : this);
