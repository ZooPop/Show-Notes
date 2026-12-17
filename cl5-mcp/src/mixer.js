// What the CL5 has and how to address it. Numbers are 1-based for people
// (input 1 = "ch 1"); the protocol is 0-based.

import { RcpError } from './rcp.js';

export const NEG_INF = -32768; // fader/send value for -inf
export const MAX_DB = 10;

/**
 * Channel kinds. `node` is the protocol name; `count` is per model.
 * `indexes(n)` gives the protocol index(es) one user-facing number maps to.
 */
export const KINDS = {
  input:  { node: 'InCh',   label: 'Input',     count: { CL5: 72, CL3: 64, CL1: 48, QL5: 64, QL1: 32 } },
  stin:   { node: 'StInCh', label: 'ST IN',     count: 16, note: 'ST IN 1L = 1, 1R = 2, 2L = 3 ... 8R = 16' },
  mix:    { node: 'Mix',    label: 'Mix',       count: 24, master: true },
  matrix: { node: 'Mtrx',   label: 'Matrix',    count: 8,  master: true },
  stereo: { node: 'St',     label: 'Stereo',    count: 1,  master: true, indexes: () => [0, 1] },
  mono:   { node: 'St',     label: 'Mono',      count: 1,  master: true, indexes: () => [2] },
  dca:    { node: 'DCA',    label: 'DCA',       count: 16 },
};

export const KIND_NAMES = Object.keys(KINDS);

export function kindCount(kind, model = 'CL5') {
  const c = KINDS[kind].count;
  return typeof c === 'number' ? c : (c[model] ?? c.CL5);
}

export function indexesOf(kind, number, model) {
  const k = KINDS[kind];
  if (!k) throw new RcpError(`Unknown channel type "${kind}". Use one of: ${KIND_NAMES.join(', ')}.`);
  const max = kindCount(kind, model);
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw new RcpError(`${k.label} ${number} does not exist: ${k.label} numbers run 1-${max}.`);
  }
  return k.indexes ? k.indexes() : [number - 1];
}

export function describe(kind, number) {
  const k = KINDS[kind];
  return k.count === 1 ? k.label : `${k.label} ${number}`;
}

/** dB (number or "-inf") -> protocol integer (hundredths of a dB). */
export function dbToRaw(db, maxDb = MAX_DB) {
  if (db === null || db === undefined || (typeof db === 'string' && /^-?inf/i.test(db.trim())) || db === -Infinity) return NEG_INF;
  const n = Number(db);
  if (!Number.isFinite(n)) throw new RcpError(`"${db}" is not a level in dB.`);
  if (n > maxDb) throw new RcpError(`${n} dB is above the allowed maximum of ${maxDb} dB.`);
  if (n <= -138) return NEG_INF;
  return Math.round(n * 100);
}

export function rawToDb(raw) {
  if (raw === undefined || raw === null || Number.isNaN(raw)) return null;
  return raw <= NEG_INF ? '-inf' : Math.round(raw) / 100;
}

/**
 * Meter sources over the remote protocol. The CL/QL's own parameter list offers
 * Mix and Matrix meters (post ON). The others are tried in case newer firmware
 * adds them; the console refuses them if not.
 */
export const METERS = {
  mix:    { addresses: ['MIXER:Current/Mix/PostOn'], point: 'post ON' },
  matrix: { addresses: ['MIXER:Current/Mtrx/PostOn'], point: 'post ON' },
  stereo: { addresses: ['MIXER:Current/St/PostOn'], point: 'post ON' },
  mono:   { addresses: ['MIXER:Current/St/PostOn'], point: 'post ON' },
  input:  { addresses: ['MIXER:Current/InCh/PreFader', 'MIXER:Current/InCh/PostOn', 'MIXER:Current/InCh/PreHPF'], point: 'channel' },
  stin:   { addresses: ['MIXER:Current/StInCh/PreFader', 'MIXER:Current/StInCh/PostOn', 'MIXER:Current/StInCh/PreEQ'], point: 'channel' },
};

