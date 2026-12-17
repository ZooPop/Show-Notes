// The MCP tools Claude sees.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { KIND_NAMES, KINDS, describe } from './mixer.js';

const kindsHelp = 'input (mono input channels), stin (ST IN: 1L=1, 1R=2 ... 8R=16), mix, matrix, stereo, mono, dca';
const kind = z.enum(KIND_NAMES).describe(`Channel type: ${kindsHelp}`);
const number = z.number().int().min(1).optional().describe('Channel number, starting at 1. Leave out for stereo and mono.');
const level = z.union([z.number(), z.literal('-inf')]).describe('Level in dB (for example -10, 0, 5) or "-inf" for fully down');

const READ = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const BIG = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

export function createServer(mixer, { name = 'cl5' } = {}) {
  const server = new McpServer({ name, version: '0.1.0' }, {
    instructions:
      'These tools control a Yamaha CL-series digital mixing console that may be running a live show. ' +
      'Read before you write: check a channel (cl5_find_channel / cl5_get_channel) before changing it, and refer to channels by their names on the desk when talking to the user. ' +
      'Make the smallest change asked for. Prefer cl5_fade over big jumps on faders that are live. ' +
      'Recalling a scene changes the whole desk: only do it when the user asks for that scene. ' +
      '"Mute" on the CL means turning the channel\'s ON key off. ' +
      'Use cl5_meters to check signal; on a CL only mix and matrix meters are available, so to check a source, meter a mix it feeds.',
  });

  const tool = (id, config, fn) => server.registerTool(id, config, async (args) => {
    try {
      const result = await fn(args ?? {});
      return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result, null, 2) }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
  });

  const n = (k, num) => (KINDS[k].count === 1 ? 1 : num);
  const need = (k, num) => {
    if (KINDS[k].count !== 1 && num === undefined) throw new Error(`Say which ${KINDS[k].label} (number).`);
    return n(k, num);
  };

  // ---- reading ----

  tool('cl5_status', {
    title: 'Console status',
    description: 'Connect to the console and report its model, name, firmware, current scene, channel counts and the safety settings in force (read-only, maximum level, locked channels).',
    annotations: READ,
  }, () => mixer.info());

  tool('cl5_list_channels', {
    title: 'List channels',
    description: 'Name, ON (true = unmuted) and fader level in dB for a range of channels of one type. Use it for an overview of the desk.',
    inputSchema: { type: kind, from: z.number().int().min(1).optional(), to: z.number().int().min(1).optional() },
    annotations: READ,
  }, ({ type, from, to }) => mixer.list(type, from, to));

  tool('cl5_get_channel', {
    title: 'Read one channel',
    description: 'Everything these tools know about one channel: name, ON, fader, pan, head amp gain, colour.',
    inputSchema: { type: kind, number },
    annotations: READ,
  }, ({ type, number: num }) => mixer.channel(type, need(type, num)));

  tool('cl5_find_channel', {
    title: 'Find channels by name',
    description: 'Search every channel, mix, matrix and DCA for a name on the desk (for example "vox", "kick", "pastor", "IEM"). Case-insensitive, matches part of the name.',
    inputSchema: { name: z.string().min(1) },
    annotations: READ,
  }, ({ name }) => mixer.find(name));

  tool('cl5_get_sends', {
    title: 'Read sends',
    description: 'Send level and on/off from one channel to every mix (or every matrix). Use it to see what a channel is feeding, such as a monitor mix.',
    inputSchema: { type: kind, number, to: z.enum(['mix', 'matrix']).default('mix') },
    annotations: READ,
  }, ({ type, number: num, to }) => mixer.sends(type, need(type, num), to));

  tool('cl5_get_mute_groups', {
    title: 'Mute groups',
    description: 'Names of mute groups 1-8 and whether each one is muting.',
    annotations: READ,
  }, () => mixer.muteGroups());

  tool('cl5_get_scene', {
    title: 'Current scene',
    description: 'The current scene number and title, and whether it has been changed since it was recalled.',
    annotations: READ,
  }, async () => {
    const cur = await mixer.currentScene();
    const info = await mixer.sceneInfo(cur.number).catch(() => ({}));
    return { ...cur, title: info.title, comment: info.comment };
  });

  tool('cl5_list_scenes', {
    title: 'List scenes',
    description: 'Titles of the stored scenes in a range (at most 100 at a time). Empty slots are left out.',
    inputSchema: { from: z.number().int().min(0).max(300).default(1), to: z.number().int().min(0).max(300).default(50) },
    annotations: READ,
  }, async ({ from, to }) => {
    if (to - from > 99) to = from + 99;
    const out = [];
    for (let s = from; s <= to; s++) {
      const info = await mixer.sceneInfo(s).catch(() => null);
      if (info && (info.title || info.comment)) out.push(info);
    }
    return out;
  });

  tool('cl5_meters', {
    title: 'Read meters',
    description: 'Watch signal levels for a few seconds and report each channel\'s peak and current level in dBFS (0 = clipping, about -18 is a healthy average, -inf is silence), plus signal (above -60) and clipping flags. ' +
      'The CL/QL remote protocol offers mix and matrix meters (post ON); input meters are tried but most CL firmware refuses them. ' +
      'To check whether a source is getting through, meter the mix or matrix it is sent to.',
    inputSchema: {
      type: z.enum(['mix', 'matrix', 'stereo', 'mono', 'input', 'stin']).describe('Which meters'),
      seconds: z.number().min(0.2).max(10).default(1).describe('How long to watch; peaks are held over this time'),
      from: z.number().int().min(1).optional(),
      to: z.number().int().min(1).optional(),
    },
    annotations: READ,
  }, ({ type, seconds, from, to }) => mixer.meters(type, { seconds, from: from ?? 1, to }));

  tool('cl5_get_parameter', {
    title: 'Read any parameter',
    description: 'Read any console parameter by its remote-control address, such as MIXER:Current/InCh/Dyna2/Threshold. x and y are 0-based (x = channel index, y = second index such as the mix for a send).',
    inputSchema: { address: z.string(), x: z.number().int().min(0).default(0), y: z.number().int().min(0).default(0) },
    annotations: READ,
  }, async ({ address, x, y }) => {
    const r = await mixer.rawGet(address, x, y);
    return { address, x, y, value: r.value, display: r.text };
  });

  // ---- changing ----

  tool('cl5_set_fader', {
    title: 'Set fader',
    description: 'Move a fader straight to a level in dB. For a channel that is live in the room, cl5_fade is gentler.',
    inputSchema: { type: kind, number, level },
    annotations: WRITE,
  }, async ({ type, number: num, level: db }) => {
    const v = await mixer.setFader(type, need(type, num), db);
    return `${describe(type, n(type, num))} fader at ${v} dB.`;
  });

  tool('cl5_fade', {
    title: 'Fade fader',
    description: 'Move a fader smoothly to a level over a number of seconds (0.1-60). Returns when the move is done.',
    inputSchema: { type: kind, number, level, seconds: z.number().min(0.1).max(60) },
    annotations: WRITE,
  }, async ({ type, number: num, level: db, seconds }) => {
    const r = await mixer.fade(type, need(type, num), db, seconds);
    const what = describe(type, n(type, num));
    return r.interrupted ? `${what} fade stopped: another move on that fader took over.` : `${what} faded from ${r.from} to ${r.to} dB over ${seconds} s.`;
  });

  tool('cl5_set_on', {
    title: 'Mute or unmute',
    description: 'Turn a channel\'s ON key on (unmute, on: true) or off (mute, on: false).',
    inputSchema: { type: kind, number, on: z.boolean() },
    annotations: WRITE,
  }, async ({ type, number: num, on }) => {
    await mixer.setOn(type, need(type, num), on);
    return `${describe(type, n(type, num))} ${on ? 'ON (unmuted)' : 'OFF (muted)'}.`;
  });

  tool('cl5_set_send', {
    title: 'Set send',
    description: 'Set the send from a channel to a mix or matrix: level in dB and/or on/off. Inputs and ST IN send to mixes; inputs, ST IN, mixes, stereo and mono send to matrices.',
    inputSchema: {
      type: kind, number,
      to: z.enum(['mix', 'matrix']),
      to_number: z.number().int().min(1).describe('Which mix or matrix'),
      level: level.optional(),
      on: z.boolean().optional(),
    },
    annotations: WRITE,
  }, async ({ type, number: num, to, to_number, level: db, on }) => {
    if (db === undefined && on === undefined) throw new Error('Give a level, on, or both.');
    const r = await mixer.setSend(type, need(type, num), to, to_number, { db, on });
    return `${describe(type, n(type, num))} → ${describe(to, to_number)}: ${JSON.stringify(r)}`;
  });

  tool('cl5_set_pan', {
    title: 'Set pan',
    description: 'Pan an input, ST IN or mix to the stereo bus: -63 is hard left, 0 centre, 63 hard right.',
    inputSchema: { type: kind, number, pan: z.number().int().min(-63).max(63) },
    annotations: WRITE,
  }, async ({ type, number: num, pan }) => `${describe(type, n(type, num))} pan ${await mixer.setPan(type, need(type, num), pan)}.`);

  tool('cl5_set_gain', {
    title: 'Set head amp gain',
    description: 'Set the analog head amp gain of an input or ST IN channel, -6 to +66 dB. Gain changes are loud: change it in small steps.',
    inputSchema: { type: kind, number, gain_db: z.number() },
    annotations: WRITE,
  }, async ({ type, number: num, gain_db }) => `${describe(type, n(type, num))} gain ${await mixer.setGain(type, need(type, num), gain_db)} dB.`);

  tool('cl5_set_name', {
    title: 'Rename channel',
    description: 'Change a channel\'s name on the desk (8 characters at most).',
    inputSchema: { type: kind, number, name: z.string().max(8) },
    annotations: WRITE,
  }, async ({ type, number: num, name }) => {
    await mixer.setName(type, need(type, num), name);
    return `${describe(type, n(type, num))} is now named "${name}".`;
  });

  tool('cl5_set_mute_group', {
    title: 'Mute group',
    description: 'Engage (muting: true) or release (muting: false) a mute group, 1-8.',
    inputSchema: { group: z.number().int().min(1).max(8), muting: z.boolean() },
    annotations: WRITE,
  }, async ({ group, muting }) => {
    await mixer.setMuteGroup(group, muting);
    return `Mute group ${group} ${muting ? 'engaged' : 'released'}.`;
  });

  tool('cl5_recall_scene', {
    title: 'Recall scene',
    description: 'Recall a stored scene by number. This changes the whole desk (subject to the scene\'s Recall Safe and Focus settings). Only use it when the user asks for that scene.',
    inputSchema: { scene: z.number().int().min(0).max(300) },
    annotations: BIG,
  }, async ({ scene }) => {
    const cur = await mixer.recallScene(scene);
    return `Recalled scene ${scene}. Current scene: ${cur.number}.`;
  });

  tool('cl5_set_parameter', {
    title: 'Change any parameter',
    description: 'Set any console parameter by its remote-control address (only when the server was started with CL5_ALLOW_RAW=1). Values are the console\'s raw integers (dB × 100 for levels) or strings.',
    inputSchema: {
      address: z.string(),
      x: z.number().int().min(0).default(0),
      y: z.number().int().min(0).default(0),
      value: z.union([z.number(), z.string()]),
    },
    annotations: BIG,
  }, async ({ address, x, y, value }) => {
    const r = await mixer.rawSet(address, x, y, value);
    return { address, x, y, value: r.value, display: r.text };
  });

  return server;
}
