import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startSim } from '../sim.js';
import { RcpClient, parseReply, tokenize, parseMeterLine } from '../src/rcp.js';
import { Mixer, parseLocks, dbToRaw, rawToDb, meterToDb } from '../src/mixer.js';
import { createServer } from '../src/server.js';

let sim;
const rigs = [];

async function rig(opts = {}, port = sim.port) {
  const rcp = new RcpClient({ host: '127.0.0.1', port, keepAliveMs: 0 });
  const mixer = new Mixer(rcp, opts);
  const server = createServer(mixer);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(b);
  const call = async (name, args = {}) => {
    const r = await client.callTool({ name, arguments: args });
    const text = r.content[0].text;
    let data; try { data = JSON.parse(text); } catch { data = text; }
    return { error: !!r.isError, data, text };
  };
  const r = { rcp, mixer, client, call };
  rigs.push(r);
  return r;
}

before(async () => { sim = await startSim({ port: 0, quiet: true }); });
after(async () => {
  for (const r of rigs) { await r.client.close(); r.rcp.close(); }
  await sim.close();
});

test('parses replies, including quoted names with spaces', () => {
  assert.deepEqual(tokenize('OK get X 0 0 "ch 1"').map((t) => t.text), ['OK', 'get', 'X', '0', '0', 'ch 1']);
  const r = parseReply('OK set MIXER:Current/InCh/Fader/Level 3 0 -1000 "-10.00"');
  assert.equal(r.value, -1000);
  assert.deepEqual(r.args, [3, 0]);
  assert.equal(r.text, '-10.00');
  assert.equal(parseReply('OK get MIXER:Current/InCh/Label/Name 0 0 "Vox 1"').value, 'Vox 1');
});

test('dB conversion', () => {
  assert.equal(dbToRaw(-10), -1000);
  assert.equal(dbToRaw('-inf'), -32768);
  assert.equal(dbToRaw(-200), -32768);
  assert.throws(() => dbToRaw(11), /maximum/);
  assert.throws(() => dbToRaw(3, 0), /maximum/);
  assert.equal(rawToDb(-32768), '-inf');
  assert.equal(rawToDb(250), 2.5);
});

test('lock lists', () => {
  const l = parseLocks('mix:1-4, stereo, input:47;48');
  assert.ok(l('mix', 3));
  assert.ok(!l('mix', 5));
  assert.ok(l('stereo', 1));
  assert.ok(l('input', 48));
  assert.ok(!l('input', 46));
  assert.throws(() => parseLocks('bus:1'), /unknown channel type/);
});

test('lists the tools', async () => {
  const { client } = await rig();
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ['cl5_status', 'cl5_set_fader', 'cl5_fade', 'cl5_set_on', 'cl5_recall_scene', 'cl5_find_channel']) assert.ok(names.includes(n), n);
});

test('status reports the console', async () => {
  const { call } = await rig();
  const r = await call('cl5_status');
  assert.equal(r.error, false, r.text);
  assert.equal(r.data.product, 'CL5');
  assert.equal(r.data.channelCounts.input, 72);
});

test('finds channels by name and reads one', async () => {
  const { call } = await rig();
  const hits = (await call('cl5_find_channel', { name: 'vox' })).data;
  assert.deepEqual(hits.map((h) => [h.type, h.number]), [['input', 7], ['input', 8], ['mix', 3]]);
  const ch = (await call('cl5_get_channel', { type: 'input', number: 9 })).data;
  assert.equal(ch.name, 'Pastor');
  assert.equal(ch.on, true);
  assert.equal(ch.faderDb, '-inf');
});

test('sets faders, mutes, pan, gain and names', async () => {
  const { call } = await rig();
  assert.equal((await call('cl5_set_fader', { type: 'input', number: 1, level: -5 })).error, false);
  assert.equal(sim.read('MIXER:Current/InCh/Fader/Level', 0, 0), -500);
  await call('cl5_set_on', { type: 'input', number: 2, on: false });
  assert.equal(sim.read('MIXER:Current/InCh/Fader/On', 1, 0), 0);
  await call('cl5_set_pan', { type: 'input', number: 3, pan: -63 });
  assert.equal(sim.read('MIXER:Current/InCh/ToSt/Pan', 2, 0), -63);
  await call('cl5_set_gain', { type: 'input', number: 3, gain_db: 32 });
  assert.equal(sim.read('MIXER:Current/InCh/Port/HA/Gain', 2, 0), 3200);
  await call('cl5_set_name', { type: 'input', number: 10, name: 'Choir' });
  assert.equal(sim.read('MIXER:Current/InCh/Label/Name', 9, 0), 'Choir');
  // stereo moves L and R
  await call('cl5_set_fader', { type: 'stereo', level: 0 });
  assert.equal(sim.read('MIXER:Current/St/Fader/Level', 0, 0), 0);
  assert.equal(sim.read('MIXER:Current/St/Fader/Level', 1, 0), 0);
  // mono is St index 2
  await call('cl5_set_on', { type: 'mono', on: false });
  assert.equal(sim.read('MIXER:Current/St/Fader/On', 2, 0), 0);
});

