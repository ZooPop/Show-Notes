#!/usr/bin/env node
// A pretend CL5 that speaks enough of the remote protocol to try the MCP
// server with no console. Run `node sim.js`, then point CL5_HOST at 127.0.0.1.
// It keeps the values you set, echoes changes to other connections as NOTIFY,
// and prints every command it receives.

import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { tokenize, quote } from './src/rcp.js';

// address -> [xCount, yCount, default]
const PARAMS = {
  'MIXER:Current/InCh/Fader/Level': [72, 1, -32768],
  'MIXER:Current/InCh/Fader/On': [72, 1, 1],
  'MIXER:Current/InCh/Label/Name': [72, 1, (x) => `ch ${x + 1}`],
  'MIXER:Current/InCh/Label/Color': [72, 1, 'Blue'],
  'MIXER:Current/InCh/ToSt/Pan': [72, 1, 0],
  'MIXER:Current/InCh/Port/HA/Gain': [72, 1, -600],
  'MIXER:Current/InCh/ToMix/Level': [72, 24, -32768],
  'MIXER:Current/InCh/ToMix/On': [72, 24, 1],
  'MIXER:Current/InCh/ToMtrx/Level': [72, 8, -32768],
  'MIXER:Current/InCh/ToMtrx/On': [72, 8, 1],
  'MIXER:Current/InCh/Dyna2/Threshold': [72, 1, -80],
  'MIXER:Current/StInCh/Fader/Level': [16, 1, -32768],
  'MIXER:Current/StInCh/Fader/On': [16, 1, 1],
  'MIXER:Current/StInCh/Label/Name': [16, 1, (x) => `St${(x >> 1) + 1}${x % 2 ? 'R' : 'L'}`],
  'MIXER:Current/StInCh/Label/Color': [16, 1, 'Blue'],
  'MIXER:Current/StInCh/ToSt/Pan': [16, 1, 0],
  'MIXER:Current/StInCh/Port/HA/Gain': [16, 1, -600],
  'MIXER:Current/StInCh/ToMix/Level': [16, 24, -32768],
  'MIXER:Current/StInCh/ToMix/On': [16, 24, 1],
  'MIXER:Current/StInCh/ToMtrx/Level': [16, 8, -32768],
  'MIXER:Current/StInCh/ToMtrx/On': [16, 8, 1],
  'MIXER:Current/Mix/Fader/Level': [24, 1, 0],
  'MIXER:Current/Mix/Fader/On': [24, 1, 1],
  'MIXER:Current/Mix/Label/Name': [24, 1, (x) => `MX ${x + 1}`],
  'MIXER:Current/Mix/Label/Color': [24, 1, 'Orange'],
  'MIXER:Current/Mix/ToSt/Pan': [24, 1, 0],
  'MIXER:Current/Mix/ToMtrx/Level': [24, 8, -32768],
  'MIXER:Current/Mix/ToMtrx/On': [24, 8, 1],
  'MIXER:Current/Mtrx/Fader/Level': [8, 1, 0],
  'MIXER:Current/Mtrx/Fader/On': [8, 1, 1],
  'MIXER:Current/Mtrx/Label/Name': [8, 1, (x) => `MT ${x + 1}`],
  'MIXER:Current/Mtrx/Label/Color': [8, 1, 'Orange'],
  'MIXER:Current/St/Fader/Level': [3, 1, -32768],
  'MIXER:Current/St/Fader/On': [3, 1, 1],
  'MIXER:Current/St/Label/Name': [3, 1, (x) => ['ST L', 'ST R', 'MONO'][x]],
  'MIXER:Current/St/Label/Color': [3, 1, 'Orange'],
  'MIXER:Current/St/ToMtrx/Level': [3, 8, -32768],
  'MIXER:Current/St/ToMtrx/On': [3, 8, 1],
  'MIXER:Current/DCA/Fader/Level': [16, 1, 0],
  'MIXER:Current/DCA/Fader/On': [16, 1, 1],
  'MIXER:Current/DCA/Label/Name': [16, 1, (x) => `DCA ${x + 1}`],
  'MIXER:Current/DCA/Label/Color': [16, 1, 'Yellow'],
  'MIXER:Current/MuteMaster/On': [8, 1, 0],
  'MIXER:Current/MuteMaster/Label/Name': [8, 1, (x) => `MUTE ${x + 1}`],
};