/** Meter step (0-127) -> dB below full scale; 126 = 0 dBFS. */
export function meterToDb(v) {
  return v === undefined || v <= 0 ? '-inf' : v - 126;
}

/**
 * Parse a lock list such as "mix:1-8, matrix, stereo, input:47-48".
 * Returns a function (kind, number) -> true when locked.
 */
export function parseLocks(spec = '') {
  const rules = [];
  for (const part of spec.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    const [kind, range] = part.split(':');
    if (!KINDS[kind]) throw new Error(`CL5_LOCK: unknown channel type "${kind}" (use ${KIND_NAMES.join(', ')})`);
    if (!range) { rules.push({ kind, from: 1, to: Infinity }); continue; }
    for (const r of range.split(/[;\s]+/).filter(Boolean)) {
      const [a, b] = r.split('-').map(Number);
      if (!Number.isInteger(a) || (b !== undefined && !Number.isInteger(b))) throw new Error(`CL5_LOCK: bad range "${r}" in "${part}"`);
      rules.push({ kind, from: a, to: b ?? a });
    }
  }
  const fn = (kind, number) => rules.some((r) => r.kind === kind && number >= r.from && number <= r.to);
  fn.spec = spec;
  fn.empty = rules.length === 0;
  return fn;
}

/**
 * The console, as the tools see it: friendly names, numbers, dB, safety checks.
 */
export class Mixer {
  constructor(rcp, { model = 'CL5', readOnly = false, maxDb = MAX_DB, locks = parseLocks(''), allowRaw = false } = {}) {
    this.rcp = rcp;
    this.model = model;
    this.readOnly = readOnly;
    this.maxDb = maxDb;
    this.locked = locks;
    this.allowRaw = allowRaw;
    this.fades = new Map(); // "kind:number" -> token of the fade in progress
  }

  checkWrite(kind, number, what) {
    if (this.readOnly) throw new RcpError('Read-only mode (CL5_READ_ONLY) is on: nothing on the console can be changed.');
    if (kind && this.locked(kind, number)) throw new RcpError(`${what ?? describe(kind, number)} is locked (CL5_LOCK=${this.locked.spec}) and cannot be changed from here.`);
  }

  addr(kind, param) {
    return `MIXER:Current/${KINDS[kind].node}/${param}`;
  }

  // ---- reading ----

  async info() {
    const out = { host: this.rcp.host, port: this.rcp.port };
    const tryGet = async (cmd) => { try { return (await this.rcp.send(cmd)).value; } catch { return null; } };
    out.product = await tryGet('devinfo productname');
    out.deviceName = await tryGet('devinfo devicename');
    out.firmware = await tryGet('devinfo version');
    out.currentScene = await this.currentScene().catch(() => null);
    out.readOnly = this.readOnly;
    out.maxFaderDb = this.maxDb;
    out.locked = this.locked.empty ? 'nothing' : this.locked.spec;
    out.channelCounts = Object.fromEntries(KIND_NAMES.map((k) => [k, kindCount(k, this.model)]));
    return out;
  }

  async channel(kind, number) {
    const [i] = indexesOf(kind, number, this.model);
    const get = (p, x = i, y = 0) => this.rcp.get(this.addr(kind, p), x, y).then((r) => r.value, () => null);
    const ch = { type: kind, number, label: describe(kind, number) };
    ch.name = await get('Label/Name');
    ch.on = toBool(await get('Fader/On'));
    ch.faderDb = rawToDb(await get('Fader/Level'));
    if (kind === 'input' || kind === 'stin' || kind === 'mix') {
      ch.pan = await get('ToSt/Pan');
    }
    if (kind === 'input' || kind === 'stin') {
      const g = await get('Port/HA/Gain');
      ch.headampGainDb = g === null ? null : g / 100;
    }
    ch.color = await get('Label/Color');
    return ch;
  }

