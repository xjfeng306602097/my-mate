import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = process.argv[2];
const transport = new StdioClientTransport({ command: process.execPath, args: [
  fileURLToPath(new URL('../../src/desktop-driver-supervisor.mjs', import.meta.url)),
  JSON.stringify([process.execPath, [fileURLToPath(new URL('./desktop-driver-tree.mjs', import.meta.url)), directory], path.join(directory, 'paused')]),
], stderr: 'ignore' });
await transport.start();
process.send({ supervisor: transport.pid });
process.on('message', async mode => {
  if (mode !== 'drop-pipe') await transport.send({ jsonrpc: '2.0', method: 'notifications/my-mate/driver-shutdown' });
  await transport.close(); process.exit(0);
});
setInterval(() => {}, 1000);