// Meter streams the simulator offers. A real CL/QL lists only Mix and Matrix
// meters; `inputMeters: true` adds input meters to test that path.
const METER_SOURCES = {
  'MIXER:Current/Mix/PostOn': { count: 24, on: 'MIXER:Current/Mix/Fader/On', level: (x) => [114, 126, 108][x] ?? 0 },
  'MIXER:Current/Mtrx/PostOn': { count: 8, on: 'MIXER:Current/Mtrx/Fader/On', level: (x) => (x === 0 ? 106 : 0) },
};
const INPUT_METERS = {
  'MIXER:Current/InCh/PreFader': { count: 72, level: (x) => (x < 9 ? 100 + x : 0) },
};

export function startSim({ port = 49280, host = '127.0.0.1', quiet = false, inputMeters = false } = {}) {
  const values = new Map();
  const scenes = new Map([[0, ['Initial Data', '']], [1, ['Preshow', 'walk-in music']], [2, ['Service', '']], [3, ['Band', 'full band']]]);
  let current = 1;
  const clients = new Set();
  const say = (s) => { if (!quiet) console.log(s); };

  const fmt = (addr, v) => (typeof v === 'string' ? quote(v) : String(v));
  const display = (addr, v) => (/Level$/.test(addr) ? (v <= -32768 ? ' "-inf"' : ` "${(v / 100).toFixed(2)}"`) : '');
  const read = (addr, x, y) => {
    const k = `${addr} ${x} ${y}`;
    if (values.has(k)) return values.get(k);
    const def = PARAMS[addr][2];
    return typeof def === 'function' ? def(x) : def;
  };

  // Some test names, so search has something to find.
  const names = ['Kick', 'Snare', 'Bass DI', 'Gtr', 'Keys L', 'Keys R', 'Vox 1', 'Vox 2', 'Pastor'];
  names.forEach((nm, i) => values.set(`MIXER:Current/InCh/Label/Name ${i} 0`, nm));
  ['IEM Drm', 'IEM Gtr', 'IEM Vox', 'Wedge 1'].forEach((nm, i) => values.set(`MIXER:Current/Mix/Label/Name ${i} 0`, nm));

  const meterSources = inputMeters ? { ...METER_SOURCES, ...INPUT_METERS } : METER_SOURCES;
  const streams = new Map(); // sock -> Map(address -> timer)

  // Stream meter frames for 5 s after each mtrstart, like the console.
  function startMeter(sock, addr, interval) {
    const src = meterSources[addr];
    const mine = streams.get(sock) ?? new Map();
    streams.set(sock, mine);
    clearInterval(mine.get(addr)?.timer);
    const until = Date.now() + 5000;
    const timer = setInterval(() => {
      if (Date.now() > until || sock.destroyed) { clearInterval(timer); return; }
      const vals = [];
      for (let x = 0; x < src.count; x++) {
        let v = src.level(x);
        if (src.on && read(src.on, x, 0) === 0) v = 0;
        if (v > 0 && v < 126) v = Math.max(1, v - Math.floor(Math.random() * 4));
        vals.push(v.toString(16).padStart(2, '0'));
      }
      sock.write(`NOTIFY mtr ${addr} mtr ${vals.join(' ')}\n`);
    }, Math.max(40, interval));
    mine.set(addr, { timer });
  }

  function handle(line, sock) {
    const t = tokenize(line);
    const cmd = t[0]?.text;
    const addr = t[1]?.text;
    if (cmd === 'get' || cmd === 'set') {
      const p = PARAMS[addr];
      const x = Number(t[2]?.text), y = Number(t[3]?.text);
      if (!p) return `ERROR ${cmd} ${addr} UnknownAddress`;
      if (!(x >= 0 && x < p[0] && y >= 0 && y < p[1])) return `ERROR ${cmd} ${addr} InvalidArgument`;
      if (cmd === 'get') { const v = read(addr, x, y); return `OK get ${addr} ${x} ${y} ${fmt(addr, v)}${display(addr, v)}`; }
      const raw = t[4];
      if (!raw) return `ERROR set ${addr} InvalidArgument`;
      const v = raw.quoted ? raw.text.slice(0, 8) : Math.max(-32768, Math.min(/Level$/.test(addr) ? 1000 : 1e6, Number(raw.text)));
      values.set(`${addr} ${x} ${y}`, v);
      const reply = `${addr} ${x} ${y} ${fmt(addr, v)}${display(addr, v)}`;
      for (const c of clients) if (c !== sock) c.write(`NOTIFY set ${reply}\n`);
      return `OK set ${reply}`;
    }
    if (cmd === 'mtrstart') {
      if (!meterSources[addr]) return `ERROR mtrstart ${addr} UnknownAddress`;
      startMeter(sock, addr, Number(t[2]?.text) || 100);
      return `OKM mtrstart ${addr} ${t[2]?.text ?? ''}`.trim();
    }
    if (cmd === 'sscurrent_ex') return `OK sscurrent_ex MIXER:Lib/Scene ${current}`;
    if (cmd === 'ssrecall_ex') {
      const n = Number(t[2]?.text);
      if (!scenes.has(n)) return `ERROR ssrecall_ex MIXER:Lib/Scene InvalidArgument`;
      current = n;
      for (const c of clients) if (c !== sock) c.write(`NOTIFY sscurrent_ex MIXER:Lib/Scene ${n}\n`);
      return `OK ssrecall_ex MIXER:Lib/Scene ${n}`;
    }
    if (cmd === 'ssinfo_ex') {
      const n = Number(t[2]?.text);
      const s = scenes.get(n);
      return s ? `OK ssinfo_ex MIXER:Lib/Scene ${n} "" ${quote(s[0])} ${quote(s[1])}` : `ERROR ssinfo_ex MIXER:Lib/Scene InvalidArgument`;
    }
    if (cmd === 'devinfo') {
      const v = { productname: 'CL5', devicename: 'CL5 Simulator', version: 'V5.81' }[addr];
      return v ? `OK devinfo ${addr} ${quote(v)}` : `ERROR devinfo ${addr} UnknownAddress`;
    }
    if (cmd === 'devstatus') return `OK devstatus ${addr} "normal"`;
    if (cmd === 'scpmode') return `OK scpmode ${addr} ${t[2]?.text ?? ''}`.trim();
    return `ERROR ${cmd} UnknownCommand`;
  }

  const server = net.createServer((sock) => {
    clients.add(sock);
    sock.setEncoding('utf8');
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const reply = handle(line, sock);
        if (!/^(get|devstatus|scpmode|mtrstart)/.test(line)) say(`> ${line}\n< ${reply}`);
        sock.write(reply + '\n');
      }
    });
    const gone = () => {
      clients.delete(sock);
      for (const { timer } of streams.get(sock)?.values() ?? []) clearInterval(timer);
      streams.delete(sock);
    };
    sock.on('close', gone);
    sock.on('error', gone);
  });

  return new Promise((resolve) => server.listen(port, host, () => {
    resolve({
      port: server.address().port,
      values,
      read,
      get scene() { return current; },
      close: () => { for (const c of clients) c.destroy(); return new Promise((r) => server.close(r)); },
    });
  }));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.CL5_PORT) || 49280;
  const host = process.env.SIM_HOST || '127.0.0.1';
  const sim = await startSim({ port, host, inputMeters: /^(1|true|yes)$/i.test(process.env.SIM_INPUT_METERS ?? '') });
  console.log(`CL5 simulator listening on ${host}:${sim.port}. Point CL5_HOST at ${host === '0.0.0.0' ? 'this computer' : host}.`);
}
