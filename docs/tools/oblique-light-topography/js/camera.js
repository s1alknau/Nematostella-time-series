/* Kamera im Browser fuer die Web-App (Oblique-Light Topography).
 *
 * Was Browser wirklich koennen (Stand Ende 2026, teils ungetestet):
 *   - getUserMedia nur in sicherem Kontext: HTTPS oder http://localhost.
 *     http://192.168.4.1 (ESP32) ist gesperrt. Chrome Android: Flag
 *     chrome://flags/#unsafely-treat-insecure-origin-as-secure mit
 *     "http://192.168.4.1" kann das erlauben (UNGETESTET).
 *   - Chrome Android: je nach Geraet/Treiber exposureMode, exposureTime,
 *     exposureCompensation, iso, whiteBalanceMode, colorTemperature,
 *     focusMode, focusDistance, zoom, torch; ImageCapture.takePhoto liefert
 *     ein JPEG in (fast) voller Sensoraufloesung. Viele Geraete melden nur
 *     einen Teil der Regler oder ignorieren gesetzte Werte.
 *   - iOS Safari / Firefox: kaum Regler (meist nur zoom/torch, oft nichts),
 *     kein ImageCapture -> nur Videobild (Aufloesung des Streams).
 *   - Kein RAW/DNG ueber den Browser; Ergebnis ist immer verarbeitet (sRGB,
 *     ggf. Rauschfilter/Schaerfung/HDR des Herstellers).
 *   - Ob Belichtung/Weissabgleich wirklich fest bleiben, ist nur ueber
 *     getSettings() je Aufnahme pruefbar (settingsChanged).
 * Nur im Browser nutzbar; laedt in Node ohne Fehler (kein DOM-Zugriff beim Laden).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OLTCamera = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const CONTROLS = ['exposureMode', 'exposureTime', 'exposureCompensation', 'iso',
    'whiteBalanceMode', 'colorTemperature', 'focusMode', 'focusDistance', 'zoom', 'torch'];
  // fuer den Konsistenzvergleich zwischen Aufnahmen
  const COMPARE = ['exposureMode', 'exposureTime', 'exposureCompensation', 'iso',
    'whiteBalanceMode', 'colorTemperature', 'focusMode', 'focusDistance', 'zoom', 'torch',
    'width', 'height', 'deviceId'];

  let stream = null, track = null, video = null, imageCapture = null;

  function g() { return typeof globalThis !== 'undefined' ? globalThis : (typeof self !== 'undefined' ? self : {}); }

  function isSupported() {
    const G = g();
    if (typeof G.navigator === 'undefined' || typeof G.document === 'undefined') {
      return { ok: false, reason: 'no browser' };
    }
    if (G.isSecureContext === false) {
      return { ok: false, reason: 'insecure context (camera needs HTTPS or localhost)' };
    }
    if (!G.navigator.mediaDevices || !G.navigator.mediaDevices.getUserMedia) {
      return { ok: false, reason: 'getUserMedia not available' };
    }
    return { ok: true, reason: '' };
  }

  async function listDevices() {
    const G = g();
    if (!G.navigator || !G.navigator.mediaDevices || !G.navigator.mediaDevices.enumerateDevices) return [];
    const all = await G.navigator.mediaDevices.enumerateDevices();
    // Labels erst nach erteilter Freigabe gefuellt
    return all.filter(d => d.kind === 'videoinput').map((d, i) => ({
      deviceId: d.deviceId, label: d.label || ('Camera ' + (i + 1)), groupId: d.groupId,
    }));
  }

  async function open(videoEl, opts) {
    opts = opts || {};
    const sup = isSupported();
    if (!sup.ok) throw new Error(sup.reason);
    close();
    const G = g();
    const v = {
      width: { ideal: opts.width || 4096 },
      height: { ideal: opts.height || 3072 },
    };
    if (opts.deviceId) v.deviceId = { exact: opts.deviceId };
    else v.facingMode = { ideal: opts.facingMode || 'environment' };
    stream = await G.navigator.mediaDevices.getUserMedia({ video: v, audio: false });
    track = stream.getVideoTracks()[0];
    video = videoEl || null;
    if (video) {
      video.srcObject = stream;
      video.muted = true;
      video.setAttribute('playsinline', '');
      try { await video.play(); } catch (e) { /* Autoplay-Sperre: Video bleibt stehen */ }
    }
    imageCapture = (typeof G.ImageCapture === 'function') ? new G.ImageCapture(track) : null;
    const s = track.getSettings ? track.getSettings() : {};
    return { label: track.label, width: s.width, height: s.height, deviceId: s.deviceId, imageCapture: !!imageCapture };
  }

  function requireTrack() { if (!track) throw new Error('camera not open'); }

  async function capabilities() {
    requireTrack();
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    const cur = track.getSettings ? track.getSettings() : {};
    const out = { controls: {}, photo: null, stream: { width: cur.width, height: cur.height } };
    for (const k of CONTROLS) {
      const c = caps[k];
      if (c === undefined) continue;
      if (Array.isArray(c)) out.controls[k] = { type: 'modes', modes: c.slice(), current: cur[k] };
      else if (typeof c === 'boolean') out.controls[k] = { type: 'bool', current: !!cur[k] };
      else if (c && typeof c === 'object' && 'max' in c) {
        if (c.max === c.min && c.max === 0) continue;        // gemeldet, aber nicht einstellbar
        out.controls[k] = { type: 'range', min: c.min, max: c.max, step: c.step || 0, current: cur[k] };
      }
    }
    if (caps.width && caps.height) out.stream.max = { width: caps.width.max, height: caps.height.max };
    if (imageCapture && imageCapture.getPhotoCapabilities) {
      try {
        const pc = await imageCapture.getPhotoCapabilities();
        out.photo = {
          imageWidth: pc.imageWidth ? { min: pc.imageWidth.min, max: pc.imageWidth.max, step: pc.imageWidth.step } : null,
          imageHeight: pc.imageHeight ? { min: pc.imageHeight.min, max: pc.imageHeight.max, step: pc.imageHeight.step } : null,
          fillLightMode: pc.fillLightMode || [],
          redEyeReduction: pc.redEyeReduction,
        };
      } catch (e) { out.photo = null; }
    }
    return out;
  }

  // Jeden Regler einzeln setzen, damit ein nicht unterstuetzter die anderen nicht blockiert
  async function apply(settings) {
    requireTrack();
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    const applied = {}, failed = {};
    // Modi zuerst (z. B. exposureMode manual vor exposureTime)
    const keys = Object.keys(settings).sort((a, b) => (/Mode$/.test(b) ? 1 : 0) - (/Mode$/.test(a) ? 1 : 0));
    for (const k of keys) {
      if (caps[k] === undefined) { failed[k] = 'not supported'; continue; }
      try {
        await track.applyConstraints({ advanced: [{ [k]: settings[k] }] });
        const now = track.getSettings()[k];
        applied[k] = now;
        if (typeof settings[k] === 'number' && typeof now === 'number' &&
          Math.abs(now - settings[k]) > Math.max(1e-6, Math.abs(settings[k]) * 0.05)) {
          failed[k] = 'set ' + settings[k] + ', camera reports ' + now;
        } else if (typeof settings[k] !== 'number' && now !== undefined && now !== settings[k]) {
          failed[k] = 'set ' + settings[k] + ', camera reports ' + now;
        }
      } catch (e) {
        failed[k] = e && e.message ? e.message : String(e);
      }
    }
    return { applied, failed };
  }

  // Belichtung, Weissabgleich, Fokus auf die AKTUELLEN Werte festsetzen
  async function lock() {
    requireTrack();
    const caps = track.getCapabilities ? track.getCapabilities() : {};
    const cur = track.getSettings ? track.getSettings() : {};
    const locked = [], notLocked = [];
    const groups = [
      ['exposureMode', ['exposureTime', 'iso']],
      ['whiteBalanceMode', ['colorTemperature']],
      ['focusMode', ['focusDistance']],
    ];
    for (const [mode, vals] of groups) {
      const modes = caps[mode];
      if (!Array.isArray(modes) || modes.indexOf('manual') < 0) { notLocked.push(mode); continue; }
      const set = { [mode]: 'manual' };
      for (const v of vals) if (caps[v] !== undefined && typeof cur[v] === 'number') set[v] = cur[v];
      const r = await apply(set);
      if (r.failed[mode]) notLocked.push(mode); else locked.push(mode);
    }
    return { locked, notLocked, settings: track.getSettings() };
  }

  function snapshot() {
    const s = track && track.getSettings ? track.getSettings() : {};
    const o = {};
    for (const k of COMPARE) if (s[k] !== undefined) o[k] = s[k];
    return o;
  }

  async function capture() {
    requireTrack();
    const G = g();
    const settings = snapshot();
    const time = Date.now();
    if (imageCapture && imageCapture.takePhoto) {
      try {
        let opt = {};
        try {
          const pc = await imageCapture.getPhotoCapabilities();
          if (pc.imageWidth && pc.imageHeight) opt = { imageWidth: pc.imageWidth.max, imageHeight: pc.imageHeight.max };
        } catch (e) { /* ohne Optionen */ }
        const blob = await imageCapture.takePhoto(opt);
        let width = 0, height = 0;
        if (typeof G.createImageBitmap === 'function') {
          const bm = await G.createImageBitmap(blob);
          width = bm.width; height = bm.height;
          if (bm.close) bm.close();
        }
        return { blob, width, height, method: 'takePhoto', settings, time };
      } catch (e) { /* Rueckfall auf Videobild */ }
    }
    if (!video || !video.videoWidth) throw new Error('no video frame available');
    const c = G.document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext('2d').drawImage(video, 0, 0);
    const blob = await new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('toBlob failed')), 'image/png'));
    return { blob, width: c.width, height: c.height, method: 'frame', settings, time };
  }

  // Unterschiede zwischen zwei Einstellungs-Schnappschuessen (fuer Warnungen)
  function settingsChanged(a, b, relTol) {
    relTol = relTol === undefined ? 0.02 : relTol;
    const diffs = [];
    a = a || {}; b = b || {};
    for (const k of COMPARE) {
      const x = a[k], y = b[k];
      if (x === undefined && y === undefined) continue;
      if (typeof x === 'number' && typeof y === 'number') {
        if (Math.abs(x - y) > relTol * Math.max(Math.abs(x), Math.abs(y), 1e-9)) diffs.push({ key: k, from: x, to: y });
      } else if (x !== y) diffs.push({ key: k, from: x, to: y });
    }
    return diffs;
  }

  function close() {
    if (stream) stream.getTracks().forEach(t => t.stop());
    if (video) { try { video.srcObject = null; } catch (e) { /* egal */ } }
    stream = null; track = null; imageCapture = null; video = null;
  }

  function isOpen() { return !!track && track.readyState === 'live'; }

  return { isSupported, listDevices, open, capabilities, apply, lock, capture, settingsChanged, close, isOpen, CONTROLS };
});
