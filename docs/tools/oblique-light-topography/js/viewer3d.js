/*
  Drehbare 3D-Oberflaeche (WebGL 1, ohne Bibliotheken).
  Ziehen = drehen, Mausrad/Zwei-Finger = zoomen. Hoehe relativ (0..1), ueberhoeht.
*/
(function (root) {
  'use strict';
  const VS = `attribute vec3 pos; attribute vec3 nrm; attribute vec3 col;
    uniform mat4 mvp; varying vec3 vN; varying vec3 vC;
    void main(){ vN = nrm; vC = col; gl_Position = mvp * vec4(pos, 1.0); }`;
  const FS = `precision mediump float; varying vec3 vN; varying vec3 vC;
    void main(){ vec3 l = normalize(vec3(0.4, 0.5, 1.0));
      float d = abs(dot(normalize(vN), l)); gl_FragColor = vec4(vC * (0.35 + 0.65 * d), 1.0); }`;

  function mat4mul(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      let s = 0; for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k]; o[c * 4 + r] = s;
    }
    return o;
  }
  function perspective(fovy, asp, n, f) {
    const t = 1 / Math.tan(fovy / 2), o = new Float32Array(16);
    o[0] = t / asp; o[5] = t; o[10] = (f + n) / (n - f); o[11] = -1; o[14] = 2 * f * n / (n - f); return o;
  }
  function lookAt(e, c, u) {
    const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const nrm = a => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
    const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const z = nrm(sub(e, c)), x = nrm(cr(u, z)), y = cr(z, x);
    return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, e), -dot(y, e), -dot(z, e), 1]);
  }

  class Surface3D {
    constructor(canvas, colormap) {
      this.cv = canvas; this.cmap = colormap;
      this.gl = canvas.getContext('webgl', { antialias: true });
      if (!this.gl) throw new Error('WebGL not available');
      const gl = this.gl;
      const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
      this.pg = gl.createProgram();
      gl.attachShader(this.pg, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(this.pg, sh(gl.FRAGMENT_SHADER, FS));
      gl.linkProgram(this.pg);
      this.buf = { pos: gl.createBuffer(), nrm: gl.createBuffer(), col: gl.createBuffer(), idx: gl.createBuffer() };
      this.yaw = -0.6; this.pitch = 0.75; this.dist = 2.2; this.ex = 0.15; this.n = 0;
      this._bind();
    }
    _bind() {
      const ptrs = new Map(); let pinch = 0;
      this.cv.style.touchAction = 'none';
      this.cv.addEventListener('pointerdown', e => { ptrs.set(e.pointerId, [e.clientX, e.clientY]); this.cv.setPointerCapture(e.pointerId); });
      this.cv.addEventListener('pointermove', e => {
        if (!ptrs.has(e.pointerId)) return;
        const p = ptrs.get(e.pointerId);
        if (ptrs.size === 1) {
          this.yaw -= (e.clientX - p[0]) * 0.008;
          this.pitch = Math.min(1.55, Math.max(0.05, this.pitch + (e.clientY - p[1]) * 0.008));
        }
        ptrs.set(e.pointerId, [e.clientX, e.clientY]);
        if (ptrs.size === 2) {
          const [a, b] = [...ptrs.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]);
          if (pinch) this.dist = Math.min(8, Math.max(0.6, this.dist * pinch / d));
          pinch = d;
        }
        this.render();
      });
      const up = e => { ptrs.delete(e.pointerId); pinch = 0; };
      this.cv.addEventListener('pointerup', up); this.cv.addEventListener('pointercancel', up);
      this.cv.addEventListener('wheel', e => {
        e.preventDefault(); this.dist = Math.min(8, Math.max(0.6, this.dist * Math.exp(e.deltaY * 0.001))); this.render();
      }, { passive: false });
    }
    // z: Float32Array W*H (NaN = ausserhalb), Ergebnis wird auf <= G x G gemittelt
    setData(z, W, H) {
      const G = Math.min(180, W), f = W / G, hz = new Float32Array(G * G).fill(NaN);
      const vals = [];
      for (let gy = 0; gy < G; gy++) for (let gx = 0; gx < G; gx++) {
        let s = 0, n = 0, tot = 0;
        for (let y = Math.floor(gy * f); y < Math.floor((gy + 1) * f); y++)
          for (let x = Math.floor(gx * f); x < Math.floor((gx + 1) * f); x++) { tot++; const v = z[y * W + x]; if (isFinite(v)) { s += v; n++; } }
        if (n > 0.6 * tot) { hz[gy * G + gx] = s / n; vals.push(s / n); }
      }
      vals.sort((a, b) => a - b);
      const lo = vals[Math.floor(0.01 * vals.length)] || 0, hi = vals[Math.floor(0.995 * vals.length)] || 1;
      for (let i = 0; i < hz.length; i++) if (isFinite(hz[i])) hz[i] = Math.min(1, Math.max(0, (hz[i] - lo) / (hi - lo || 1)));
      this.G = G; this.hz = hz;
      const idx = [];
      for (let y = 0; y < G - 1; y++) for (let x = 0; x < G - 1; x++) {
        const a = y * G + x, b = a + 1, c = a + G, d = c + 1;
        if (isFinite(hz[a]) && isFinite(hz[b]) && isFinite(hz[c]) && isFinite(hz[d])) idx.push(a, c, b, b, c, d);
      }
      const gl = this.gl;
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buf.idx);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(idx), gl.STATIC_DRAW);
      this.n = idx.length;
      const col = new Float32Array(G * G * 3);
      for (let i = 0; i < G * G; i++) { const c = this.cmap(isFinite(hz[i]) ? hz[i] : 0); col[3 * i] = c[0] / 255; col[3 * i + 1] = c[1] / 255; col[3 * i + 2] = c[2] / 255; }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf.col); gl.bufferData(gl.ARRAY_BUFFER, col, gl.STATIC_DRAW);
      this._geom(); this.render();
    }
    setExaggeration(v) { this.ex = v; if (this.hz) { this._geom(); this.render(); } }
    _geom() {
      const G = this.G, hz = this.hz, pos = new Float32Array(G * G * 3), nr = new Float32Array(G * G * 3);
      const h = i => (isFinite(hz[i]) ? hz[i] : 0) * this.ex;
      for (let y = 0; y < G; y++) for (let x = 0; x < G; x++) {
        const i = y * G + x;
        pos[3 * i] = x / (G - 1) - 0.5; pos[3 * i + 1] = 0.5 - y / (G - 1); pos[3 * i + 2] = h(i);
        const dx = (h(y * G + Math.min(G - 1, x + 1)) - h(y * G + Math.max(0, x - 1))) * (G - 1) / 2;
        const dy = (h(Math.max(0, y - 1) * G + x) - h(Math.min(G - 1, y + 1) * G + x)) * (G - 1) / 2;
        const l = Math.hypot(dx, dy, 1); nr[3 * i] = -dx / l; nr[3 * i + 1] = -dy / l; nr[3 * i + 2] = 1 / l;
      }
      const gl = this.gl;
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf.pos); gl.bufferData(gl.ARRAY_BUFFER, pos, gl.STATIC_DRAW);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.buf.nrm); gl.bufferData(gl.ARRAY_BUFFER, nr, gl.STATIC_DRAW);
    }
    render() {
      const gl = this.gl, cv = this.cv, dpr = window.devicePixelRatio || 1;
      const w = Math.round(cv.clientWidth * dpr), h = Math.round(cv.clientHeight * dpr);
      if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; }
      gl.viewport(0, 0, w, h);
      const bg = getComputedStyle(cv).getPropertyValue('--canvas-bg').trim() === 'dark' ? 0.09 : 0.97;
      gl.clearColor(bg, bg, bg, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      if (!this.n) return;
      gl.enable(gl.DEPTH_TEST);
      const e = [this.dist * Math.cos(this.pitch) * Math.sin(this.yaw), -this.dist * Math.cos(this.pitch) * Math.cos(this.yaw), this.dist * Math.sin(this.pitch)];
      const mvp = mat4mul(perspective(0.8, w / h, 0.05, 50), lookAt(e, [0, 0, this.ex * 0.3], [0, 0, 1]));
      gl.useProgram(this.pg);
      gl.uniformMatrix4fv(gl.getUniformLocation(this.pg, 'mvp'), false, mvp);
      for (const [name, b] of [['pos', this.buf.pos], ['nrm', this.buf.nrm], ['col', this.buf.col]]) {
        const loc = gl.getAttribLocation(this.pg, name);
        gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, 0, 0);
      }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.buf.idx);
      gl.drawElements(gl.TRIANGLES, this.n, gl.UNSIGNED_SHORT, 0);
    }
  }
  root.Surface3D = Surface3D;
})(this);
