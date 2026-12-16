/* DNG-Decoder fuer die Web-App (Oblique-Light Topography), ohne Bibliotheken.
 *
 * Liefert ein lineares Intensitaetsbild des GRUENEN Kanals (die LEDs sind
 * gruen), skaliert auf 0..4095 wie srgbToLinear4095 fuer JPGs.
 *
 * Unterstuetzt:
 *   - PhotometricInterpretation 32803 (CFA, 2x2-Muster, z. B. RGGB): 2x2-
 *     Superpixel = Mittel der beiden gruenen Pixel -> halbe Aufloesung.
 *   - PhotometricInterpretation 34892 (LinearRaw, bereits demosaikiert, z. B.
 *     Samsung Galaxy): Kanal 1 (gruen), volle Aufloesung (opts.bin = 2 moeglich).
 *   - Compression 1 (unkomprimiert, 8..16 Bit, MSB zuerst gepackt) und 7
 *     (Lossless JPEG, ITU T.81 Prozess 14), Strips und Tiles.
 *   - LinearizationTable, BlackLevel (+RepeatDim, DeltaH/V), WhiteLevel,
 *     ActiveArea, Orientation 1..8.
 * Nicht angewendet: OpcodeList1/2/3 (z. B. GainMap = Vignettierungskorrektur
 *   des Herstellers), DefaultCrop, Farbmatrizen. meta.opcodes meldet, ob
 *   Opcode-Listen vorhanden waren.
 * Annahme: CFAPattern bezieht sich auf das gespeicherte Bild (vor ActiveArea).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OLTDNG = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ------------------------------------------------------------ TIFF
  const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4, 16: 8 };

  function readHeader(buf) {
    const dv = new DataView(buf);
    if (dv.byteLength < 8) return null;
    const bo = dv.getUint16(0);
    let le;
    if (bo === 0x4949) le = true; else if (bo === 0x4D4D) le = false; else return null;
    if (dv.getUint16(2, le) !== 42) return null;
    return { dv, le, first: dv.getUint32(4, le) };
  }

  function readValues(dv, le, type, count, off) {
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
      switch (type) {
        case 1: case 7: case 2: out[i] = dv.getUint8(off + i); break;
        case 6: out[i] = dv.getInt8(off + i); break;
        case 3: out[i] = dv.getUint16(off + 2 * i, le); break;
        case 8: out[i] = dv.getInt16(off + 2 * i, le); break;
        case 4: case 13: out[i] = dv.getUint32(off + 4 * i, le); break;
        case 9: out[i] = dv.getInt32(off + 4 * i, le); break;
        case 5: { const d = dv.getUint32(off + 8 * i + 4, le); out[i] = d ? dv.getUint32(off + 8 * i, le) / d : 0; break; }
        case 10: { const d = dv.getInt32(off + 8 * i + 4, le); out[i] = d ? dv.getInt32(off + 8 * i, le) / d : 0; break; }
        case 11: out[i] = dv.getFloat32(off + 4 * i, le); break;
        case 12: out[i] = dv.getFloat64(off + 8 * i, le); break;
        default: out[i] = 0;
      }
    }
    return out;
  }

  // Ein IFD lesen: Map tag -> {type, count, off, v()}; next = Offset des naechsten IFD
  function readIFD(dv, le, off) {
    if (off <= 0 || off + 2 > dv.byteLength) return null;
    const n = dv.getUint16(off, le);
    const tags = new Map();
    for (let i = 0; i < n; i++) {
      const e = off + 2 + 12 * i;
      if (e + 12 > dv.byteLength) break;
      const tag = dv.getUint16(e, le), type = dv.getUint16(e + 2, le), count = dv.getUint32(e + 4, le);
      const size = (TYPE_SIZE[type] || 1) * count;
      const voff = size <= 4 ? e + 8 : dv.getUint32(e + 8, le);
      let cache = null;
      tags.set(tag, {
        type, count, off: voff,
        v() {
          if (!cache) cache = (voff + size <= dv.byteLength) ? readValues(dv, le, type, count, voff) : [];
          return cache;
        },
      });
    }
    const nx = off + 2 + 12 * n;
    const next = nx + 4 <= dv.byteLength ? dv.getUint32(nx, le) : 0;
    return { tags, next };
  }

  function str(t) {
    if (!t) return '';
    return String.fromCharCode.apply(null, t.v().filter(c => c !== 0)).trim();
  }
  function num(t, def) { return t ? t.v()[0] : def; }

  // Alle IFDs sammeln (Kette + SubIFDs rekursiv); Exif-IFD separat
  function collectIFDs(h) {
    const list = [], seen = new Set();
    let exif = null;
    function walk(off, depth) {
      while (off && !seen.has(off) && depth < 8) {
        seen.add(off);
        const ifd = readIFD(h.dv, h.le, off);
        if (!ifd) break;
        list.push(ifd);
        if (!exif && ifd.tags.has(34665)) exif = readIFD(h.dv, h.le, ifd.tags.get(34665).v()[0]);
        if (ifd.tags.has(330)) for (const so of ifd.tags.get(330).v()) walk(so, depth + 1);
        off = ifd.next;
      }
    }
    walk(h.first, 0);
    return { list, exif };
  }

  function isDng(buf) {
    try {
      const h = readHeader(buf);
      if (!h) return false;
      const ifd0 = readIFD(h.dv, h.le, h.first);
      return !!(ifd0 && ifd0.tags.has(50706));
    } catch (e) { return false; }
  }

  // ------------------------------------------------------------ Lossless JPEG
  function buildHuff(bits, vals) {
    // Kanonische Codes; LUT fuer Codes bis LUTB Bit, sonst langsamer Pfad
    const LUTB = 10;
    const lut = new Int32Array(1 << LUTB).fill(-1);
    const maxcode = new Int32Array(18).fill(-1), valptr = new Int32Array(17), mincode = new Int32Array(17);
    let code = 0, k = 0;
    for (let len = 1; len <= 16; len++) {
      valptr[len] = k; mincode[len] = code;
      for (let i = 0; i < bits[len]; i++) {
        if (len <= LUTB) {
          const shift = LUTB - len, base = code << shift;
          for (let j = 0; j < (1 << shift); j++) lut[base + j] = (len << 8) | vals[k];
        }
        code++; k++;
      }
      maxcode[len] = bits[len] ? code - 1 : -1;
      code <<= 1;
    }
    maxcode[17] = 0x7fffffff;
    return { lut, LUTB, maxcode, valptr, mincode, vals };
  }

  function ljpegDecode(u8, start, end) {
    let p = start;
    const huff = [];
    let P = 0, Y = 0, X = 0, Nf = 0, comps = [], restart = 0;
    let psv = 1, Pt = 0, scanTabs = null;
    if (u8[p] !== 0xFF || u8[p + 1] !== 0xD8) throw new Error('LJPEG: kein SOI');
    p += 2;
    for (;;) {
      if (p + 4 > end) throw new Error('LJPEG: Ende ohne SOS');
      if (u8[p] !== 0xFF) { p++; continue; }
      const m = u8[p + 1];
      if (m === 0xFF) { p++; continue; }
      const len = (u8[p + 2] << 8) | u8[p + 3];
      const seg = p + 4;
      if (m === 0xC4) {
        let q = seg;
        while (q < p + 2 + len) {
          const tc = u8[q] >> 4, th = u8[q] & 15;
          const bits = new Int32Array(17); let tot = 0;
          for (let i = 1; i <= 16; i++) { bits[i] = u8[q + i]; tot += bits[i]; }
          const vals = new Uint8Array(tot);
          for (let i = 0; i < tot; i++) vals[i] = u8[q + 17 + i];
          if (tc === 0) huff[th] = buildHuff(bits, vals);
          q += 17 + tot;
        }
      } else if (m === 0xC3) {
        P = u8[seg]; Y = (u8[seg + 1] << 8) | u8[seg + 2]; X = (u8[seg + 3] << 8) | u8[seg + 4]; Nf = u8[seg + 5];
        comps = [];
        for (let i = 0; i < Nf; i++) {
          const hv = u8[seg + 7 + 3 * i];
          if (hv !== 0x11) throw new Error('LJPEG: Subsampling nicht unterstuetzt');
          comps.push(u8[seg + 6 + 3 * i]);
        }
      } else if ((m >= 0xC0 && m <= 0xCF) && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
        throw new Error('LJPEG: nur verlustfreies JPEG (SOF3) unterstuetzt');
      } else if (m === 0xDD) {
        restart = (u8[seg] << 8) | u8[seg + 1];
      } else if (m === 0xDA) {
        const Ns = u8[seg];
        if (Ns !== Nf) throw new Error('LJPEG: Scan-Komponenten != Frame-Komponenten');
        scanTabs = [];
        for (let i = 0; i < Ns; i++) {
          const cid = u8[seg + 1 + 2 * i];
          const idx = comps.indexOf(cid);
          scanTabs[idx < 0 ? i : idx] = u8[seg + 2 + 2 * i] >> 4;
        }
        psv = u8[seg + 1 + 2 * Ns];
        Pt = u8[seg + 3 + 2 * Ns] & 15;
        p = p + 2 + len;
        break;
      }
      p += 2 + len;
    }
    if (!X || !Y || !Nf) throw new Error('LJPEG: SOF3 fehlt');
    const tabs = scanTabs.map(t => huff[t]);
    if (tabs.some(t => !t)) throw new Error('LJPEG: Huffman-Tabelle fehlt');

    const out = new Uint16Array(X * Y * Nf);
    const rowLen = X * Nf;
    // Bitleser (lokal fuer Geschwindigkeit)
    let bitbuf = 0, bitcnt = 0, pos = p, hitMarker = false;
    function fill() {
      while (bitcnt <= 24) {
        let b = 0;
        if (!hitMarker && pos < end) {
          b = u8[pos];
          if (b === 0xFF) {
            const nb = u8[pos + 1];
            if (nb === 0x00) { pos += 2; }
            else { hitMarker = true; b = 0; }
          } else pos++;
        }
        bitbuf = ((bitbuf << 8) | b) >>> 0;
        bitcnt += 8;
      }
    }
    function decodeHuff(t) {
      if (bitcnt < 16) fill();
      const look = (bitbuf >>> (bitcnt - t.LUTB)) & ((1 << t.LUTB) - 1);
      const e = t.lut[look];
      if (e >= 0) { bitcnt -= e >> 8; return e & 255; }
      // langsamer Pfad fuer lange Codes
      let code = (bitbuf >>> (bitcnt - t.LUTB)) & ((1 << t.LUTB) - 1);
      let len = t.LUTB;
      while (len < 16) {
        len++;
        code = (bitbuf >>> (bitcnt - len)) & ((1 << len) - 1);
        if (t.maxcode[len] >= 0 && code <= t.maxcode[len]) break;
      }
      if (t.maxcode[len] < 0 || code > t.maxcode[len]) throw new Error('LJPEG: ungueltiger Huffman-Code');
      bitcnt -= len;
      return t.vals[t.valptr[len] + code - t.mincode[len]];
    }
    function getBits(n) {
      if (n === 0) return 0;
      if (bitcnt < n) fill();
      const v = (bitbuf >>> (bitcnt - n)) & ((1 << n) - 1);
      bitcnt -= n;
      return v;
    }
    function doRestart() {
      // Bitpuffer verwerfen, bis hinter den RSTn-Marker springen
      bitbuf = 0; bitcnt = 0; hitMarker = false;
      while (pos + 1 < end && !(u8[pos] === 0xFF && u8[pos + 1] >= 0xD0 && u8[pos + 1] <= 0xD7)) pos++;
      pos += 2;
    }

    const def = 1 << (P - Pt - 1);
    let mcuCount = 0;
    let firstRow = true;
    for (let r = 0; r < Y; r++) {
      const ro = r * rowLen, pr = ro - rowLen;
      for (let c = 0; c < X; c++) {
        if (restart && mcuCount && mcuCount % restart === 0) {
          doRestart();
          firstRow = true;     // Annahme: Restart-Intervalle beginnen am Zeilenanfang
        }
        mcuCount++;
        for (let k = 0; k < Nf; k++) {
          const t = tabs[k];
          const s = decodeHuff(t);
          let diff;
          if (s === 0) diff = 0;
          else if (s === 16) diff = 32768;
          else {
            diff = getBits(s);
            if (diff < (1 << (s - 1))) diff -= (1 << s) - 1;
          }
          const i = ro + c * Nf + k;
          let pred;
          if (firstRow) pred = c === 0 ? def : out[i - Nf];
          else if (c === 0) pred = out[pr + k];
          else {
            const Ra = out[i - Nf], Rb = out[i - rowLen], Rc = out[i - rowLen - Nf];
            switch (psv) {
              case 1: pred = Ra; break;
              case 2: pred = Rb; break;
              case 3: pred = Rc; break;
              case 4: pred = Ra + Rb - Rc; break;
              case 5: pred = Ra + ((Rb - Rc) >> 1); break;
              case 6: pred = Rb + ((Ra - Rc) >> 1); break;
              case 7: pred = (Ra + Rb) >> 1; break;
              default: pred = Ra;
            }
          }
          out[i] = (pred + diff) & 0xFFFF;
        }
      }
      firstRow = false;
    }
    if (Pt) for (let i = 0; i < out.length; i++) out[i] <<= Pt;
    return { width: X, height: Y, ncomp: Nf, precision: P, data: out };
  }

  // ------------------------------------------------------------ Unkomprimiert
  function unpack(u8, off, len, le, bps, nSamples, rowSamples, dst, dstOff) {
    if (bps === 16) {
      const dv = new DataView(u8.buffer, u8.byteOffset + off, Math.min(len, nSamples * 2));
      const n = Math.min(nSamples, dv.byteLength >> 1);
      for (let i = 0; i < n; i++) dst[dstOff + i] = dv.getUint16(2 * i, le);
      return;
    }
    if (bps === 8) {
      for (let i = 0; i < nSamples && i < len; i++) dst[dstOff + i] = u8[off + i];
      return;
    }
    // MSB zuerst, Zeilen auf Byte-Grenze aufgefuellt (TIFF)
    const rowBytes = Math.ceil(rowSamples * bps / 8);
    const rows = Math.floor(nSamples / rowSamples);
    const mask = (1 << bps) - 1;
    for (let r = 0; r < rows; r++) {
      let bp = off + r * rowBytes, acc = 0, nb = 0;
      const d = dstOff + r * rowSamples;
      for (let i = 0; i < rowSamples; i++) {
        while (nb < bps) { acc = ((acc << 8) | (u8[bp++] || 0)) >>> 0; nb += 8; }
        dst[d + i] = (acc >>> (nb - bps)) & mask;
        nb -= bps;
        acc &= (1 << nb) - 1;
      }
    }
  }

  // ------------------------------------------------------------ Orientierung
  function orient(arr, W, H, o, Ctor) {
    if (!o || o === 1) return { a: arr, W, H };
    const swap = o >= 5;
    const W2 = swap ? H : W, H2 = swap ? W : H;
    const out = new Ctor(W2 * H2);
    for (let y = 0; y < H2; y++) {
      for (let x = 0; x < W2; x++) {
        let sx, sy;
        switch (o) {
          case 2: sx = W - 1 - x; sy = y; break;
          case 3: sx = W - 1 - x; sy = H - 1 - y; break;
          case 4: sx = x; sy = H - 1 - y; break;
          case 5: sx = y; sy = x; break;
          case 6: sx = y; sy = H - 1 - x; break;          // 90 Grad im Uhrzeigersinn
          case 7: sx = W - 1 - y; sy = H - 1 - x; break;
          case 8: sx = W - 1 - y; sy = x; break;          // 90 Grad gegen den Uhrzeigersinn
          default: sx = x; sy = y;
        }
        out[y * W2 + x] = arr[sy * W + sx];
      }
    }
    return { a: out, W: W2, H: H2 };
  }

  // ------------------------------------------------------------ Dekodieren
  function decode(buf, opts) {
    opts = opts || {};
    const h = readHeader(buf);
    if (!h) throw new Error('Keine TIFF/DNG-Datei');
    const { list, exif } = collectIFDs(h);
    const ifd0 = list[0];
    if (!ifd0 || !ifd0.tags.has(50706)) throw new Error('Kein DNG (DNGVersion fehlt)');

    // Roh-IFD: NewSubfileType 0, CFA oder LinearRaw, groesstes Bild
    let raw = null, best = 0;
    for (const ifd of list) {
      const t = ifd.tags;
      const nst = num(t.get(254), 0);
      const ph = num(t.get(262), 0);
      if (nst !== 0 || (ph !== 32803 && ph !== 34892)) continue;
      const a = num(t.get(256), 0) * num(t.get(257), 0);
      if (a > best) { best = a; raw = ifd; }
    }
    if (!raw) throw new Error('DNG: kein Rohbild (CFA/LinearRaw) gefunden');
    const t = raw.tags;
    const W = num(t.get(256)), H = num(t.get(257));
    const bpsArr = t.get(258) ? t.get(258).v() : [8];
    const bps = bpsArr[0];
    const comp = num(t.get(259), 1);
    const photo = num(t.get(262));
    const spp = num(t.get(277), 1);
    if (comp !== 1 && comp !== 7) throw new Error('DNG: Kompression ' + comp + ' nicht unterstuetzt');
    if (num(t.get(284), 1) !== 1) throw new Error('DNG: PlanarConfiguration 2 nicht unterstuetzt');

    const u8 = new Uint8Array(buf);
    const rawData = new Uint16Array(W * H * spp);
    const tiled = t.has(322);
    let blocks;
    if (tiled) {
      const tw = num(t.get(322)), tl = num(t.get(323));
      const offs = t.get(324).v(), cnts = t.get(325).v();
      const across = Math.ceil(W / tw);
      blocks = offs.map((o, i) => ({ o, n: cnts[i], x: (i % across) * tw, y: Math.floor(i / across) * tl, w: tw, h: tl }));
    } else {
      const rps = num(t.get(278), H);
      const offs = t.get(273).v(), cnts = t.get(279).v();
      blocks = offs.map((o, i) => ({ o, n: cnts[i], x: 0, y: i * rps, w: W, h: Math.min(rps, H - i * rps) }));
    }
    for (const b of blocks) {
      const ns = b.w * b.h * spp;
      let tile;
      if (comp === 7) {
        const j = ljpegDecode(u8, b.o, b.o + b.n);
        tile = j.data.length === ns ? j.data : (() => {
          const tt = new Uint16Array(ns); tt.set(j.data.subarray(0, Math.min(ns, j.data.length))); return tt;
        })();
      } else {
        tile = new Uint16Array(ns);
        unpack(u8, b.o, b.n, h.le, bps, ns, b.w * spp, tile, 0);
      }
      // in das Gesamtbild kopieren (Raender abschneiden)
      const cw = Math.min(b.w, W - b.x), ch = Math.min(b.h, H - b.y);
      for (let y = 0; y < ch; y++) {
        const src = y * b.w * spp, dst = ((b.y + y) * W + b.x) * spp;
        rawData.set(tile.subarray(src, src + cw * spp), dst);
      }
    }

    // Aktiver Bereich
    const aa = t.get(50829) ? t.get(50829).v() : [0, 0, H, W];
    const top = aa[0], left = aa[1], AH = aa[2] - aa[0], AW = aa[3] - aa[1];

    // Linearisierung, Schwarz- und Weisswert
    const lin = t.get(50712) ? t.get(50712).v() : null;
    const rd = t.get(50713) ? t.get(50713).v() : [1, 1];
    const blArr = t.get(50714) ? t.get(50714).v() : [0];
    const dH = t.get(50715) ? t.get(50715).v() : null;
    const dV = t.get(50716) ? t.get(50716).v() : null;
    const wlArr = t.get(50717) ? t.get(50717).v() : [(1 << bps) - 1];
    const blAt = (r, c, s) => {
      const nbl = rd[0] * rd[1] * spp;
      let b = blArr.length >= nbl ? blArr[((r % rd[0]) * rd[1] + (c % rd[1])) * spp + s] : blArr[0];
      if (dH) b += dH[c] || 0;
      if (dV) b += dV[r] || 0;
      return b;
    };
    const wl = s => wlArr[Math.min(s, wlArr.length - 1)];
    const L = v => lin ? lin[Math.min(v, lin.length - 1)] : v;

    let outW, outH, data, sat, cfaStr = '', bin;
    if (photo === 34892) {
      // LinearRaw: Kanal 1 = gruen (bei 3 Kanaelen)
      const g = spp >= 3 ? 1 : 0;
      bin = opts.bin === 2 ? 2 : 1;
      outW = Math.floor(AW / bin); outH = Math.floor(AH / bin);
      data = new Float32Array(outW * outH);
      sat = new Uint8Array(outW * outH);
      const w = wl(g);
      const simpleBl = !dH && !dV && blArr.every(v => v === blArr[0]);
      const bl0 = blArr[0];
      for (let y = 0; y < outH; y++) {
        for (let x = 0; x < outW; x++) {
          let sum = 0, s8 = 0;
          for (let dy = 0; dy < bin; dy++) for (let dx = 0; dx < bin; dx++) {
            const r = top + y * bin + dy, c = left + x * bin + dx;
            const bl = simpleBl ? bl0 : blAt(r, c, g);
            const v = L(rawData[(r * W + c) * spp + g]) - bl;
            const sc = w - bl;
            if (v >= 0.98 * sc) s8 = 1;
            sum += v / sc;
          }
          data[y * outW + x] = 4095 * sum / (bin * bin);
          sat[y * outW + x] = s8;
        }
      }
    } else {
      // CFA: 2x2-Muster, Superpixel = Mittel der gruenen Pixel
      bin = 2;
      const dim = t.get(33421) ? t.get(33421).v() : [2, 2];
      const pat = t.get(33422) ? t.get(33422).v() : null;
      if (!pat || dim[0] !== 2 || dim[1] !== 2) throw new Error('DNG: nur 2x2-CFA-Muster unterstuetzt');
      const planes = t.get(50710) ? t.get(50710).v() : [0, 1, 2];
      const names = { 0: 'R', 1: 'G', 2: 'B', 3: 'C', 4: 'M', 5: 'Y', 6: 'W' };
      cfaStr = pat.map(v => names[planes[v] !== undefined ? planes[v] : v] || '?').join('');
      const isG = pat.map(v => (planes[v] !== undefined ? planes[v] : v) === 1);
      // Muster bezieht sich auf das gespeicherte Bild -> Phase am aktiven Bereich
      const oy = top & 1, ox = left & 1;
      const gpos = [];
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++)
        if (isG[((dy + oy) & 1) * 2 + ((dx + ox) & 1)]) gpos.push([dy, dx]);
      if (!gpos.length) throw new Error('DNG: kein gruener CFA-Kanal');
      outW = AW >> 1; outH = AH >> 1;
      data = new Float32Array(outW * outH);
      sat = new Uint8Array(outW * outH);
      for (let y = 0; y < outH; y++) {
        for (let x = 0; x < outW; x++) {
          let sum = 0, s8 = 0;
          for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
            const r = top + 2 * y + dy, c = left + 2 * x + dx;
            const bl = blAt(r, c, 0), sc = wl(0) - bl;
            const v = L(rawData[r * W + c]) - bl;
            if (v >= 0.98 * sc) s8 = 1;
            if (isG[((dy + oy) & 1) * 2 + ((dx + ox) & 1)]) sum += v / sc;
          }
          data[y * outW + x] = 4095 * sum / gpos.length;
          sat[y * outW + x] = s8;
        }
      }
    }

    // Orientierung
    const o = opts.orientation === false ? 1 : num(ifd0.tags.get(274), num(t.get(274), 1));
    const od = orient(data, outW, outH, o, Float32Array);
    const os = orient(sat, outW, outH, o, Uint8Array);

    const ex = exif ? exif.tags : new Map();
    const meta = {
      make: str(ifd0.tags.get(271)),
      model: str(ifd0.tags.get(272)),
      dateTime: str(ex.get(36867)) || str(ifd0.tags.get(306)),
      iso: num(ex.get(34855), null),
      exposureTime: num(ex.get(33434), null),
      fNumber: num(ex.get(33437), null),
      blackLevel: blArr.slice(),
      whiteLevel: wlArr.slice(),
      cfaPattern: photo === 34892 ? 'LinearRaw' : cfaStr,
      compression: comp,
      photometric: photo,
      bitsPerSample: bps,
      samplesPerPixel: spp,
      rawWidth: W, rawHeight: H,
      activeArea: [top, left, top + AH, left + AW],
      orientation: o,
      bin,
      opcodes: [51008, 51009, 51022].filter(k => t.has(k) || ifd0.tags.has(k)).length > 0,
    };
    return { W: od.W, H: od.H, data: od.a, sat: os.a, meta };
  }

  return { isDng, decode, _internal: { ljpegDecode, readHeader, readIFD, unpack, orient } };
});
