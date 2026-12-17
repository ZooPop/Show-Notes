// Client for the Yamaha CL/QL remote control protocol: plain text lines over
// TCP port 49280. Each command gets exactly one reply line (OK / OKM / ERROR),
// in the order the commands were sent. NOTIFY lines are unsolicited change
// reports (someone moved a fader on the desk) and are passed to listeners.
//
//   set MIXER:Current/InCh/Fader/Level 0 0 -1000   ->  OK set MIXER:Current/InCh/Fader/Level 0 0 -1000 "-10.00"
//   get MIXER:Current/InCh/Label/Name 4 0          ->  OK get MIXER:Current/InCh/Label/Name 4 0 "Vox"
//   ssrecall_ex MIXER:Lib/Scene 12                 ->  OK ssrecall_ex MIXER:Lib/Scene 12
//   mtrstart MIXER:Current/Mix/PostOn 100          ->  OKM mtrstart MIXER:Current/Mix/PostOn 100
//                                                      then every 100 ms, for a few seconds:
//                                                      NOTIFY mtr MIXER:Current/Mix/PostOn mtr 7e 5a 00 ...

import net from 'node:net';
import { EventEmitter } from 'node:events';

export const RCP_PORT = 49280;

/** Split a reply line into tokens; quoted strings stay whole (quotes removed). */
export function tokenize(line) {
  const out = [];
  const re = /"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m;
  while ((m = re.exec(line)) !== null) {
    out.push(m[1] !== undefined ? { text: m[1].replace(/\\(.)/g, '$1'), quoted: true } : { text: m[2], quoted: false });
  }
  return out;
}