  /** Name, on and fader for a run of channels: a quick overview of the desk. */
  async list(kind, from = 1, to = kindCount(kind, this.model)) {
    const max = kindCount(kind, this.model);
    from = Math.max(1, from); to = Math.min(max, to);
    const jobs = [];
    for (let n = from; n <= to; n++) {
      const [i] = indexesOf(kind, n, this.model);
      const get = (p) => this.rcp.get(this.addr(kind, p), i, 0).then((r) => r.value, () => null);
      jobs.push(Promise.all([get('Label/Name'), get('Fader/On'), get('Fader/Level')])
        .then(([name, on, level]) => ({ number: n, name, on: toBool(on), faderDb: rawToDb(level) })));
    }
    return Promise.all(jobs);
  }

  async sends(kind, number, to = 'mix') {
    const [i] = indexesOf(kind, number, this.model);
    const dest = to === 'matrix' ? 'Mtrx' : 'Mix';
    const count = kindCount(to, this.model);
    const jobs = [];
    for (let d = 0; d < count; d++) {
      const get = (p) => this.rcp.get(this.addr(kind, `To${dest}/${p}`), i, d).then((r) => r.value, () => null);
      jobs.push(Promise.all([get('Level'), get('On')]).then(([lv, on]) => ({ [to]: d + 1, levelDb: rawToDb(lv), on: toBool(on) })));
    }
    return Promise.all(jobs);
  }

  async currentScene() {
    const r = await this.rcp.send('sscurrent_ex MIXER:Lib/Scene');
    return { number: r.value, modified: r.rest.some((t) => /modified/i.test(t.text)) };
  }

  async sceneInfo(number) {
    const r = await this.rcp.send(`ssinfo_ex MIXER:Lib/Scene ${number}`);
    const quoted = r.rest.filter((t) => t.quoted).map((t) => t.text);
    // Reply: OK ssinfo_ex MIXER:Lib/Scene <n> "<status>" "<title>" "<comment>"  (status may be absent)
    const [title, comment] = quoted.length >= 3 ? quoted.slice(1) : quoted;
    return { number, title: title ?? '', comment: comment ?? '' };
  }

  async muteGroups() {
    const out = [];
    for (let g = 0; g < 8; g++) {
      const [on, name] = await Promise.all([
        this.rcp.get('MIXER:Current/MuteMaster/On', g, 0).then((r) => r.value, () => null),
        this.rcp.get('MIXER:Current/MuteMaster/Label/Name', g, 0).then((r) => r.value, () => null),
      ]);
      out.push({ group: g + 1, name, muting: toBool(on) });
    }
    return out;
  }

  /** Find channels whose name contains the text (case-insensitive). */
  async find(text) {
    const needle = text.trim().toLowerCase();
    const hits = [];
    for (const kind of KIND_NAMES) {
      const rows = await this.list(kind);
      for (const r of rows) if (r.name && r.name.toLowerCase().includes(needle)) hits.push({ type: kind, ...r });
    }
    return hits;
  }