test('sends', async () => {
  const { call } = await rig();
  const r = await call('cl5_set_send', { type: 'input', number: 7, to: 'mix', to_number: 3, level: -3, on: true });
  assert.equal(r.error, false, r.text);
  assert.equal(sim.read('MIXER:Current/InCh/ToMix/Level', 6, 2), -300);
  const sends = (await call('cl5_get_sends', { type: 'input', number: 7 })).data;
  assert.equal(sends.length, 24);
  assert.equal(sends[2].levelDb, -3);
  assert.equal((await call('cl5_set_send', { type: 'dca', number: 1, to: 'mix', to_number: 1, level: 0 })).error, true);
});

test('fades over time', async () => {
  const { call } = await rig();
  await call('cl5_set_fader', { type: 'dca', number: 2, level: -40 });
  const t0 = Date.now();
  const r = await call('cl5_fade', { type: 'dca', number: 2, level: 0, seconds: 0.5 });
  assert.equal(r.error, false, r.text);
  assert.ok(Date.now() - t0 >= 400);
  assert.equal(sim.read('MIXER:Current/DCA/Fader/Level', 1, 0), 0);
});

test('scenes', async () => {
  const { call } = await rig();
  const list = (await call('cl5_list_scenes', { from: 0, to: 10 })).data;
  assert.deepEqual(list.map((s) => s.title), ['Initial Data', 'Preshow', 'Service', 'Band']);
  const r = await call('cl5_recall_scene', { scene: 3 });
  assert.equal(r.error, false, r.text);
  assert.equal(sim.scene, 3);
  assert.equal((await call('cl5_get_scene')).data.title, 'Band');
  assert.equal((await call('cl5_recall_scene', { scene: 99 })).error, true);
});

test('read-only mode blocks every change', async () => {
  const { call } = await rig({ readOnly: true });
  const before = sim.read('MIXER:Current/InCh/Fader/Level', 4, 0);
  const r = await call('cl5_set_fader', { type: 'input', number: 5, level: 0 });
  assert.equal(r.error, true);
  assert.match(r.text, /Read-only/);
  assert.equal(sim.read('MIXER:Current/InCh/Fader/Level', 4, 0), before);
  assert.equal((await call('cl5_recall_scene', { scene: 1 })).error, true);
  assert.equal((await call('cl5_get_channel', { type: 'input', number: 5 })).error, false);
});

test('locked channels and the level cap', async () => {
  const { call } = await rig({ locks: parseLocks('mix:1-4,stereo'), maxDb: 0 });
  assert.match((await call('cl5_set_fader', { type: 'mix', number: 2, level: -10 })).text, /locked/);
  assert.match((await call('cl5_set_on', { type: 'stereo', on: false })).text, /locked/);
  // a send INTO a locked monitor mix is refused too
  assert.match((await call('cl5_set_send', { type: 'input', number: 1, to: 'mix', to_number: 1, level: 0 })).text, /locked/);
  assert.equal((await call('cl5_set_fader', { type: 'mix', number: 5, level: -10 })).error, false);
  assert.match((await call('cl5_set_fader', { type: 'input', number: 1, level: 5 })).text, /maximum/);
});

test('raw parameters', async () => {
  const { call } = await rig();
  const g = await call('cl5_get_parameter', { address: 'MIXER:Current/InCh/Dyna2/Threshold', x: 0 });
  assert.equal(g.data.value, -80);
  assert.match((await call('cl5_set_parameter', { address: 'MIXER:Current/InCh/Dyna2/Threshold', x: 0, value: -200 })).text, /CL5_ALLOW_RAW/);
  const { call: call2 } = await rig({ allowRaw: true });
  assert.equal((await call2('cl5_set_parameter', { address: 'MIXER:Current/InCh/Dyna2/Threshold', x: 0, value: -200 })).error, false);
  assert.equal(sim.read('MIXER:Current/InCh/Dyna2/Threshold', 0, 0), -200);
  assert.equal((await call('cl5_get_parameter', { address: 'devinfo productname; set X' })).error, true);
});