/** Quote a string value for a set command. Names on the desk are at most 8 characters. */
export function quote(s) {
  return '"' + String(s).replace(/["\\]/g, '\\$&') + '"';
}

export class RcpError extends Error {}

export class RcpClient extends EventEmitter {
  constructor({ host, port = RCP_PORT, timeoutMs = 3000, keepAliveMs = 10000, window = 8, log = () => {} } = {}) {
    super();
    if (!host) throw new Error('No console address: set CL5_HOST to the IP address of the CL5.');
    this.host = host;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.keepAliveMs = keepAliveMs;
    this.window = window; // commands allowed in flight at once
    this.log = log;
    this.socket = null;
    this.connecting = null;
    this.buffer = '';
    this.inflight = []; // commands sent, awaiting a reply, in send order
    this.waiting = []; // commands not sent yet
    this.kaTimer = null;
  }

  get connected() {
    return !!this.socket && !this.socket.destroyed && !this.connecting;
  }

  connect() {
    if (this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      sock.setNoDelay(true);
      sock.setEncoding('utf8');
      const fail = (err) => {
        sock.destroy();
        this.connecting = null;
        reject(new RcpError(`Cannot reach the console at ${this.host}:${this.port} (${err.message}). ` +
          'Check that this computer is on the same network as the console\'s NETWORK port and that CL5_HOST is right.'));
      };
      const timer = setTimeout(() => fail(new Error('timed out')), this.timeoutMs);
      sock.once('error', fail);
      sock.once('connect', () => {
        clearTimeout(timer);
        sock.off('error', fail);
        this.socket = sock;
        this.connecting = null;
        this.buffer = '';
        sock.on('data', (chunk) => this.onData(chunk));
        sock.on('error', (err) => this.log(`socket error: ${err.message}`));
        sock.on('close', () => this.onClose());
        this.log(`connected to ${this.host}:${this.port}`);
        this.startKeepAlive();
        resolve();
      });
    });
    return this.connecting;
  }

  startKeepAlive() {
    clearInterval(this.kaTimer);
    if (!this.keepAliveMs) return;
    // Ask the console to keep the connection open, then poke it now and then.
    this.send('scpmode keepalive ' + Math.max(this.keepAliveMs * 3, 10000)).catch(() => {});
    this.kaTimer = setInterval(() => this.send('devstatus runmode').catch(() => {}), this.keepAliveMs);
    this.kaTimer.unref?.();
  }

  onClose() {
    clearInterval(this.kaTimer);
    this.socket = null;
    const err = new RcpError('Connection to the console closed.');
    for (const c of this.inflight.splice(0)) { clearTimeout(c.timer); c.reject(err); }
    // Unsent commands will be sent after reconnecting.
    if (this.waiting.length) this.pump();
    this.log('disconnected');
  }

  onData(chunk) {
    this.buffer += chunk;
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      if (line.trim()) this.onLine(line);
    }
  }

  onLine(line) {
    const status = line.split(' ', 1)[0];
    if (status === 'NOTIFY') {
      const m = parseMeterLine(line);
      if (m) this.emit('meter', m);
      else this.emit('notify', parseReply(line));
      return;
    }
    const cmd = this.inflight.shift();
    if (!cmd) { this.log(`unexpected reply: ${line}`); return; }
    clearTimeout(cmd.timer);
    // OKM is the reply to mtrstart (meters); the meter data itself arrives as NOTIFY mtr lines.
    if (status === 'OK' || status === 'OKM') cmd.resolve(parseReply(line));
    else cmd.reject(new RcpError(`Console refused "${cmd.text}": ${line}`));
    this.pump();
  }

  /** Send one raw command line; resolves with the parsed reply. */
  send(text) {
    if (/[\r\n]/.test(text)) return Promise.reject(new RcpError('Commands cannot contain line breaks.'));
    return new Promise((resolve, reject) => {
      this.waiting.push({ text, resolve, reject });
      this.pump();
    });
  }

  async pump() {
    if (!this.waiting.length) return;
    try {
      await this.connect();
    } catch (err) {
      for (const c of this.waiting.splice(0)) c.reject(err);
      return;
    }
    while (this.waiting.length && this.inflight.length < this.window && this.connected) {
      const cmd = this.waiting.shift();
      cmd.timer = setTimeout(() => {
        // A missing reply means the order is lost: start over on a fresh connection.
        cmd.reject(new RcpError(`No reply from the console to "${cmd.text}".`));
        this.socket?.destroy();
      }, this.timeoutMs);
      this.inflight.push(cmd);
      this.socket.write(cmd.text + '\n');
    }
  }

  async get(address, x = 0, y = 0) {
    return this.send(`get ${address} ${x} ${y}`);
  }

  async set(address, x, y, value) {
    const v = typeof value === 'string' ? quote(value) : String(Math.round(value));
    return this.send(`set ${address} ${x} ${y} ${v}`);
  }

  close() {
    clearInterval(this.kaTimer);
    this.socket?.destroy();
    this.socket = null;
  }
}

/**
 * Meter values from a "NOTIFY mtr <address> [label] <hex> <hex> ..." line, one per channel.
 * Each is 0-127; 126 is 0 dB (full scale) and each step is 1 dB.
 */
export function parseMeterLine(line) {
  const t = tokenize(line);
  if (t[0]?.text !== 'NOTIFY' || t[1]?.text !== 'mtr') return null;
  const vals = t.slice(3).map((x) => x.text);
  if (vals.length && !/^[0-9a-f]+$/i.test(vals[0])) vals.shift(); // a label before the data
  return { address: t[2].text, values: vals.map((h) => parseInt(h, 16)).filter((v) => !Number.isNaN(v)) };
}

/**
 * Parse a reply line into { status, action, address, args, value, text }.
 * For get/set: args = [x, y], value = number or string, text = the console's own display text if any.
 */
export function parseReply(line) {
  const t = tokenize(line);
  const r = { status: t[0]?.text, action: t[1]?.text, address: t[2]?.text, raw: line, rest: t.slice(3) };
  if (r.action === 'get' || r.action === 'set') {
    r.args = [Number(t[3]?.text), Number(t[4]?.text)];
    const v = t[5];
    r.value = v === undefined ? undefined : v.quoted ? v.text : Number(v.text);
    r.text = t[6]?.text;
  } else {
    r.value = t[3] === undefined ? undefined : (t[3].quoted || isNaN(Number(t[3].text)) ? t[3].text : Number(t[3].text));
  }
  return r;
}