  /**
   * Watch the meters of one channel type for `seconds` and report, per channel,
   * the peak and the latest reading in dBFS (0 = clip).
   */
  async meters(kind, { seconds = 1, from = 1, to } = {}) {
    const spec = METERS[kind];
    if (!spec) throw new RcpError(`${KINDS[kind]?.label ?? kind} has no meters. Meters exist for: ${Object.keys(METERS).join(', ')}.`);
    this.meterAddress ??= {};
    let address = this.meterAddress[kind];
    const intervalMs = 100;
    const start = async (addr) => { await this.rcp.send(`mtrstart ${addr} ${intervalMs}`); return addr; };
    if (!address) {
      const refusals = [];
      for (const addr of spec.addresses) {
        try { address = await start(addr); break; } catch (err) { refusals.push(err.message); }
      }
      if (!address) {
        throw new RcpError(`This console does not send ${KINDS[kind].label} meters over its remote protocol ` +
          `(the CL/QL protocol offers Mix and Matrix meters only). Use mix or matrix meters, or check signal on the desk. Console said: ${refusals[0]}`);
      }
      this.meterAddress[kind] = address;
    }

    const peak = new Map(), last = new Map();
    let frames = 0;
    const onMeter = (m) => {
      if (m.address !== address) return;
      frames++;
      m.values.forEach((v, i) => { last.set(i, v); peak.set(i, Math.max(peak.get(i) ?? 0, v)); });
    };
    this.rcp.on('meter', onMeter);
    try {
      await start(address); // (again, now that we are listening)
      const ms = Math.max(0.2, Math.min(10, seconds)) * 1000;
      // The console streams for a few seconds per mtrstart; renew it for longer watches.
      const renew = setInterval(() => start(address).catch(() => {}), 4000);
      await sleep(ms);
      clearInterval(renew);
    } finally {
      this.rcp.off('meter', onMeter);
    }
    if (!frames) throw new RcpError(`The console accepted the meter request for ${address} but sent no meter data.`);

    // Which meter slots belong to which user-facing channel.
    const max = kindCount(kind, this.model);
    to = Math.min(to ?? max, max);
    const names = await this.list(kind, from, to).catch(() => []);
    const out = [];
    for (let n = from; n <= to; n++) {
      const idx = indexesOf(kind, n, this.model);
      const pk = Math.max(...idx.map((i) => peak.get(i) ?? 0));
      const ls = Math.max(...idx.map((i) => last.get(i) ?? 0));
      const row = names.find((r) => r.number === n) ?? {};
      out.push({
        number: n, name: row.name ?? null, on: row.on ?? null,
        peakDb: meterToDb(pk), nowDb: meterToDb(ls),
        signal: pk > 126 - 60, clipping: pk >= 126,
      });
    }
    return { type: kind, meterPoint: spec.point, units: 'dBFS (0 = full scale)', seconds, address, channels: out };
  }

  // ---- writing ----

  cancelFade(kind, number) {
    this.fades.delete(`${kind}:${number}`);
  }

  async setFader(kind, number, db) {
    this.checkWrite(kind, number);
    this.cancelFade(kind, number);
    const raw = dbToRaw(db, this.maxDb);
    for (const i of indexesOf(kind, number, this.model)) await this.rcp.set(this.addr(kind, 'Fader/Level'), i, 0, raw);
    return rawToDb(raw);
  }

  /** Move a fader smoothly to a level over `seconds`. Resolves when it arrives (or another move takes over). */
  async fade(kind, number, db, seconds) {
    this.checkWrite(kind, number);
    const target = dbToRaw(db, this.maxDb);
    const [first] = indexesOf(kind, number, this.model);
    const start = (await this.rcp.get(this.addr(kind, 'Fader/Level'), first, 0)).value;
    const key = `${kind}:${number}`;
    const token = {};
    this.fades.set(key, token);
    // Fade in dB; treat -inf as -60 dB for the travel, then land on -inf.
    const floor = -6000;
    const a = Math.max(start, floor), b = Math.max(target, floor);
    const stepMs = 50;
    const steps = Math.max(1, Math.round((seconds * 1000) / stepMs));
    for (let s = 1; s <= steps; s++) {
      if (this.fades.get(key) !== token) return { interrupted: true };
      const v = s === steps ? target : Math.round(a + ((b - a) * s) / steps);
      for (const i of indexesOf(kind, number, this.model)) await this.rcp.set(this.addr(kind, 'Fader/Level'), i, 0, v);
      if (s < steps) await sleep(stepMs);
    }
    if (this.fades.get(key) === token) this.fades.delete(key);
    return { interrupted: false, from: rawToDb(start), to: rawToDb(target) };
  }

  async setOn(kind, number, on) {
    this.checkWrite(kind, number);
    for (const i of indexesOf(kind, number, this.model)) await this.rcp.set(this.addr(kind, 'Fader/On'), i, 0, on ? 1 : 0);
  }