test('bad channel numbers get a clear error', async () => {
  const { call } = await rig({ model: 'CL1' });
  assert.match((await call('cl5_set_fader', { type: 'input', number: 60, level: 0 })).text, /1-48/);
  assert.match((await call('cl5_set_fader', { type: 'mix', level: 0 })).text, /Say which Mix/);
});

test('reconnects after the console drops the connection', async () => {
  const { call, rcp } = await rig();
  await call('cl5_get_channel', { type: 'input', number: 1 });
  rcp.socket.destroy();
  await new Promise((r) => setTimeout(r, 20));
  const r = await call('cl5_get_channel', { type: 'input', number: 1 });
  assert.equal(r.error, false, r.text);
});

test('unreachable console gives a helpful error', async () => {
  const rcp = new RcpClient({ host: '127.0.0.1', port: 1, keepAliveMs: 0, timeoutMs: 500 });
  await assert.rejects(rcp.get('MIXER:Current/InCh/Fader/Level', 0, 0), /Cannot reach the console/);
  rcp.close();
});

test('parses meter lines', () => {
  assert.deepEqual(parseMeterLine('NOTIFY mtr MIXER:Current/Mix/PostOn mtr 7e 72 00'), { address: 'MIXER:Current/Mix/PostOn', values: [126, 114, 0] });
  assert.deepEqual(parseMeterLine('NOTIFY mtr MIXER:Current/Mix/PostOn 7e 00').values, [126, 0]);
  assert.equal(parseMeterLine('NOTIFY set MIXER:Current/InCh/Fader/Level 0 0 0'), null);
  assert.equal(meterToDb(126), 0);
  assert.equal(meterToDb(108), -18);
  assert.equal(meterToDb(0), '-inf');
});

test('mix and matrix meters', async () => {
  const { call } = await rig();
  sim.values.set('MIXER:Current/Mix/Fader/On 2 0', 1);
  const r = await call('cl5_meters', { type: 'mix', seconds: 0.5 });
  assert.equal(r.error, false, r.text);
  const [m1, m2, m3, m4] = r.data.channels;
  assert.equal(r.data.channels.length, 24);
  assert.equal(m1.name, 'IEM Drm');
  assert.ok(m1.signal && !m1.clipping && m1.peakDb <= -12 && m1.peakDb >= -16, JSON.stringify(m1));
  assert.ok(m2.clipping);
  assert.equal(m3.peakDb <= -18 && m3.signal, true);
  assert.equal(m4.signal, false);
  assert.equal(m4.peakDb, '-inf');
  // post ON: a muted mix reads silence
  sim.values.set('MIXER:Current/Mix/Fader/On 0 0', 0);
  const muted = await call('cl5_meters', { type: 'mix', seconds: 0.3, from: 1, to: 1 });
  assert.equal(muted.data.channels.length, 1);
  assert.equal(muted.data.channels[0].signal, false);
  sim.values.set('MIXER:Current/Mix/Fader/On 0 0', 1);
  const mt = await call('cl5_meters', { type: 'matrix', seconds: 0.3 });
  assert.equal(mt.data.channels[0].peakDb <= -20, true);
});

test('meters longer than one console stream are renewed', async () => {
  const { call } = await rig();
  const r = await call('cl5_meters', { type: 'matrix', seconds: 6 });
  assert.equal(r.error, false, r.text);
  assert.equal(r.data.channels[0].signal, true);
});

test('input meters: a clear refusal on a CL, readings where the console offers them', async () => {
  const { call } = await rig();
  const r = await call('cl5_meters', { type: 'input', seconds: 0.3 });
  assert.equal(r.error, true);
  assert.match(r.text, /Mix and Matrix meters only/);

  const sim2 = await startSim({ port: 0, quiet: true, inputMeters: true });
  try {
    const { call: call2 } = await rig({}, sim2.port);
    const ok = await call2('cl5_meters', { type: 'input', seconds: 0.3, from: 1, to: 12 });
    assert.equal(ok.error, false, ok.text);
    assert.equal(ok.data.channels[8].name, 'Pastor');
    assert.equal(ok.data.channels[8].signal, true);
    assert.equal(ok.data.channels[11].signal, false);
  } finally {
    for (const r of rigs.splice(-1)) { await r.client.close(); r.rcp.close(); }
    await sim2.close();
  }
});
