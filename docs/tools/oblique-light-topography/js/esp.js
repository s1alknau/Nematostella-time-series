/*
  Verbindung zum ESP32 (Firmware ab 2.1): GET /api/cmd?c=<Befehl>, GET /api/info.
  Die Antwort auf /api/cmd sind dieselben Zeilen wie seriell, letzte Zeile OK/ERR.
*/
(function (root) {
  'use strict';
  const ESP = {
    base: '',
    timeoutMs: 3000,
    async _fetch(path) {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), this.timeoutMs);
      try {
        const r = await fetch(this.base + path, { signal: ctl.signal, cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r;
      } catch (e) {
        throw new Error(e.name === 'AbortError' ? 'no response from the ESP32' : 'ESP32 not reachable (' + e.message + ')');
      } finally { clearTimeout(t); }
    },
    async cmd(c) {
      const r = await this._fetch('/api/cmd?c=' + encodeURIComponent(c));
      const lines = (await r.text()).trim().split(/\r?\n/);
      const last = lines.pop();
      if (last !== 'OK') throw new Error('command "' + c + '" rejected (' + last + ')');
      return lines;
    },
    async cmds(list) { for (const c of list) await this.cmd(c); },
    async info() { return (await this._fetch('/api/info')).json(); },
  };
  root.ESP = ESP;
})(this);