  async setName(kind, number, name) {
    this.checkWrite(kind, number);
    if (name.length > 8) throw new RcpError(`"${name}" is too long: channel names on the CL hold 8 characters.`);
    for (const i of indexesOf(kind, number, this.model)) await this.rcp.set(this.addr(kind, 'Label/Name'), i, 0, name);
  }

  async setPan(kind, number, pan) {
    if (!['input', 'stin', 'mix'].includes(kind)) throw new RcpError('Pan to stereo exists on inputs, ST IN channels and mixes.');
    this.checkWrite(kind, number);
    const p = Math.max(-63, Math.min(63, Math.round(pan)));
    for (const i of indexesOf(kind, number, this.model)) await this.rcp.set(this.addr(kind, 'ToSt/Pan'), i, 0, p);
    return p;
  }

  async setGain(kind, number, db) {
    if (!['input', 'stin'].includes(kind)) throw new RcpError('Head amp gain exists on inputs and ST IN channels.');
    this.checkWrite(kind, number);
    const v = Math.round(Number(db) * 100);
    if (!Number.isFinite(v) || v < -600 || v > 6600) throw new RcpError('Head amp gain runs -6 to +66 dB.');
    for (const i of indexesOf(kind, number, this.model)) await this.rcp.set(this.addr(kind, 'Port/HA/Gain'), i, 0, v);
    return v / 100;
  }

  async setSend(kind, number, to, toNumber, { db, on } = {}) {
    const okSources = to === 'mix' ? ['input', 'stin'] : ['input', 'stin', 'mix', 'stereo', 'mono'];
    if (!okSources.includes(kind)) throw new RcpError(`${KINDS[kind].label} channels do not send to ${to === 'mix' ? 'mixes' : 'matrices'}.`);
    this.checkWrite(kind, number);
    this.checkWrite(to, toNumber, `${describe(to, toNumber)} (the send's destination)`);
    const [d] = indexesOf(to, toNumber, this.model);
    const dest = to === 'matrix' ? 'Mtrx' : 'Mix';
    const out = {};
    for (const i of indexesOf(kind, number, this.model)) {
      if (db !== undefined) { const raw = dbToRaw(db, this.maxDb); await this.rcp.set(this.addr(kind, `To${dest}/Level`), i, d, raw); out.levelDb = rawToDb(raw); }
      if (on !== undefined) { await this.rcp.set(this.addr(kind, `To${dest}/On`), i, d, on ? 1 : 0); out.on = on; }
    }
    return out;
  }

  async setMuteGroup(group, muting) {
    this.checkWrite(null, 0);
    if (!Number.isInteger(group) || group < 1 || group > 8) throw new RcpError('Mute groups run 1-8.');
    await this.rcp.set('MIXER:Current/MuteMaster/On', group - 1, 0, muting ? 1 : 0);
  }

  async recallScene(number) {
    this.checkWrite(null, 0);
    if (!Number.isInteger(number) || number < 0 || number > 300) throw new RcpError('Scenes run 0-300.');
    await this.rcp.send(`ssrecall_ex MIXER:Lib/Scene ${number}`);
    return this.currentScene().catch(() => ({ number }));
  }

  // ---- anything else ----

  async rawGet(address, x, y) {
    checkAddress(address);
    return this.rcp.get(address, x, y);
  }

  async rawSet(address, x, y, value) {
    if (!this.allowRaw) throw new RcpError('Raw parameter changes are off. Start the server with CL5_ALLOW_RAW=1 to allow them.');
    this.checkWrite(null, 0);
    checkAddress(address);
    return this.rcp.set(address, x, y, value);
  }
}

function checkAddress(address) {
  if (!/^MIXER:Current\/[A-Za-z0-9/_]+$/.test(address)) throw new RcpError('Address must look like MIXER:Current/InCh/Fader/Level.');
}

function toBool(v) {
  return v === null || v === undefined ? null : Number(v) === 1;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
