#!/usr/bin/env node
// CL5 MCP server: lets Claude (Claude Desktop, Claude Code) control a Yamaha CL console.
// Settings come from environment variables; see README.md.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { RcpClient, RCP_PORT } from './src/rcp.js';
import { Mixer, parseLocks, MAX_DB } from './src/mixer.js';
import { createServer } from './src/server.js';

const env = process.env;
const flag = (v) => /^(1|true|yes|on)$/i.test(v ?? '');
// stdout carries the MCP conversation, so every log line goes to stderr.
const log = (msg) => process.stderr.write(`[cl5] ${msg}\n`);

if (!env.CL5_HOST) {
  log('CL5_HOST is not set. Set it to the IP address of the console (SETUP > NETWORK on the CL5).');
}

const rcp = new RcpClient({
  host: env.CL5_HOST || '192.168.0.128',
  port: Number(env.CL5_PORT) || RCP_PORT,
  log,
});

const mixer = new Mixer(rcp, {
  model: (env.CL5_MODEL || 'CL5').toUpperCase(),
  readOnly: flag(env.CL5_READ_ONLY),
  maxDb: env.CL5_MAX_DB !== undefined && env.CL5_MAX_DB !== '' ? Math.min(Number(env.CL5_MAX_DB), MAX_DB) : MAX_DB,
  locks: parseLocks(env.CL5_LOCK || ''),
  allowRaw: flag(env.CL5_ALLOW_RAW),
});

const server = createServer(mixer);
await server.connect(new StdioServerTransport());
log(`ready: console ${rcp.host}:${rcp.port}${mixer.readOnly ? ', READ-ONLY' : ''}${mixer.locked.empty ? '' : `, locked: ${mixer.locked.spec}`}, max ${mixer.maxDb} dB`);

const stop = () => { rcp.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
process.stdin.on('close', stop);
