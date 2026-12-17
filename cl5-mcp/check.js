#!/usr/bin/env node
// Check that this computer can reach the CL console, step by step.
// Only reads from the console; changes nothing.
//
//   node check.js 192.168.0.128

import os from 'node:os';
import net from 'node:net';
import { RcpClient, RCP_PORT } from './src/rcp.js';
import { Mixer } from './src/mixer.js';

const host = process.argv[2] || process.env.CL5_HOST;
const port = Number(process.argv[3] || process.env.CL5_PORT) || RCP_PORT;
const ok = (s) => console.log(`  ✔ ${s}`);
const bad = (s) => console.log(`  ✘ ${s}`);
const info = (s) => console.log(`    ${s}`);

if (!host) {
  console.log('Usage: node check.js <console IP address>   (find it on the CL5 under SETUP > NETWORK)');
  process.exit(1);
}

const toInt = (ip) => ip.split('.').reduce((a, b) => (a << 8) + Number(b), 0) >>> 0;
const sameSubnet = (a, b, mask) => ((toInt(a) & toInt(mask)) >>> 0) === ((toInt(b) & toInt(mask)) >>> 0);

console.log(`\nChecking the console at ${host}:${port}\n`);

// 1. This computer's addresses
console.log('1. This computer\'s network addresses');
const addrs = Object.entries(os.networkInterfaces())
  .flatMap(([name, list]) => (list ?? []).filter((a) => a.family === 'IPv4' && !a.internal).map((a) => ({ name, ...a })));
if (!addrs.length) bad('No network connection found. Plug in the cable or join the Wi-Fi.');
let match = null;
for (const a of addrs) {
  const same = /^\d+\.\d+\.\d+\.\d+$/.test(host) && sameSubnet(a.address, host, a.netmask);
  info(`${a.name}: ${a.address} (mask ${a.netmask})${same ? '  <- same range as the console' : ''}`);
  if (same) match = a;
}
if (host.startsWith('127.')) ok('Console address is this computer itself (the simulator).');
else if (match) ok(`This computer has an address in the console's range (${match.address}).`);
else if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
  bad(`None of this computer's addresses is in the same range as ${host}.`);
  info(`Give this computer a fixed address like ${host.split('.').slice(0, 3).join('.')}.50, mask 255.255.255.0,`);
  info('on the network adapter that is plugged into the console\'s switch (or joined to the iPad\'s Wi-Fi).');
}
if (addrs.some((a) => a.address.startsWith('169.254.'))) {
  info('A 169.254.x.x address means nothing on that network handed out an address: set one by hand as above.');
}

// 2. Reach the remote port
console.log('\n2. Connecting to the console\'s remote control port');
const reached = await new Promise((resolve) => {
  const s = net.createConnection({ host, port });
  const t = setTimeout(() => { s.destroy(); resolve('timeout'); }, 3000);
  s.once('connect', () => { clearTimeout(t); s.destroy(); resolve('ok'); });
  s.once('error', (e) => { clearTimeout(t); resolve(e.code || e.message); });
});
if (reached === 'ok') ok(`Port ${port} is open.`);
else {
  bad(`Could not connect (${reached}).`);
  if (reached === 'timeout' || reached === 'EHOSTUNREACH' || reached === 'ENETUNREACH') {
    info('Nothing answered at that address. Check the IP on the CL5 (SETUP > NETWORK), the cable or Wi-Fi,');
    info('and that this computer is on the control network (NETWORK port / iPad), not the Dante network.');
  } else if (reached === 'ECONNREFUSED') {
    info('Something is at that address but refused the connection: it may not be the console, or another');
    info('device has the same IP. Check the address on the CL5 itself.');
  }
  info('A firewall or VPN on this computer can also block it: try with the VPN off.');
  process.exit(1);
}

// 3. Talk to it
console.log('\n3. Asking the console about itself');
const rcp = new RcpClient({ host, port, keepAliveMs: 0 });
const mixer = new Mixer(rcp, { readOnly: true });
try {
  const product = (await rcp.send('devinfo productname')).value;
  ok(`It answered: ${product}`);
  const name = await rcp.send('devinfo devicename').then((r) => r.value, () => null);
  const fw = await rcp.send('devinfo version').then((r) => r.value, () => null);
  if (name) info(`Name: ${name}`);
  if (fw) info(`Firmware: ${fw}`);
  const ch = await mixer.list('input', 1, 4);
  ok(`Read inputs 1-4: ${ch.map((c) => `${c.number} "${c.name}" ${c.faderDb} dB${c.on ? '' : ' (off)'}`).join(', ')}`);
  const sc = await mixer.currentScene().catch(() => null);
  if (sc) ok(`Current scene: ${sc.number}`);
} catch (err) {
  bad(err.message);
  rcp.close();
  process.exit(1);
}

// 4. Meters
console.log('\n4. Meters');
try {
  const m = await mixer.meters('mix', { seconds: 1, from: 1, to: 24 });
  const live = m.channels.filter((c) => c.signal);
  ok(`Mix meters work. ${live.length ? 'Signal on: ' + live.map((c) => `${c.name ?? 'Mix ' + c.number} (${c.peakDb} dBFS)`).join(', ') : 'No mix has signal right now.'}`);
} catch (err) {
  bad(`Mix meters: ${err.message}`);
  info('Everything else works; only metering is affected. Please report this message.');
}
try {
  await mixer.meters('input', { seconds: 0.5, from: 1, to: 1 });
  ok('This console also sends input meters.');
} catch {
  info('Input meters are not offered by this console (expected on a CL).');
}

rcp.close();
console.log(`\nAll good. Use CL5_HOST=${host} in the Claude config.\n`);
