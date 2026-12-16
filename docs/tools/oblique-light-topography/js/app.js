/*
  UI of the Oblique-Light Topography web app: ESP32 control, guided capture
  series, photo import, dish marking, analysis (processing.js), display, export.
*/
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const ROLES = [
    { key: 'dark', label: 'Dark frame', cmd: 'P O' },
    { key: 45, label: '45° (Stick D)', cmd: 'M 1' },
    { key: 135, label: '135° (Stick C)', cmd: 'M 2' },
    { key: 225, label: '225° (Stick B)', cmd: 'M 4' },
    { key: 315, label: '315° (Stick A)', cmd: 'M 8' },
  ];
  const PRESETS = {
    glass: { ledH: 3.0, t1: 2.0, n1: 1.5, t2: 0, n2: 1.59 },
    agar: { ledH: 0.5, t1: 3.5, n1: 1.335, t2: 1.0, n2: 1.59 },
  };
  const store = {
    get(k, d) { try { const v = localStorage.getItem('olt.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('olt.' + k, JSON.stringify(v)); } catch (e) { /* ohne Speicher weiter */ } },
  };
  const tick = () => new Promise(r => setTimeout(r, 0));
  const LIN = new Float32Array(256);
  for (let i = 0; i < 256; i++) LIN[i] = OLT.srgbToLinear4095(i);

  // ---------- Farbtabellen ----------
  const VIR = [[68, 1, 84], [72, 40, 120], [62, 73, 137], [49, 104, 142], [38, 130, 142], [31, 158, 137], [53, 183, 121], [110, 206, 88], [253, 231, 37]];
  function viridis(t) {
    t = Math.min(1, Math.max(0, t)) * (VIR.length - 1);
    const i = Math.min(VIR.length - 2, Math.floor(t)), f = t - i;
    return VIR[i].map((v, k) => v + (VIR[i + 1][k] - v) * f);
  }
  function diverging(t) {
    t = Math.max(-1, Math.min(1, t));
    const w = [247, 247, 247], c = t >= 0 ? [178, 24, 43] : [33, 102, 172], a = Math.abs(t);
    return w.map((v, k) => v + (c[k] - v) * a);
  }
  function hsv(h, s, v) {
    const f = n => { const k = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
    return [f(5) * 255, f(3) * 255, f(1) * 255];
  }
  function percentile(arr, mask, q) {
    const v = []; const step = Math.max(1, Math.floor(arr.length / 60000));
    for (let i = 0; i < arr.length; i += step) if ((!mask || mask[i]) && isFinite(arr[i])) v.push(arr[i]);
    if (!v.length) return 0; v.sort((a, b) => a - b);
    return v[Math.min(v.length - 1, Math.floor(q * v.length))];
  }

  // ---------- ESP32 ----------
  let connected = false;
  function setConn(ok, text) {
    connected = ok; const el = $('conn');
    el.textContent = 'ESP32: ' + text; el.className = 'pill ' + (ok ? 'on' : 'off');
  }
  // Seite ueber HTTPS (z. B. GitHub Pages) und ESP32 ueber HTTP: der Browser
  // blockiert solche Zugriffe (Mixed Content / private Netze) -> nur Auswertung
  function blockedByHttps(addr) { return location.protocol === 'https:' && /^http:/i.test(addr); }
  const HTTPS_HINT = 'This page is served via HTTPS: the browser does not allow it to talk to the ESP32 (HTTP). ' +
    'For light control and the capture series, open the page directly from the ESP32: in the WiFi “OLT-ILLUM” go to http://192.168.4.1. ' +
    'The analysis (from step 3 on) works fully here.';
  async function connect(silent) {
    const addr = $('espAddr').value.trim().replace(/\/+$/, '');
    ESP.base = addr; store.set('espAddr', addr);
    if (blockedByHttps(addr)) { setConn(false, 'analysis only'); $('espInfo').textContent = HTTPS_HINT; return; }
    try {
      const i = await ESP.info();
      setConn(true, 'connected');
      $('espInfo').textContent = `${i.fw} (v${i.version}) · ${i.clients} device(s) in WiFi · current limit ${i.limit_ma} mA` +
        (i.scale < 1 ? ` (active, factor ${i.scale})` : '') + ` · web app on ESP32: ${i.fs ? 'yes' : 'no'}`;
    } catch (e) {
      setConn(false, 'not connected');
      if (!silent) $('espInfo').textContent = e.message + '. Connected to WiFi “OLT-ILLUM”? Address correct?';
    }
  }
  async function send(list) {
    if (blockedByHttps(ESP.base)) { setConn(false, 'analysis only'); $('espInfo').textContent = HTTPS_HINT; return false; }
    try { await ESP.cmds(list); if (!connected) setConn(true, 'connected'); return true; } catch (e) {
      setConn(false, 'error'); $('espInfo').textContent = e.message; return false;
    }
  }
  function lightCmds() {
    const [r, g, b] = $('color').value.split(' ').map(Number), v = +$('bright').value;
    return ['C ' + Math.round(r * v) + ' ' + Math.round(g * v) + ' ' + Math.round(b * v), 'S ' + $('segment').value];
  }

  // ---------- Aufnahme-Serie ----------
  let seqIdx = -1, autoTimer = null, busy = false;
  function setBusy(b) { busy = b; for (const id of ['btnSeqStart', 'btnSeqNext', 'btnSeqPrev']) $(id).disabled = b; }
  function renderSteps() {
    $('steps').innerHTML = ROLES.map((r, i) =>
      `<li class="${i === seqIdx ? 'cur' : (seqIdx >= 0 && i < seqIdx ? 'done' : '')}">${r.label}</li>`).join('');
  }
  function clearAuto() { if (autoTimer) { clearInterval(autoTimer); autoTimer = null; } }
  function scheduleAuto() {
    clearAuto(); if (!$('seqAuto').checked || seqIdx < 0) return;
    let s = Math.max(2, +$('seqAutoSec').value || 6); const base = $('stepNow').textContent;
    $('stepNow').textContent = base + ' · next in ' + s + ' s';
    autoTimer = setInterval(() => {
      s--; if (s <= 0) { clearAuto(); seqNext(); } else $('stepNow').textContent = base + ' · next in ' + s + ' s';
    }, 1000);
  }
  async function seqGo(i) {
    clearAuto(); seqIdx = i; renderSteps();
    const r = ROLES[i];
    $('stepNow').textContent = 'Switching ' + r.label + ' …';
    setBusy(true); const ok = await send([r.cmd]); setBusy(false);
    $('stepNow').textContent = ok ? `Take photo now: ${r.label}  (${i + 1}/${ROLES.length})` : 'Switching failed. Check the connection.';
    if (ok) scheduleAuto();
  }
  async function seqStart() {
    if (busy) return;
    $('stepNow').textContent = 'Setting light …';
    setBusy(true); const ok = await send(lightCmds()); setBusy(false);
    if (!ok) { $('stepNow').textContent = 'ESP32 not reachable.'; return; }
    seqGo(0);
  }
  function seqNext() { if (seqIdx < 0 || busy) return; if (seqIdx >= ROLES.length - 1) seqStop(true); else seqGo(seqIdx + 1); }
  function seqPrev() { if (seqIdx > 0 && !busy) seqGo(seqIdx - 1); }
  async function seqStop(done) {
    clearAuto(); seqIdx = -1; renderSteps(); await send(['P O']);
    $('stepNow').textContent = done ? 'Series done, LEDs off. Now load the photos in step 3.' : 'Stopped, LEDs off.';
  }

  // ---------- Bilder ----------
  const slots = {};
  function renderSlots() {
    const box = $('slots'); box.innerHTML = '';
    for (const r of ROLES) {
      const s = slots[r.key], d = document.createElement('div'); d.className = 'slot';
      d.innerHTML = `<b>${r.label}</b>`;
      if (s) {
        const c = document.createElement('canvas'), w = 300; c.width = w; c.height = Math.round(w * s.bmp.height / s.bmp.width);
        c.getContext('2d').drawImage(s.bmp, 0, 0, c.width, c.height); d.appendChild(c);
        const n = document.createElement('div'); n.className = 'name';
        n.textContent = s.file.name + ' · ' + new Date(s.file.lastModified).toLocaleTimeString(); d.appendChild(n);
      } else {
        const n = document.createElement('div'); n.className = 'name'; n.textContent = 'empty'; d.appendChild(n);
      }
      for (const [txt, cap] of [['replace', false], ['camera', true]]) {
        const l = document.createElement('label'); l.className = 'small'; l.textContent = txt + ' ';
        const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*';
        if (cap) inp.setAttribute('capture', 'environment');
        inp.addEventListener('change', () => { if (inp.files[0]) loadInto(r.key, inp.files[0]); });
        l.appendChild(inp); d.appendChild(l);
      }
      box.appendChild(d);
    }
  }
  async function loadInto(key, file) {
    try { slots[key] = { file, bmp: await createImageBitmap(file) }; } catch (e) { $('imgWarn').textContent = file.name + ': not a readable image (' + e.message + ')'; return; }
    renderSlots(); onImagesChanged();
  }
  async function onFiles(list) {
    const fl = [...list].sort((a, b) => (a.lastModified - b.lastModified) || a.name.localeCompare(b.name));
    $('imgWarn').textContent = fl.length === 5 ? '' : `${fl.length} photos selected, expected 5: the first ${Math.min(5, fl.length)} were assigned.`;
    for (let i = 0; i < Math.min(5, fl.length); i++) {
      try { slots[ROLES[i].key] = { file: fl[i], bmp: await createImageBitmap(fl[i]) }; } catch (e) { $('imgWarn').textContent = fl[i].name + ': not a readable image'; }
    }
    renderSlots(); onImagesChanged();
  }
  function allLoaded() { return ROLES.every(r => slots[r.key]); }
  function onImagesChanged() {
    if (!allLoaded()) return;
    const w = slots[45].bmp.width, h = slots[45].bmp.height;
    if (ROLES.some(r => slots[r.key].bmp.width !== w || slots[r.key].bmp.height !== h)) {
      $('imgWarn').textContent = 'The photos have different sizes. All images of a series must be taken from the same position.';
    }
    const saved = store.get('circle', null);
    if (!circle && saved && saved.w === w && saved.h === h) setCircle({ cx: saved.cx, cy: saved.cy, r: saved.r });
    buildPreview();
  }

  // ---------- Schale markieren ----------
  let prev = null, circle = null, r0 = null, pts = [], drag = null;
  function buildPreview() {
    const ref = slots[45].bmp, sc = Math.min(1, 900 / ref.width);
    const W = Math.round(ref.width * sc), H = Math.round(ref.height * sc);
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true }); const acc = new Float32Array(W * H);
    for (const a of OLT.ANGLES) {
      ctx.clearRect(0, 0, W, H); ctx.drawImage(slots[a].bmp, 0, 0, W, H);
      const d = ctx.getImageData(0, 0, W, H).data; for (let i = 0; i < W * H; i++) acc[i] += LIN[d[4 * i + 1]];
    }
    const p = percentile(acc, null, 0.995) || 1, img = ctx.createImageData(W, H);
    for (let i = 0; i < W * H; i++) { const g = Math.min(255, 255 * Math.sqrt(acc[i] / p)); img.data[4 * i] = img.data[4 * i + 1] = img.data[4 * i + 2] = g; img.data[4 * i + 3] = 255; }
    prev = { W, H, sc, img }; drawDish();
  }
  function drawDish() {
    if (!prev) return;
    const cv = $('dishCanvas'); cv.classList.remove('empty'); cv.width = prev.W; cv.height = prev.H;
    const ctx = cv.getContext('2d'); ctx.putImageData(prev.img, 0, 0);
    ctx.lineWidth = Math.max(2, prev.W / 300);
    if (circle) {
      ctx.strokeStyle = '#3fb391'; ctx.beginPath(); ctx.arc(circle.cx * prev.sc, circle.cy * prev.sc, circle.r * prev.sc, 0, 2 * Math.PI); ctx.stroke();
      ctx.strokeStyle = '#f0905f'; ctx.setLineDash([6, 6]); ctx.beginPath();
      ctx.arc(circle.cx * prev.sc, circle.cy * prev.sc, circle.r * prev.sc * OLT.DEFAULTS.dishCrop, 0, 2 * Math.PI); ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.fillStyle = '#f0905f';
    for (const q of pts) { ctx.beginPath(); ctx.arc(q[0] * prev.sc, q[1] * prev.sc, ctx.lineWidth * 3, 0, 2 * Math.PI); ctx.fill(); }
  }
  function setCircle(c) {
    circle = c; r0 = c.r; $('dishR').value = 100;
    if (slots[45]) store.set('circle', { cx: c.cx, cy: c.cy, r: c.r, w: slots[45].bmp.width, h: slots[45].bmp.height });
    userMask = null;
  }
  function canvasPos(cv, e) {
    const rc = cv.getBoundingClientRect();
    return [(e.clientX - rc.left) / rc.width * cv.width, (e.clientY - rc.top) / rc.height * cv.height];
  }
  function bindDish() {
    const cv = $('dishCanvas');
    cv.addEventListener('pointerdown', e => {
      if (!prev) return;
      const [x, y] = canvasPos(cv, e), ox = x / prev.sc, oy = y / prev.sc;
      if (circle && Math.hypot(ox - circle.cx, oy - circle.cy) < circle.r) { drag = [ox, oy]; cv.setPointerCapture(e.pointerId); return; }
      pts.push([ox, oy]);
      if (pts.length === 3) { const c = OLT.circleFrom3(...pts); pts = []; if (c) setCircle(c); }
      drawDish();
    });
    cv.addEventListener('pointermove', e => {
      if (!drag || !circle) return;
      const [x, y] = canvasPos(cv, e), ox = x / prev.sc, oy = y / prev.sc;
      circle.cx += ox - drag[0]; circle.cy += oy - drag[1]; drag = [ox, oy]; drawDish();
    });
    const end = () => { if (drag && circle) setCircle({ cx: circle.cx, cy: circle.cy, r: circle.r }); drag = null; };
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
    $('dishR').addEventListener('input', () => {
      if (!circle) return; circle.r = r0 * (+$('dishR').value) / 100; drawDish();
      if (slots[45]) store.set('circle', { cx: circle.cx, cy: circle.cy, r: circle.r, w: slots[45].bmp.width, h: slots[45].bmp.height });
    });
    $('btnDishReset').addEventListener('click', () => { circle = null; pts = []; userMask = null; drawDish(); });
  }

  // ---------- Parameter ----------
  const FIELDS = ['pDish', 'pStickR', 'pLedH', 'pT1', 'pN1', 'pT2', 'pN2', 'pPitch', 'pHp', 'pRot'];
  function applyPreset(name) {
    const p = PRESETS[name]; if (!p) return;
    $('pLedH').value = p.ledH; $('pT1').value = p.t1; $('pN1').value = p.n1; $('pT2').value = p.t2; $('pN2').value = p.n2;
  }
  function params() {
    const layers = [{ t: +$('pT1').value, n: +$('pN1').value }];
    if (+$('pT2').value > 0) layers.push({ t: +$('pT2').value, n: +$('pN2').value });
    return {
      dishDiameterMm: +$('pDish').value, stickRadiusMm: +$('pStickR').value, ledHeightMm: +$('pLedH').value,
      layers, pitchMm: +$('pPitch').value, highpassMm: +$('pHp').value,
      autoRotation: $('pAutoRot').checked, rotationDeg: +$('pRot').value, mirror: +$('pMirror').value,
      smooth: $('pSmooth').checked, sign: $('pSign').checked ? -1 : 1,
    };
  }
  function saveParams() {
    const o = { preset: $('preset').value, res: $('res').value, autoRot: $('pAutoRot').checked, mirror: $('pMirror').value, smooth: $('pSmooth').checked, sign: $('pSign').checked };
    for (const f of FIELDS) o[f] = $(f).value;
    store.set('params', o);
  }
  function restoreParams() {
    const o = store.get('params', null); if (!o) return;
    for (const f of FIELDS) if (o[f] !== undefined) $(f).value = o[f];
    if (o.preset) $('preset').value = o.preset; if (o.res) $('res').value = o.res;
    $('pAutoRot').checked = o.autoRot !== false; if (o.mirror) $('pMirror').value = o.mirror;
    $('pSmooth').checked = o.smooth !== false; $('pSign').checked = !!o.sign;
  }

  // ---------- Auswertung ----------
  let result = null, userMask = null;
  function prepare(S) {
    const side = 2 * circle.r * 1.04, sx = circle.cx - side / 2, sy = circle.cy - side / 2, S2 = 2 * S;
    const c = document.createElement('canvas'); c.width = c.height = S2;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    const out = { W: S, H: S, cx: S / 2, cy: S / 2, rPx: circle.r * S / side, img: {}, sat: new Uint8Array(S * S), inImage: new Uint8Array(S * S) };
    for (const r of ROLES) {
      ctx.clearRect(0, 0, S2, S2);
      ctx.drawImage(slots[r.key].bmp, sx, sy, side, side, 0, 0, S2, S2);
      const d = ctx.getImageData(0, 0, S2, S2).data, o = new Float32Array(S * S);
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
        let s = 0, sat = 0, inside = 1;
        for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
          const j = ((2 * y + dy) * S2 + 2 * x + dx) * 4;
          s += LIN[d[j + 1]]; if (d[j + 1] >= 250) sat = 1; if (d[j + 3] < 250) inside = 0;
        }
        const i = y * S + x; o[i] = s / 4;
        if (r.key !== 'dark' && sat) out.sat[i] = 1;
        if (r.key === 45) out.inImage[i] = inside;
      }
      if (r.key === 'dark') out.dark = o; else out.img[r.key] = o;
    }
    return out;
  }
  async function runAnalysis() {
    if (!allLoaded()) { $('progress').textContent = 'Load all five images first (step 3).'; return; }
    if (!circle) { $('progress').textContent = 'Mark the dish first (step 4).'; return; }
    saveParams();
    $('btnRun').disabled = true;
    const t0 = performance.now(), S = +$('res').value;
    try {
      $('progress').textContent = 'Preparing images …'; await tick();
      const input = prepare(S);
      if (userMask && userMask.length === S * S) input.userMask = userMask; else userMask = null;
      result = await OLT.run(input, params(), t => { $('progress').textContent = t + ' …'; });
      result.timeS = (performance.now() - t0) / 1000;
      $('progress').textContent = `done in ${result.timeS.toFixed(1)} s`;
      showResult(); update3d();
      $('sec-res').scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (e) {
      $('progress').textContent = 'Error: ' + e.message; console.error(e);
    } finally { $('btnRun').disabled = false; }
  }

  // ---------- Anzeige ----------
  function showResult() {
    if (!result) return;
    const { W, H, crop } = result, view = $('view').value, cv = $('resCanvas');
    cv.classList.remove('empty');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d'), img = ctx.createImageData(W, H), px = img.data;
    let legend = '';
    const put = (i, c) => { px[4 * i] = c[0]; px[4 * i + 1] = c[1]; px[4 * i + 2] = c[2]; px[4 * i + 3] = 255; };
    if (view === 'z') {
      const lo = percentile(result.z, crop, 0.01), hi = percentile(result.z, crop, 0.995);
      for (let i = 0; i < W * H; i++) put(i, crop[i] && isFinite(result.z[i]) ? viridis((result.z[i] - lo) / (hi - lo || 1)) : [0, 0, 0]);
      legend = 'Pseudo-height, relative (no units): purple = low, yellow = high.';
    } else if (view === 'dir') {
      const m = new Float32Array(W * H); for (let i = 0; i < W * H; i++) m[i] = Math.hypot(result.gx[i], result.gy[i]);
      const p = percentile(m, crop, 0.99) || 1;
      for (let i = 0; i < W * H; i++) {
        const a = (Math.atan2(result.gy[i], result.gx[i]) / Math.PI * 180 + 360) % 360;
        put(i, crop[i] ? hsv(a, 1, Math.min(1, m[i] / p)) : [0, 0, 0]);
      }
      legend = 'Colour = uphill direction (in the image): red → right, yellow-green → down, cyan → left, purple → up. Brightness = steepness (relative).';
    } else if (view === 'mag') {
      const p = percentile(result.mag, crop, 0.995) || 1;
      for (let i = 0; i < W * H; i++) { const g = crop[i] ? Math.min(255, 255 * result.mag[i] / p) : 0; put(i, [g, g, g]); }
      legend = 'Magnitude √(d₁² + d₂²): contours independent of the illumination direction.';
    } else if (view === 'd1' || view === 'd2') {
      const d = result[view], ad = new Float32Array(W * H); for (let i = 0; i < W * H; i++) ad[i] = Math.abs(d[i]);
      const s = percentile(ad, crop, 0.99) || 0.1;
      for (let i = 0; i < W * H; i++) put(i, crop[i] ? diverging(d[i] / s) : [0, 0, 0]);
      legend = `Normalised difference ${view === 'd1' ? '45°−225°' : '135°−315°'}: red = brighter with the first stick, blue = with the second (scale ±${s.toFixed(2)}).`;
    } else {
      const a = +view.slice(1), I = result.I[a], p = percentile(I, null, 0.995) || 1;
      for (let i = 0; i < W * H; i++) { const g = Math.min(255, 255 * Math.sqrt(I[i] / p)); put(i, [g, g, g]); }
      legend = `Single image ${a}° (dark frame subtracted, before shift correction), square-root scale.`;
    }
    if (userMask) for (let i = 0; i < W * H; i++) if (userMask[i]) { px[4 * i] = (px[4 * i] + 230) / 2; px[4 * i + 1] = px[4 * i + 1] / 2; px[4 * i + 2] = (px[4 * i + 2] + 230) / 2; }
    ctx.putImageData(img, 0, 0);
    const r = result.rotation, st = result.stats, sm = result.shiftMm.flat();
    $('resInfo').textContent = `Image rotation ${r.rotationDeg.toFixed(1)}° (mirroring ${r.mirror > 0 ? '+1' : '−1'}` +
      (r.rms !== null ? `, residual ${r.rms.toFixed(1)}°` : ', manual') + `) · shift ${Math.min(...sm).toFixed(2)}–${Math.max(...sm).toFixed(2)} mm · ` +
      `saturated ${st.satPct.toFixed(1)} % · glint ${st.glintPct.toFixed(1)} % · filled ${st.filledPct.toFixed(1)} % · ` +
      `${W}×${H} px, ${result.pxPerMm.toFixed(1)} px/mm · ${result.timeS ? result.timeS.toFixed(1) + ' s' : ''}`;
    $('legend').textContent = legend;
  }
  function bindBrush() {
    const cv = $('resCanvas'); let down = false;
    const paint = e => {
      if (!result || !$('brush').checked) return;
      const [x, y] = canvasPos(cv, e), W = result.W, H = result.H, r = Math.max(1, (+$('brushMm').value) * result.pxPerMm);
      if (!userMask || userMask.length !== W * H) userMask = new Uint8Array(W * H);
      for (let yy = Math.max(0, Math.floor(y - r)); yy <= Math.min(H - 1, Math.ceil(y + r)); yy++)
        for (let xx = Math.max(0, Math.floor(x - r)); xx <= Math.min(W - 1, Math.ceil(x + r)); xx++)
          if ((xx - x) ** 2 + (yy - y) ** 2 <= r * r) userMask[yy * W + xx] = 1;
      showResult();
    };
    cv.addEventListener('pointerdown', e => { if (!$('brush').checked) return; down = true; cv.setPointerCapture(e.pointerId); paint(e); });
    cv.addEventListener('pointermove', e => { if (down) paint(e); });
    cv.addEventListener('pointerup', () => {
      if (down) { down = false; $('progress').textContent = 'Mask changed: press “Analyse” to apply it.'; }
    });
  }

  // ---------- 3D ----------
  let viewer = null;
  function update3d() {
    if (!result) return;
    try {
      if (!viewer) viewer = new Surface3D($('view3d'), viridis);
      viewer.setExaggeration(+$('ex').value);
      viewer.setData(result.z, result.W, result.H);
    } catch (e) { $('view3d').replaceWith(Object.assign(document.createElement('p'), { className: 'warn', textContent: '3D not available: ' + e.message })); }
  }

  // ---------- Export ----------
  function download(blob, name) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }
  function stamp() { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`; }
  function npyBlob(arr, W, H) {
    let hdr = `{'descr': '<f4', 'fortran_order': False, 'shape': (${H}, ${W}), }`;
    const pad = 64 - ((10 + hdr.length + 1) % 64); hdr += ' '.repeat(pad % 64) + '\n';
    const head = new Uint8Array(10 + hdr.length);
    head.set([0x93, 78, 85, 77, 80, 89, 1, 0]); head[8] = hdr.length & 255; head[9] = hdr.length >> 8;
    for (let i = 0; i < hdr.length; i++) head[10 + i] = hdr.charCodeAt(i);
    return new Blob([head, arr.buffer], { type: 'application/octet-stream' });
  }
  function bindExport() {
    $('btnPng').addEventListener('click', () => { if (result) $('resCanvas').toBlob(b => download(b, `olt_${$('view').value}_${stamp()}.png`)); });
    $('btnNpy').addEventListener('click', () => {
      if (!result) return;
      const s = stamp();
      download(npyBlob(result.z, result.W, result.H), `olt_height_${s}.npy`);
      const meta = {
        tool: 'Oblique-Light Topography (OLT) web app',
        created: new Date().toISOString(), note: 'pseudo-height, relative, no units; NaN = outside',
        size_px: [result.H, result.W], px_per_mm: result.pxPerMm, image_rotation: result.rotation,
        shift_mm: result.shiftMm, statistics: result.stats, parameters: result.params,
        dish_px_original: circle, files: ROLES.map(r => ({ role: String(r.key), file: slots[r.key].file.name, time: slots[r.key].file.lastModified })),
      };
      setTimeout(() => download(new Blob([JSON.stringify(meta, null, 2)], { type: 'application/json' }), `olt_height_${s}.json`), 400);
    });
  }

  // ---------- Start ----------
  function init() {
    // vom ESP32 (oder einem lokalen Testserver) geladen: dessen Adresse; sonst Standard-IP des ESP32
    const def = location.protocol === 'http:' ? location.origin : 'http://192.168.4.1';
    $('espAddr').value = store.get('espAddr', def);
    $('btnConnect').addEventListener('click', () => connect(false));
    for (const b of $('stickBtns').querySelectorAll('button')) b.addEventListener('click', () => send([b.dataset.cmd]));
    $('bright').addEventListener('input', () => { $('brightVal').textContent = $('bright').value; });
    $('btnApplyLight').addEventListener('click', () => send(lightCmds()));
    $('btnSeqStart').addEventListener('click', seqStart);
    $('btnSeqNext').addEventListener('click', seqNext);
    $('btnSeqPrev').addEventListener('click', seqPrev);
    $('btnSeqStop').addEventListener('click', () => seqStop(false));
    $('seqAuto').addEventListener('change', scheduleAuto);
    $('files').addEventListener('change', e => onFiles(e.target.files));
    $('preset').addEventListener('change', () => { applyPreset($('preset').value); saveParams(); });
    for (const f of FIELDS) $(f).addEventListener('change', () => { if (f !== 'pDish' && f !== 'pHp' && f !== 'pRot') $('preset').value = 'custom'; saveParams(); });
    $('btnRun').addEventListener('click', runAnalysis);
    $('view').addEventListener('change', showResult);
    $('btnMaskClear').addEventListener('click', () => { userMask = null; showResult(); $('progress').textContent = 'Mask cleared: press “Analyse” to recompute.'; });
    $('ex').addEventListener('input', () => { $('exVal').textContent = (+$('ex').value).toFixed(2); if (viewer) viewer.setExaggeration(+$('ex').value); });
    window.addEventListener('resize', () => { if (viewer) viewer.render(); });
    restoreParams(); if ($('preset').value !== 'custom') applyPreset($('preset').value);
    bindDish(); bindBrush(); bindExport(); renderSteps(); renderSlots();
    connect(true);
  }
  init();
})();
