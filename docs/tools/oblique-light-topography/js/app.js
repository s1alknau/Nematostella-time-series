/*
  UI of the Oblique-Light Topography web app: ESP32 control, guided capture
  series (optional browser camera), photo import (JPG/PNG/DNG), reference
  images, dish marking, analysis (processing.js), display, calibration, export.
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
  // Referenzserie ohne Probe (Dunkelbild optional)
  const REF_ROLES = [
    { key: 'rdark', label: 'Reference dark (optional)', cmd: 'P O', optional: true },
    { key: 'r45', label: 'Reference 45°', cmd: 'M 1' },
    { key: 'r135', label: 'Reference 135°', cmd: 'M 2' },
    { key: 'r225', label: 'Reference 225°', cmd: 'M 4' },
    { key: 'r315', label: 'Reference 315°', cmd: 'M 8' },
  ];
  const ALL_ROLES = ROLES.concat(REF_ROLES);
  const roleOf = key => ALL_ROLES.find(r => String(r.key) === String(key));
  const PRESETS = {
    glass: { ledH: 3.0, t1: 2.0, n1: 1.5, t2: 0, n2: 1.59 },
    agar: { ledH: 0.5, t1: 3.5, n1: 1.335, t2: 1.0, n2: 1.59 },
  };
  const store = {
    get(k, d) { try { const v = localStorage.getItem('olt.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem('olt.' + k, JSON.stringify(v)); } catch (e) { /* ohne Speicher weiter */ } },
    del(k) { try { localStorage.removeItem('olt.' + k); } catch (e) { /* egal */ } },
  };
  const tick = () => new Promise(r => setTimeout(r, 0));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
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
    'For light control, open the page directly from the ESP32: in the WiFi “OLT-ILLUM” go to http://192.168.4.1. ' +
    'Here you can still run the series with the light switched by hand, use the browser camera and run the analysis.';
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
  let seqIdx = -1, autoTimer = null, busy = false, manualLight = false;
  function seqSteps() {
    // Referenzdurchgang ohne optionales Referenz-Dunkelbild (das Dunkelbild der Messung genuegt)
    return $('seqRef').checked ? ROLES.concat(REF_ROLES.filter(r => !r.optional)) : ROLES;
  }
  function setBusy(b) { busy = b; for (const id of ['btnSeqStart', 'btnSeqNext', 'btnSeqPrev']) $(id).disabled = b; }
  function renderSteps() {
    $('steps').innerHTML = seqSteps().map((r, i) =>
      `<li class="${i === seqIdx ? 'cur' : (seqIdx >= 0 && i < seqIdx ? 'done' : '')}">${r.label}${String(r.key).startsWith('r') ? ' (without sample)' : ''}</li>`).join('');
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
  function camAutoOn() { return $('seqCam').checked && camOpen(); }
  async function seqGo(i) {
    clearAuto(); seqIdx = i; renderSteps();
    const steps = seqSteps(), r = steps[i];
    const firstRef = String(r.key).startsWith('r') && (i === 0 || !String(steps[i - 1].key).startsWith('r'));
    const pre = firstRef ? 'Remove the sample (dish and camera stay in place). ' : '';
    setCamTarget(r.key);
    setBusy(true);
    let ok = true;
    if (!manualLight) { $('stepNow').textContent = pre + 'Switching ' + r.label + ' …'; ok = await send([r.cmd]); }
    if (seqIdx !== i) { setBusy(false); return; }
    if (!ok) { setBusy(false); $('stepNow').textContent = 'Switching failed. Check the connection.'; return; }
    if (camAutoOn() && !manualLight) {
      if (firstRef) { setBusy(false); $('stepNow').textContent = pre + 'Then press “Capture” (reference 45°).'; return; }
      $('stepNow').textContent = `Capturing ${r.label} …`;
      await sleep(Math.max(0, +$('seqCamDelay').value || 0));
      if (seqIdx !== i) { setBusy(false); return; }
      try { await captureInto(r.key); } catch (e) {
        setBusy(false); $('stepNow').textContent = 'Capture failed: ' + e.message; return;
      }
      setBusy(false);
      if (seqIdx === i) seqNext();
      return;
    }
    setBusy(false);
    const n = `(${i + 1}/${steps.length})`;
    if (manualLight) $('stepNow').textContent = `${pre}Switch the light by hand: ${r.label}, then take the photo ${n}`;
    else $('stepNow').textContent = `${pre}Take photo now: ${r.label}  ${n}`;
    if (!camOpen()) scheduleAuto();
  }
  async function seqStart() {
    if (busy) return;
    manualLight = blockedByHttps(ESP.base);
    if (!manualLight) {
      $('stepNow').textContent = 'Setting light …';
      setBusy(true); const ok = await send(lightCmds()); setBusy(false);
      if (!ok) { $('stepNow').textContent = 'ESP32 not reachable.'; return; }
    }
    seqGo(0);
  }
  function seqNext() { if (seqIdx < 0 || busy) return; if (seqIdx >= seqSteps().length - 1) seqStop(true); else seqGo(seqIdx + 1); }
  function seqPrev() { if (seqIdx > 0 && !busy) seqGo(seqIdx - 1); }
  async function seqStop(done) {
    clearAuto(); seqIdx = -1; renderSteps();
    if (!manualLight) await send(['P O']);
    const off = manualLight ? 'switch the LEDs off' : 'LEDs off';
    $('stepNow').textContent = done ? `Series done, ${off}.` + (camOpen() ? ' Images are in step 3.' : ' Now load the photos in step 3.') : `Stopped, ${off}.`;
  }

  // ---------- Browser-Kamera ----------
  let camIsOpen = false;
  function camOpen() { return camIsOpen && typeof OLTCamera !== 'undefined' && OLTCamera.isOpen(); }
  function camSupportText() {
    if (typeof OLTCamera === 'undefined') return { ok: false, text: 'Camera module not loaded.' };
    const s = OLTCamera.isSupported();
    if (s.ok) return { ok: true, text: 'Camera available in this browser. Which settings can be controlled depends on the phone: Chrome on Android exposes several (exposure, ISO, white balance, focus) on many devices, Safari on iPhone hardly any. No RAW via the browser.' };
    if (/insecure/.test(s.reason)) return {
      ok: false, text: 'The browser allows the camera only on HTTPS pages (e.g. the project website) or on localhost. On the ESP32 page (http://192.168.4.1) it is blocked. ' +
        'Untested workaround for Chrome on Android: open chrome://flags/#unsafely-treat-insecure-origin-as-secure, enter http://192.168.4.1, enable, restart Chrome. ' +
        'Alternatives: take the photos with the camera app (“camera” link in each slot), or use the camera on the project website and switch the light by hand.',
    };
    return { ok: false, text: 'No camera access: ' + s.reason + '.' };
  }
  function setCamTarget(key) {
    const sel = $('camTarget'); if ([...sel.options].some(o => o.value === String(key))) sel.value = String(key);
  }
  function renderCamTargets() {
    $('camTarget').innerHTML = ALL_ROLES.map(r => `<option value="${r.key}">${r.label}</option>`).join('');
  }
  const CTL_LABEL = {
    exposureMode: 'Exposure mode', exposureTime: 'Exposure time (×100 µs)', exposureCompensation: 'Exposure compensation (EV)',
    iso: 'ISO', whiteBalanceMode: 'White balance mode', colorTemperature: 'Colour temperature (K)',
    focusMode: 'Focus mode', focusDistance: 'Focus distance', zoom: 'Zoom', torch: 'Torch (phone LED)',
  };
  // Wert eines Reglers setzt den zugehoerigen Modus auf manual (falls vorhanden)
  const NEEDS_MODE = { exposureTime: 'exposureMode', iso: 'exposureMode', colorTemperature: 'whiteBalanceMode', focusDistance: 'focusMode' };
  let camCaps = null;
  async function renderCamControls() {
    const box = $('camCtrls'); box.innerHTML = '';
    if (!camOpen()) return;
    camCaps = await OLTCamera.capabilities();
    const ctl = camCaps.controls, names = Object.keys(ctl);
    for (const k of names) {
      const c = ctl[k], wrap = document.createElement('label'); wrap.className = 'ctl';
      wrap.textContent = CTL_LABEL[k] || k;
      if (c.type === 'modes') {
        const s = document.createElement('select');
        s.innerHTML = c.modes.map(m => `<option${m === c.current ? ' selected' : ''}>${m}</option>`).join('');
        s.addEventListener('change', () => camApply({ [k]: s.value }));
        wrap.appendChild(s);
      } else if (c.type === 'bool') {
        const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!c.current;
        cb.addEventListener('change', () => camApply({ [k]: cb.checked }));
        wrap.appendChild(cb);
      } else {
        const row = document.createElement('span'), r = document.createElement('input'), v = document.createElement('span');
        r.type = 'range'; r.min = c.min; r.max = c.max; r.step = c.step || (c.max - c.min) / 100; r.value = c.current !== undefined ? c.current : c.min;
        v.textContent = ' ' + (+r.value).toPrecision(4);
        r.addEventListener('input', () => { v.textContent = ' ' + (+r.value).toPrecision(4); });
        r.addEventListener('change', () => {
          const set = { [k]: +r.value }, m = NEEDS_MODE[k];
          if (m && ctl[m] && ctl[m].modes && ctl[m].modes.includes('manual')) set[m] = 'manual';
          camApply(set);
        });
        row.appendChild(r); row.appendChild(v); wrap.appendChild(row);
      }
      box.appendChild(wrap);
    }
    const st = camCaps.stream, ph = camCaps.photo;
    $('camInfo').textContent = (names.length ? `Adjustable here: ${names.map(n => CTL_LABEL[n] || n).join(', ')}.` : 'This camera exposes no adjustable settings to the browser (exposure and white balance stay automatic: results may be distorted).') +
      ` Live ${st.width}×${st.height}` + (ph && ph.imageWidth ? `, photo up to ${ph.imageWidth.max}×${ph.imageHeight.max}` : ', photo = video frame') + '.';
  }
  async function camApply(set) {
    try {
      const r = await OLTCamera.apply(set), f = Object.keys(r.failed);
      $('camInfo').textContent = f.length ? 'Not applied: ' + f.map(k => `${CTL_LABEL[k] || k} (${r.failed[k]})`).join('; ') : 'Applied: ' + Object.keys(r.applied).join(', ') + '.';
    } catch (e) { $('camInfo').textContent = 'Error: ' + e.message; }
  }
  async function camOpenClick() {
    try {
      const info = await OLTCamera.open($('camVideo'), { deviceId: $('camDev').value || undefined });
      camIsOpen = true; $('camVideo').classList.add('on');
      const devs = await OLTCamera.listDevices(), cur = $('camDev').value;
      $('camDev').innerHTML = '<option value="">rear camera (default)</option>' + devs.map(d => `<option value="${d.deviceId}">${d.label}</option>`).join('');
      $('camDev').value = cur;
      await renderCamControls();
      $('camInfo').textContent = `Opened: ${info.label || 'camera'} · ` + $('camInfo').textContent;
    } catch (e) { camIsOpen = false; $('camInfo').textContent = 'Camera could not be opened: ' + (e.message || e.name || e); }
  }
  function camCloseClick() {
    if (typeof OLTCamera !== 'undefined') OLTCamera.close();
    camIsOpen = false; $('camVideo').classList.remove('on'); $('camCtrls').innerHTML = '';
    $('camInfo').textContent = 'Camera closed.';
  }
  async function camLockClick() {
    if (!camOpen()) { $('camInfo').textContent = 'Open the camera first.'; return; }
    try {
      const r = await OLTCamera.lock();
      await renderCamControls();
      $('camInfo').textContent = (r.locked.length ? 'Locked: ' + r.locked.join(', ') + '. ' : 'Nothing could be locked. ') +
        (r.notLocked.length ? 'Could NOT be locked: ' + r.notLocked.join(', ') + ' (stays automatic; check the consistency warnings).' : '');
    } catch (e) { $('camInfo').textContent = 'Lock failed: ' + e.message; }
  }
  async function captureInto(key) {
    const c = await OLTCamera.capture();
    const bmp = await createImageBitmap(c.blob);
    const t = c.time || Date.now();
    slots[key] = { kind: 'raster', src: 'camera', bmp, W: bmp.width, H: bmp.height, name: 'camera ' + new Date(t).toLocaleTimeString(), time: t, settings: c.settings, method: c.method };
    renderSlots(); onImagesChanged();
  }
  async function camShotClick() {
    if (!camOpen()) { $('camInfo').textContent = 'Open the camera first.'; return; }
    const key = $('camTarget').value; $('btnCamShot').disabled = true;
    try {
      await captureInto(key);
      $('camInfo').textContent = `Captured into “${roleOf(key).label}”.`;
      const steps = seqSteps();
      if (seqIdx >= 0 && String(steps[seqIdx].key) === key) seqNext();
      else { const i = ALL_ROLES.findIndex(r => String(r.key) === key); if (i >= 0 && i < ALL_ROLES.length - 1) setCamTarget(ALL_ROLES[i + 1].key); }
    } catch (e) { $('camInfo').textContent = 'Capture failed: ' + e.message; } finally { $('btnCamShot').disabled = false; }
  }

  // ---------- Bilder ----------
  // Slot: { kind: 'raster' (bmp, sRGB) | 'linear' (lin = {W,H,data,sat}), src: 'file'|'camera'|'dng',
  //         W, H, name, time, meta (DNG), settings (Browser-Kamera) }
  const slots = {};
  function isDngFile(f) { return /\.dng$/i.test(f.name) || /dng/i.test(f.type || ''); }
  async function readSlot(file) {
    let buf = null;
    if (isDngFile(file)) buf = await file.arrayBuffer();
    else {
      try { const bmp = await createImageBitmap(file); return { kind: 'raster', src: 'file', bmp, W: bmp.width, H: bmp.height, name: file.name, time: file.lastModified }; } catch (e) {
        buf = await file.arrayBuffer(); if (!OLTDNG.isDng(buf)) throw new Error('not a readable image');
      }
    }
    if (!OLTDNG.isDng(buf)) throw new Error('not a DNG file');
    // halbe Aufloesung: spart Speicher (Handy), reicht fuer 512/1024 px Auswertung
    const d = OLTDNG.decode(buf, { bin: 2 });
    return { kind: 'linear', src: 'dng', lin: { W: d.W, H: d.H, data: d.data, sat: d.sat }, W: d.W, H: d.H, meta: d.meta, name: file.name, time: file.lastModified };
  }
  // Flaechenmittel eines Ausschnitts (x0, y0, w, h in Quellpixeln) auf OW x OH
  function boxSample(lin, x0, y0, w, h, OW, OH) {
    const { W, H, data } = lin, satIn = lin.sat;
    const val = new Float32Array(OW * OH), sat = new Uint8Array(OW * OH), inside = new Uint8Array(OW * OH);
    const fx = w / OW, fy = h / OH;
    for (let oy = 0; oy < OH; oy++) {
      const ya = y0 + oy * fy, iy0 = Math.floor(ya), iy1 = Math.max(iy0 + 1, Math.ceil(ya + fy));
      const a0 = Math.max(0, iy0), a1 = Math.min(H, iy1);
      for (let ox = 0; ox < OW; ox++) {
        const xa = x0 + ox * fx, ix0 = Math.floor(xa), ix1 = Math.max(ix0 + 1, Math.ceil(xa + fx));
        const b0 = Math.max(0, ix0), b1 = Math.min(W, ix1), o = oy * OW + ox;
        let s = 0, n = 0, st = 0;
        for (let y = a0; y < a1; y++) { const r = y * W; for (let x = b0; x < b1; x++) { s += data[r + x]; n++; if (satIn && satIn[r + x]) st = 1; } }
        val[o] = n ? s / n : 0; sat[o] = st;
        inside[o] = (ix0 >= 0 && iy0 >= 0 && ix1 <= W && iy1 <= H) ? 1 : 0;
      }
    }
    return { val, sat, inside };
  }
  function slotThumb(s, w) {
    const c = document.createElement('canvas'); c.width = w; c.height = Math.round(w * s.H / s.W);
    const ctx = c.getContext('2d');
    if (s.kind === 'raster') { ctx.drawImage(s.bmp, 0, 0, c.width, c.height); return c; }
    const b = boxSample(s.lin, 0, 0, s.W, s.H, c.width, c.height), p = percentile(b.val, null, 0.995) || 1;
    const img = ctx.createImageData(c.width, c.height);
    for (let i = 0; i < b.val.length; i++) {
      const g = Math.min(255, 255 * Math.sqrt(Math.max(0, b.val[i]) / p));
      img.data[4 * i] = img.data[4 * i + 1] = img.data[4 * i + 2] = g; img.data[4 * i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0); return c;
  }
  function slotMetaText(s) {
    if (s.meta) {
      const m = s.meta, et = m.exposureTime ? (m.exposureTime < 1 ? '1/' + Math.round(1 / m.exposureTime) : m.exposureTime) + ' s' : '';
      return `DNG ${m.model || ''} · ISO ${m.iso || '?'} · ${et}` + (m.opcodes ? ' · lens correction not applied' : '');
    }
    if (s.settings) {
      const t = s.settings, parts = [];
      if (t.exposureTime !== undefined) parts.push('exp ' + t.exposureTime);
      if (t.iso !== undefined) parts.push('ISO ' + t.iso);
      if (t.colorTemperature !== undefined) parts.push(t.colorTemperature + ' K');
      if (t.exposureMode) parts.push('exposure ' + t.exposureMode);
      return `browser camera${s.method === 'frame' ? ' (video frame)' : ''} · ${s.W}×${s.H}` + (parts.length ? ' · ' + parts.join(' · ') : '');
    }
    return '';
  }
  function renderSlotGroup(roles, boxId) {
    const box = $(boxId); box.innerHTML = '';
    for (const r of roles) {
      const s = slots[r.key], d = document.createElement('div'); d.className = 'slot' + (s && s.src === 'camera' ? ' cam' : '');
      d.innerHTML = `<b>${r.label}</b>`;
      if (s) {
        if (!s.thumb) s.thumb = slotThumb(s, 300);
        const c = document.createElement('canvas'); c.width = s.thumb.width; c.height = s.thumb.height;
        c.getContext('2d').drawImage(s.thumb, 0, 0); d.appendChild(c);
        const n = document.createElement('div'); n.className = 'name';
        n.textContent = s.name + ' · ' + new Date(s.time).toLocaleTimeString(); d.appendChild(n);
        const mt = slotMetaText(s);
        if (mt) { const m = document.createElement('div'); m.className = 'meta'; m.textContent = mt; d.appendChild(m); }
      } else {
        const n = document.createElement('div'); n.className = 'name'; n.textContent = 'empty'; d.appendChild(n);
      }
      for (const [txt, cap] of [['replace', false], ['camera', true]]) {
        const l = document.createElement('label'); l.className = 'small'; l.textContent = txt + ' ';
        const inp = document.createElement('input'); inp.type = 'file'; inp.accept = cap ? 'image/*' : 'image/*,.dng,image/x-adobe-dng';
        if (cap) inp.setAttribute('capture', 'environment');
        inp.addEventListener('change', () => { if (inp.files[0]) loadInto(r.key, inp.files[0]); });
        l.appendChild(inp); d.appendChild(l);
      }
      if (s) {
        const x = document.createElement('label'); x.className = 'small'; x.textContent = 'remove';
        x.addEventListener('click', () => { delete slots[r.key]; renderSlots(); onImagesChanged(); });
        d.appendChild(x);
      }
      box.appendChild(d);
    }
  }
  function renderSlots() { renderSlotGroup(ROLES, 'slots'); renderSlotGroup(REF_ROLES, 'refSlots'); checkConsistency(); }
  async function loadInto(key, file) {
    $('imgProg').textContent = (isDngFile(file) ? 'Decoding DNG ' : 'Loading ') + file.name + ' …'; await tick();
    try { slots[key] = await readSlot(file); } catch (e) { $('imgWarn').textContent = file.name + ': ' + e.message; $('imgProg').textContent = ''; return; }
    $('imgProg').textContent = '';
    renderSlots(); onImagesChanged();
  }
  async function loadGroup(list, keys, label) {
    const fl = [...list].sort((a, b) => (a.lastModified - b.lastModified) || a.name.localeCompare(b.name));
    const n = Math.min(keys.length, fl.length), errs = [];
    for (let i = 0; i < n; i++) {
      $('imgProg').textContent = `${isDngFile(fl[i]) ? 'Decoding DNG' : 'Loading'} ${fl[i].name} (${i + 1}/${n}) …`; await tick();
      try { slots[keys[i]] = await readSlot(fl[i]); } catch (e) { errs.push(fl[i].name + ': ' + e.message); }
    }
    $('imgProg').textContent = '';
    return errs;
  }
  async function onFiles(list) {
    const n = list.length;
    const errs = await loadGroup(list, ROLES.map(r => r.key));
    $('imgWarn').textContent = (n === 5 ? '' : `${n} photos selected, expected 5: the first ${Math.min(5, n)} were assigned. `) + errs.join(' ');
    renderSlots(); onImagesChanged();
  }
  async function onRefFiles(list) {
    const n = list.length;
    // 5 Dateien: Referenz-Dunkelbild + 4 Richtungen, sonst nur die Richtungen
    const keys = n >= 5 ? REF_ROLES.map(r => r.key) : REF_ROLES.filter(r => !r.optional).map(r => r.key);
    const errs = await loadGroup(list, keys);
    $('imgWarn').textContent = (n === 4 || n === 5 ? '' : `${n} reference photos selected, expected 4 (or 5 with dark frame). `) + errs.join(' ');
    renderSlots(); onImagesChanged();
  }
  function allLoaded() { return ROLES.every(r => slots[r.key]); }
  function refsLoaded() { return REF_ROLES.every(r => r.optional || slots[r.key]); }
  // Einstellungen innerhalb einer Serie vergleichen (Kamera-Schnappschuss oder DNG-Metadaten)
  function diffSlots(a, b) {
    const out = [];
    if (a.kind !== b.kind) out.push('DNG and JPG/PNG mixed');
    if (a.settings && b.settings && typeof OLTCamera !== 'undefined') {
      for (const d of OLTCamera.settingsChanged(a.settings, b.settings)) out.push(`${d.key} ${d.from} → ${d.to}`);
    }
    if (a.meta && b.meta) {
      for (const k of ['iso', 'exposureTime', 'fNumber']) {
        const x = a.meta[k], y = b.meta[k];
        if (x && y && Math.abs(x - y) > 0.02 * Math.max(Math.abs(x), Math.abs(y))) out.push(`${k} ${x} → ${y}`);
      }
    }
    return out;
  }
  function checkConsistency() {
    const msgs = [];
    for (const [roles, name] of [[ROLES, 'series'], [REF_ROLES, 'reference series']]) {
      const have = roles.filter(r => slots[r.key]);
      if (have.length < 2) continue;
      const base = slots[have[0].key];
      for (const r of have.slice(1)) {
        const d = diffSlots(base, slots[r.key]);
        if (d.length) msgs.push(`${name}: ${have[0].label} vs ${r.label}: ${d.join(', ')}`);
      }
    }
    // Referenz gegen Messung: Bildart muss gleich sein
    if (slots[45] && slots.r45 && slots[45].kind !== slots.r45.kind) msgs.push('Measurement and reference use different file types (DNG vs JPG): do not mix.');
    $('consWarn').textContent = msgs.length ? 'Inconsistent settings – ' + msgs.join(' · ') + '. Brightness differences between directions are then partly caused by the camera, not by the sample.' : '';
  }
  function onImagesChanged() {
    checkConsistency();
    if (!allLoaded()) return;
    const w = slots[45].W, h = slots[45].H;
    const bad = ALL_ROLES.filter(r => slots[r.key] && (slots[r.key].W !== w || slots[r.key].H !== h));
    $('imgWarn').textContent = bad.length ? `Different image sizes (${bad.map(r => r.label).join(', ')}): all images, including references, must be taken from the same position with the same settings.` : $('imgWarn').textContent;
    const saved = store.get('circle', null);
    if (!circle && saved && saved.w === w && saved.h === h) setCircle({ cx: saved.cx, cy: saved.cy, r: saved.r });
    buildPreview();
  }

  // ---------- Schale markieren ----------
  let prev = null, circle = null, r0 = null, pts = [], drag = null;
  function buildPreview() {
    const ref = slots[45], sc = Math.min(1, 900 / ref.W);
    const W = Math.round(ref.W * sc), H = Math.round(ref.H * sc);
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true }); const acc = new Float32Array(W * H);
    for (const a of OLT.ANGLES) {
      const s = slots[a];
      if (s.kind === 'linear') {
        const b = boxSample(s.lin, 0, 0, s.W, s.H, W, H);
        for (let i = 0; i < W * H; i++) acc[i] += b.val[i];
      } else {
        ctx.clearRect(0, 0, W, H); ctx.drawImage(s.bmp, 0, 0, W, H);
        const d = ctx.getImageData(0, 0, W, H).data; for (let i = 0; i < W * H; i++) acc[i] += LIN[d[4 * i + 1]];
      }
    }
    const p = percentile(acc, null, 0.995) || 1, img = ctx.createImageData(W, H);
    for (let i = 0; i < W * H; i++) { const g = Math.min(255, 255 * Math.sqrt(Math.max(0, acc[i]) / p)); img.data[4 * i] = img.data[4 * i + 1] = img.data[4 * i + 2] = g; img.data[4 * i + 3] = 255; }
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
    if (slots[45]) store.set('circle', { cx: c.cx, cy: c.cy, r: c.r, w: slots[45].W, h: slots[45].H });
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
      if (slots[45]) store.set('circle', { cx: circle.cx, cy: circle.cy, r: circle.r, w: slots[45].W, h: slots[45].H });
    });
    $('btnDishReset').addEventListener('click', () => { circle = null; pts = []; userMask = null; drawDish(); });
  }

  // ---------- Parameter ----------
  const FIELDS = ['pDish', 'pStickR', 'pLedH', 'pT1', 'pN1', 'pT2', 'pN2', 'pPitch', 'pHp', 'pRot', 'pReflRatio'];
  const CHECKS = ['pAutoRot', 'pSmooth', 'pSign', 'pUseRef', 'pAutoReflect', 'calApply', 'seqRef'];
  const CHECK_DEFAULT = { pAutoRot: true, pSmooth: true, pSign: false, pUseRef: true, pAutoReflect: true, calApply: false, seqRef: false };
  function applyPreset(name) {
    const p = PRESETS[name]; if (!p) return;
    $('pLedH').value = p.ledH; $('pT1').value = p.t1; $('pN1').value = p.n1; $('pT2').value = p.t2; $('pN2').value = p.n2;
  }
  function geomParams() {
    const layers = [{ t: +$('pT1').value, n: +$('pN1').value }];
    if (+$('pT2').value > 0) layers.push({ t: +$('pT2').value, n: +$('pN2').value });
    return { stickRadiusMm: +$('pStickR').value, ledHeightMm: +$('pLedH').value, layers, pitchMm: +$('pPitch').value };
  }
  function params() {
    const p = Object.assign(geomParams(), {
      dishDiameterMm: +$('pDish').value, highpassMm: Math.max(0, +$('pHp').value),
      autoRotation: $('pAutoRot').checked, rotationDeg: +$('pRot').value, mirror: +$('pMirror').value,
      smooth: $('pSmooth').checked, sign: $('pSign').checked ? -1 : 1,
      useReference: $('pUseRef').checked, autoReflect: $('pAutoReflect').checked, reflectRatio: +$('pReflRatio').value || 2,
    });
    const cal = store.get('calib', null);
    if ($('calApply').checked && cal) {
      const ns = $('calNSample').value;
      p.calib = { k: cal.k, nRef: cal.nRef };
      if (ns) p.calib.nSample = +ns;
    }
    return p;
  }
  function saveParams() {
    const o = { preset: $('preset').value, res: $('res').value, mirror: $('pMirror').value, calNSample: $('calNSample').value };
    for (const f of FIELDS) o[f] = $(f).value;
    for (const c of CHECKS) o[c] = $(c).checked;
    store.set('params', o);
  }
  function restoreParams() {
    const o = store.get('params', null); if (!o) return;
    for (const f of FIELDS) if (o[f] !== undefined) $(f).value = o[f];
    if (o.preset) $('preset').value = o.preset; if (o.res) $('res').value = o.res;
    if (o.mirror) $('pMirror').value = o.mirror;
    if (o.calNSample !== undefined) $('calNSample').value = o.calNSample;
    for (const c of CHECKS) $(c).checked = o[c] === undefined ? CHECK_DEFAULT[c] : !!o[c];
  }

  // ---------- Auswertung ----------
  let result = null, userMask = null;
  function prepare(S) {
    const side = 2 * circle.r * 1.04, sx = circle.cx - side / 2, sy = circle.cy - side / 2, S2 = 2 * S;
    let ctx = null;
    const out = { W: S, H: S, cx: S / 2, cy: S / 2, rPx: circle.r * S / side, img: {}, sat: new Uint8Array(S * S), inImage: new Uint8Array(S * S) };
    const useRef = $('pUseRef').checked && refsLoaded();
    const roles = ROLES.concat(useRef ? REF_ROLES.filter(r => slots[r.key]) : []);
    if (useRef) { out.ref = {}; out.refSat = new Uint8Array(S * S); }
    for (const r of roles) {
      const s = slots[r.key], isRef = String(r.key).startsWith('r'), isDark = r.key === 'dark' || r.key === 'rdark';
      let o, satA = null, insA = null;
      if (s.kind === 'linear') {
        const b = boxSample(s.lin, sx, sy, side, side, S, S); o = b.val; satA = b.sat; insA = b.inside;
      } else {
        if (!ctx) {
          const c = document.createElement('canvas'); c.width = c.height = S2;
          ctx = c.getContext('2d', { willReadFrequently: true }); ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
        }
        ctx.clearRect(0, 0, S2, S2);
        ctx.drawImage(s.bmp, sx, sy, side, side, 0, 0, S2, S2);
        const d = ctx.getImageData(0, 0, S2, S2).data; o = new Float32Array(S * S); satA = new Uint8Array(S * S); insA = new Uint8Array(S * S);
        for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
          let sum = 0, sat = 0, inside = 1;
          for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
            const j = ((2 * y + dy) * S2 + 2 * x + dx) * 4;
            sum += LIN[d[j + 1]]; if (d[j + 1] >= 250) sat = 1; if (d[j + 3] < 250) inside = 0;
          }
          const i = y * S + x; o[i] = sum / 4; satA[i] = sat; insA[i] = inside;
        }
      }
      if (!isDark) {
        const tgt = isRef ? out.refSat : out.sat;
        for (let i = 0; i < S * S; i++) if (satA[i]) tgt[i] = 1;
      }
      if (r.key === 45) out.inImage = insA;
      if (r.key === 'dark') out.dark = o;
      else if (r.key === 'rdark') out.refDark = o;
      else if (isRef) out.ref[+String(r.key).slice(1)] = o;
      else out.img[r.key] = o;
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
      const p = params();
      result = await OLT.run(input, p, t => { $('progress').textContent = t + ' …'; });
      result.timeS = (performance.now() - t0) / 1000;
      if (calCircle && calCircle.W !== result.W) { calCircle = null; calPts = []; }
      $('progress').textContent = `done in ${result.timeS.toFixed(1)} s` +
        ($('pUseRef').checked && !refsLoaded() && REF_ROLES.some(r => slots[r.key]) ? ' · reference images incomplete: not used' : '');
      showResult(); update3d(); checkCalib();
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
      legend = result.zUnit
        ? `Height in ${result.zUnit} (calibrated, offset arbitrary): purple ≈ ${lo.toFixed(1)}, yellow ≈ ${hi.toFixed(1)} ${result.zUnit} (1–99.5 % range)` +
          (result.params.highpassMm > 0 ? ` · high-pass ${result.params.highpassMm} mm active: large-scale height removed` : '') + '.'
        : 'Pseudo-height, relative (no units): purple = low, yellow = high.';
    } else if (view === 'dir') {
      const m = new Float32Array(W * H); for (let i = 0; i < W * H; i++) m[i] = Math.hypot(result.gx[i], result.gy[i]);
      const p = percentile(m, crop, 0.99) || 1;
      for (let i = 0; i < W * H; i++) {
        const a = (Math.atan2(result.gy[i], result.gx[i]) / Math.PI * 180 + 360) % 360;
        put(i, crop[i] ? hsv(a, 1, Math.min(1, m[i] / p)) : [0, 0, 0]);
      }
      legend = 'Colour = uphill direction (in the image): red → right, yellow-green → down, cyan → left, purple → up. Brightness = steepness' +
        (result.zUnit ? ` (calibrated; 99 % of slopes below ${p.toFixed(3)}).` : ' (relative).');
    } else if (view === 'mag') {
      const p = percentile(result.mag, crop, 0.995) || 1;
      for (let i = 0; i < W * H; i++) { const g = crop[i] ? Math.min(255, 255 * result.mag[i] / p) : 0; put(i, [g, g, g]); }
      legend = 'Magnitude √(d₁² + d₂²): contours independent of the illumination direction.';
    } else if (view === 'd1' || view === 'd2') {
      const d = result[view], ad = new Float32Array(W * H); for (let i = 0; i < W * H; i++) ad[i] = Math.abs(d[i]);
      const s = percentile(ad, crop, 0.99) || 0.1;
      for (let i = 0; i < W * H; i++) put(i, crop[i] ? diverging(d[i] / s) : [0, 0, 0]);
      legend = `Normalised difference ${view === 'd1' ? '45°−225°' : '135°−315°'}: red = brighter with the first stick, blue = with the second (scale ±${s.toFixed(2)}).`;
    } else if (view === 'refl') {
      const p = percentile(result.mag, crop, 0.995) || 1, rf = result.reflect, ho = result.holes;
      for (let i = 0; i < W * H; i++) {
        if (!crop[i]) { put(i, [0, 0, 0]); continue; }
        const g = Math.min(200, 200 * result.mag[i] / p);
        if (rf && rf[i]) put(i, [230, 40, 200]); else if (ho && ho[i]) put(i, [240, 160, 40]); else put(i, [g, g, g]);
      }
      legend = 'Masks on the magnitude image: magenta = automatically detected LED reflections, orange = other masked/filled pixels (glints, saturation, photo edge, painted mask). Masked areas are filled from their surroundings.' +
        (rf ? '' : ' Reflection mask is switched off.');
    } else {
      const a = +view.slice(1), I = result.I[a], p = percentile(I, null, 0.995) || 1;
      for (let i = 0; i < W * H; i++) { const g = Math.min(255, 255 * Math.sqrt(Math.max(0, I[i]) / p)); put(i, [g, g, g]); }
      legend = `Single image ${a}° (dark frame subtracted${result.usedReference ? ', divided by reference' : ''}, before shift correction), square-root scale.`;
    }
    if (userMask) for (let i = 0; i < W * H; i++) if (userMask[i]) { px[4 * i] = (px[4 * i] + 230) / 2; px[4 * i + 1] = px[4 * i + 1] / 2; px[4 * i + 2] = (px[4 * i + 2] + 230) / 2; }
    ctx.putImageData(img, 0, 0);
    drawCalOverlay(ctx);
    const r = result.rotation, st = result.stats, sm = result.shiftMm.flat();
    $('resInfo').textContent = `Image rotation ${r.rotationDeg.toFixed(1)}° (mirroring ${r.mirror > 0 ? '+1' : '−1'}` +
      (r.rms !== null ? `, residual ${r.rms.toFixed(1)}°` : ', manual') + `) · shift ${Math.min(...sm).toFixed(2)}–${Math.max(...sm).toFixed(2)} mm · ` +
      `saturated ${st.satPct.toFixed(1)} % · glint ${st.glintPct.toFixed(1)} % · reflections ${(st.reflectPct || 0).toFixed(1)} % · filled ${st.filledPct.toFixed(1)} % · ` +
      `reference images ${result.usedReference ? 'used' : 'not used'}` + (result.zUnit ? ` · calibrated (factor ${result.calibFactor.toPrecision(4)})` : ' · uncalibrated') +
      ` · ${W}×${H} px, ${result.pxPerMm.toFixed(1)} px/mm · ${result.timeS ? result.timeS.toFixed(1) + ' s' : ''}`;
    $('legend').textContent = legend;
    $('hint3d').textContent = result.zUnit
      ? `Height in ${result.zUnit} (calibrated, see section 7; offset arbitrary). The vertical exaggeration of the 3D view is arbitrary.`
      : 'Height without units (relative shape, uncalibrated). The sign is an assumption: use “Invert sign” if needed.';
  }
  function bindResCanvas() {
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
    cv.addEventListener('pointerdown', e => {
      if (!result) return;
      if ($('calMark').checked) { calTap(canvasPos(cv, e)); return; }
      if (!$('brush').checked) return; down = true; cv.setPointerCapture(e.pointerId); paint(e);
    });
    cv.addEventListener('pointermove', e => { if (down) paint(e); });
    cv.addEventListener('pointerup', () => {
      if (down) { down = false; $('progress').textContent = 'Mask changed: press “Analyse” to apply it.'; }
    });
    $('brush').addEventListener('change', () => { if ($('brush').checked) $('calMark').checked = false; });
    $('calMark').addEventListener('change', () => { if ($('calMark').checked) { $('brush').checked = false; calPts = []; $('calOut').textContent = 'Tap three points on the lens rim in the result image.'; } });
  }

  // ---------- Kalibrierung ----------
  let calCircle = null, calPts = [], lastFit = null;
  function drawCalOverlay(ctx) {
    const lw = Math.max(1.5, result.W / 350); ctx.lineWidth = lw;
    if (calCircle) {
      ctx.strokeStyle = '#ff4fd8'; ctx.beginPath(); ctx.arc(calCircle.cx, calCircle.cy, calCircle.r, 0, 2 * Math.PI); ctx.stroke();
      ctx.setLineDash([4, 4]); ctx.beginPath(); ctx.arc(calCircle.cx, calCircle.cy, calCircle.r * 0.9, 0, 2 * Math.PI); ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.fillStyle = '#ff4fd8';
    for (const q of calPts) { ctx.beginPath(); ctx.arc(q[0], q[1], lw * 3, 0, 2 * Math.PI); ctx.fill(); }
  }
  function calTap(p) {
    calPts.push(p);
    if (calPts.length === 3) {
      const c = OLT.circleFrom3(...calPts); calPts = [];
      if (c) {
        calCircle = { cx: c.cx, cy: c.cy, r: c.r, W: result.W };
        $('calOut').textContent = `Lens marked: Ø ${(2 * c.r / result.pxPerMm).toFixed(2)} mm (${(2 * c.r).toFixed(0)} px). Press “Fit”.`;
        if (2 * c.r < 30) $('calOut').textContent += ' Warning: below ~30 px the fit is biased by sampling; use resolution 1024 or a larger lens.';
      }
    }
    showResult();
  }
  function calFit() {
    if (!result) { $('calOut').textContent = 'Run an analysis of the calibration object first.'; return; }
    if (!calCircle) { $('calOut').textContent = 'Mark the lens first (tick “Mark lens”, three taps on the rim).'; return; }
    const R = +$('calR').value, n = +$('calN').value;
    const capR = calCircle.r / result.pxPerMm;
    if (!(R > 0)) { $('calOut').textContent = 'Enter the radius of curvature R.'; return; }
    if (capR >= R) { $('calOut').textContent = `Marked radius ${capR.toFixed(2)} mm is not smaller than R = ${R} mm: impossible for a spherical cap.`; return; }
    try {
      const f = OLT.calibrateSphere(result, { cx: calCircle.cx, cy: calCircle.cy, rPx: calCircle.r, radiusMm: R, convex: $('calConvex').value === '1', nRef: n });
      lastFit = Object.assign({}, f, { res: result.W, smooth: result.params.smooth, usedReference: !!result.usedReference, highpassMm: result.params.highpassMm, setup: geomParams() });
      $('calOut').innerHTML = `k = <b>${f.k.toPrecision(4)}</b> (x: ${f.kx.toPrecision(4)}, y: ${f.ky.toPrecision(4)}) · R² = ${f.r2.toFixed(3)} · RMS ${f.rms.toPrecision(3)} · ` +
        `max. true slope ${f.slopeMax.toFixed(3)} · ${f.n} px · lens Ø ${(2 * f.capRadiusMm).toFixed(2)} mm` +
        (Math.abs(f.kx - f.ky) > 0.15 * Math.abs(f.k) ? ' · <span class="warn">kx and ky differ by more than 15 %: direction-dependent response, treat with caution</span>' : '') +
        (f.r2 < 0.8 ? ' · <span class="warn">poor fit (R² &lt; 0.8)</span>' : '') +
        (result.usedReference ? '' : ' · without reference images large lenses are partly removed by the background estimate');
      const rows = f.linearity.filter(b => b.n > 0);
      $('calTable').innerHTML = '<tr><th>true slope</th><th>measured × k</th><th>pixels</th></tr>' +
        rows.map(b => `<tr><td>${b.trueSlope.toFixed(4)}</td><td>${(b.measured * f.k).toFixed(4)}</td><td>${b.n}</td></tr>`).join('');
    } catch (e) { $('calOut').textContent = 'Fit failed: ' + e.message; console.error(e); }
  }
  function calSave() {
    if (!lastFit) { $('calOut').textContent = 'Fit first.'; return; }
    const rec = {
      k: lastFit.k, kx: lastFit.kx, ky: lastFit.ky, r2: lastFit.r2, nRef: lastFit.nRef, radiusMm: lastFit.radiusMm, capRadiusMm: lastFit.capRadiusMm,
      date: new Date().toISOString(), res: lastFit.res, smooth: lastFit.smooth, usedReference: lastFit.usedReference, highpassMm: lastFit.highpassMm, setup: lastFit.setup,
    };
    store.set('calib', rec); renderCalSaved(); checkCalib();
  }
  function calClear() { store.del('calib'); $('calApply').checked = false; renderCalSaved(); checkCalib(); saveParams(); }
  function renderCalSaved() {
    const c = store.get('calib', null);
    $('calSaved').textContent = c ? `Saved calibration: k = ${(+c.k).toPrecision(4)}, lens n = ${c.nRef}, R = ${c.radiusMm} mm, R² = ${(+c.r2).toFixed(3)}, ${c.res} px, smoothing ${c.smooth ? 'on' : 'off'}, reference images ${c.usedReference ? 'yes' : 'no'}, ${new Date(c.date).toLocaleString()}.` : 'No calibration saved: heights are relative without units.';
  }
  // Warnung, wenn die aktuellen Einstellungen von denen der Kalibrierung abweichen
  function checkCalib() {
    const c = store.get('calib', null), w = [];
    if (c && $('calApply').checked) {
      const g = geomParams();
      if (+$('res').value !== c.res) w.push(`resolution ${$('res').value} vs ${c.res}`);
      if ($('pSmooth').checked !== c.smooth) w.push('smoothing differs');
      if (c.setup) {
        if (Math.abs(g.ledHeightMm - c.setup.ledHeightMm) > 1e-6) w.push(`LED height ${g.ledHeightMm} vs ${c.setup.ledHeightMm} mm`);
        if (Math.abs(g.stickRadiusMm - c.setup.stickRadiusMm) > 1e-6) w.push(`stick distance ${g.stickRadiusMm} vs ${c.setup.stickRadiusMm} mm`);
        if (JSON.stringify(g.layers) !== JSON.stringify(c.setup.layers)) w.push('layer geometry differs');
      }
      const willRef = $('pUseRef').checked && refsLoaded();
      if (willRef !== !!c.usedReference) w.push(`reference images ${willRef ? 'used now' : 'not used now'} but ${c.usedReference ? 'used' : 'not used'} for the calibration`);
    }
    $('calWarn').textContent = w.length ? 'Settings differ from the calibration: ' + w.join('; ') + '. The calibration factor may not be valid.' : '';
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
  function fileRec(r) {
    const s = slots[r.key]; if (!s) return null;
    const o = { role: String(r.key), file: s.name, time: s.time, source: s.src, size_px: [s.H, s.W] };
    if (s.meta) o.dng = { make: s.meta.make, model: s.meta.model, iso: s.meta.iso, exposureTime: s.meta.exposureTime, fNumber: s.meta.fNumber, cfa: s.meta.cfaPattern, lens_correction_applied: false, bin: s.meta.bin };
    if (s.settings) o.camera_settings = s.settings;
    return o;
  }
  function bindExport() {
    $('btnPng').addEventListener('click', () => { if (result) $('resCanvas').toBlob(b => download(b, `olt_${$('view').value}_${stamp()}.png`)); });
    $('btnNpy').addEventListener('click', () => {
      if (!result) return;
      const s = stamp();
      download(npyBlob(result.z, result.W, result.H), `olt_height_${s}.npy`);
      const meta = {
        tool: 'Oblique-Light Topography (OLT) web app',
        created: new Date().toISOString(),
        note: result.zUnit ? `height in ${result.zUnit} (calibrated, offset arbitrary); NaN = outside` : 'pseudo-height, relative, no units; NaN = outside',
        z_unit: result.zUnit, size_px: [result.H, result.W], px_per_mm: result.pxPerMm, image_rotation: result.rotation,
        shift_mm: result.shiftMm, statistics: result.stats, parameters: result.params,
        used_reference: !!result.usedReference, calibration_factor: result.calibFactor,
        calibration: result.params.calib ? Object.assign({ applied: result.params.calib }, { saved: store.get('calib', null) }) : null,
        dish_px_original: circle, files: ALL_ROLES.map(fileRec).filter(Boolean),
      };
      setTimeout(() => download(new Blob([JSON.stringify(meta, null, 2)], { type: 'application/json' }), `olt_height_${s}.json`), 400);
    });
  }

  // ---------- Start ----------
  function init() {
    // vom ESP32 (oder einem lokalen Testserver) geladen: dessen Adresse; sonst Standard-IP des ESP32
    const def = location.protocol === 'http:' ? location.origin : 'http://192.168.4.1';
    $('espAddr').value = store.get('espAddr', def);
    ESP.base = $('espAddr').value.trim().replace(/\/+$/, '');
    $('btnConnect').addEventListener('click', () => connect(false));
    for (const b of $('stickBtns').querySelectorAll('button')) b.addEventListener('click', () => send([b.dataset.cmd]));
    $('bright').addEventListener('input', () => { $('brightVal').textContent = $('bright').value; });
    $('btnApplyLight').addEventListener('click', () => send(lightCmds()));
    $('btnSeqStart').addEventListener('click', seqStart);
    $('btnSeqNext').addEventListener('click', seqNext);
    $('btnSeqPrev').addEventListener('click', seqPrev);
    $('btnSeqStop').addEventListener('click', () => seqStop(false));
    $('seqAuto').addEventListener('change', scheduleAuto);
    $('seqRef').addEventListener('change', () => { renderSteps(); saveParams(); });
    $('files').addEventListener('change', e => onFiles(e.target.files));
    $('refFiles').addEventListener('change', e => onRefFiles(e.target.files));
    $('preset').addEventListener('change', () => { applyPreset($('preset').value); saveParams(); checkCalib(); });
    for (const f of FIELDS) $(f).addEventListener('change', () => { if (!['pDish', 'pHp', 'pRot', 'pReflRatio'].includes(f)) $('preset').value = 'custom'; saveParams(); checkCalib(); });
    for (const c of ['pAutoRot', 'pSmooth', 'pSign', 'pUseRef', 'pAutoReflect']) $(c).addEventListener('change', () => { saveParams(); checkCalib(); });
    $('res').addEventListener('change', () => { saveParams(); checkCalib(); });
    $('btnRun').addEventListener('click', runAnalysis);
    $('view').addEventListener('change', showResult);
    $('btnMaskClear').addEventListener('click', () => { userMask = null; showResult(); $('progress').textContent = 'Mask cleared: press “Analyse” to recompute.'; });
    $('ex').addEventListener('input', () => { $('exVal').textContent = (+$('ex').value).toFixed(2); if (viewer) viewer.setExaggeration(+$('ex').value); });
    window.addEventListener('resize', () => { if (viewer) viewer.render(); });
    // Kamera
    const cs = camSupportText(); $('camSupport').textContent = cs.text;
    for (const id of ['btnCamOpen', 'btnCamClose', 'btnCamLock', 'btnCamShot', 'seqCam']) $(id).disabled = !cs.ok;
    $('btnCamOpen').addEventListener('click', camOpenClick);
    $('btnCamClose').addEventListener('click', camCloseClick);
    $('btnCamLock').addEventListener('click', camLockClick);
    $('btnCamShot').addEventListener('click', camShotClick);
    renderCamTargets();
    // Kalibrierung
    $('btnCalFit').addEventListener('click', calFit);
    $('btnCalSave').addEventListener('click', calSave);
    $('btnCalClear').addEventListener('click', calClear);
    $('calApply').addEventListener('change', () => {
      if ($('calApply').checked && !store.get('calib', null)) { $('calApply').checked = false; $('calWarn').textContent = 'No calibration saved yet.'; return; }
      saveParams(); checkCalib(); if (result && allLoaded() && circle) runAnalysis();
    });
    $('calNSample').addEventListener('change', () => { saveParams(); if (result && $('calApply').checked && allLoaded() && circle) runAnalysis(); });
    restoreParams(); if ($('preset').value !== 'custom') applyPreset($('preset').value);
    if ($('calApply').checked && !store.get('calib', null)) $('calApply').checked = false;
    bindDish(); bindResCanvas(); bindExport(); renderSteps(); renderSlots(); renderCalSaved(); checkCalib();
    connect(true);
  }
  init();
})();
