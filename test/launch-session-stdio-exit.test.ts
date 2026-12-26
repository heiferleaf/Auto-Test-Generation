import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { expect, it, vi } from 'vitest';
import { browserCommand } from '../src/mcp/target-process';
import { replyText } from './helpers/read-text-failure';

const root = fileURLToPath(new URL('../', import.meta.url));

// The target override points at Node. Add the controlled CDP script to its
// arguments without changing detached, stdio, ref/unref or the returned handle.
// Hide only the fixture's console. No installed desktop application is needed.
const substitute = `
  import cp from 'node:child_process';
  import { realpathSync, writeFileSync } from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  import { join } from 'node:path';
  const spawn = cp.spawn;
  cp.spawn = (exe, args, options) => {
    if (!Array.isArray(args) || !args.some(arg => arg.startsWith('--remote-debugging-port='))) {
      return spawn(exe, args, options);
    }
    if (realpathSync(exe).toLowerCase() !== realpathSync(process.execPath).toLowerCase()
        || !args.includes('--remote-debugging-port=' + process.env.HANDOFF_PORT)) {
      throw new Error('Refusing a target outside the controlled fixture');
    }
    const child = spawn(process.execPath, [process.env.HANDOFF_SCRIPT, ...args], { ...options, windowsHide: true });
    writeFileSync(join(process.env.HANDOFF_DIR, 'spawned.pid'), String(child.pid));
    return child;
  };
  syncBuiltinESMExports();
`;
const preload = 'data:text/javascript;base64,' + Buffer.from(substitute).toString('base64');

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

it.runIf(process.platform === 'win32')('exits on stdio EOF while its explicitly launched target remains usable', async () => {
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), 'atg-stdio-launch-'));
  const identity = await lstat(dir, { bigint: true });
  const file = (name: string) => join(dir, name);
  const client = new Client({ name: 'stdio-launch-lifecycle', version: '1' });
  const server = spawn(process.execPath, ['--import', preload, '--import', 'tsx', 'src/mcp/main.ts'], {
    cwd: root, windowsHide: true, stdio: 'pipe',
    env: {
      ...process.env, TMP: dir, TEMP: dir, VSCODE_EXE: process.execPath, ATG_TARGET_EXE: process.execPath,
      HANDOFF_SCRIPT: join(root, 'test/fixtures/launcher-handoff.cjs'), HANDOFF_DIR: dir,
      HANDOFF_ROLE: 'browser', HANDOFF_MODE: 'normal', HANDOFF_PORT: String(port),
    },
  });
  let diagnostics = '';
  server.stderr.on('data', data => { diagnostics = (diagnostics + String(data)).slice(-4096); });
  try {
    // Use raw streams so no SDK transport can send a fallback termination
    // signal to the MCP server while we are testing its response to EOF.
    await client.connect(new StdioServerTransport(server.stdout, server.stdin), { timeout: 12_000 });
    const reply = await client.callTool({ name: 'launch-target', arguments: { name: 'vscode', port } },
      undefined, { timeout: 25_000 });
    const text = replyText(reply);
    expect(reply.isError, text).not.toBe(true);
    expect(JSON.parse(text)).toMatchObject({ name: 'vscode', port });
    const pid = Number(await readFile(file('spawned.pid'), 'utf8'));
    expect(pid).toBeGreaterThan(0);
    expect(JSON.parse(await readFile(file('browser.json'), 'utf8'))).toMatchObject({ pid, parent: server.pid });
    async function verifyTarget() {
      expect(alive(pid)).toBe(true);
      expect(await browserCommand(port, 'SystemInfo.getProcessInfo')).toMatchObject({
        processInfo: [{ type: 'browser', id: pid }],
      });
      expect(existsSync(file('browser.close'))).toBe(false);
    }
    await verifyTarget();
    expect(server.exitCode ?? server.signalCode).toBeNull();
    server.stdin.end();
    await vi.waitFor(() => expect(server.exitCode, diagnostics).toBe(0), { timeout: 8000 });
    expect(server.signalCode).toBeNull();
    await verifyTarget();
  } finally {
    try { await client.close(); }
    finally {
      await writeFile(file('cleanup'), '');
      if (server.pid && (server.exitCode ?? server.signalCode) === null) server.kill();
      await vi.waitFor(() => {
        if (server.pid) expect(server.exitCode ?? server.signalCode).not.toBeNull();
      }, { timeout: 5000 });
      if (existsSync(file('spawned.pid'))) {
        const pid = Number(await readFile(file('spawned.pid'), 'utf8'));
        await vi.waitFor(() => expect(alive(pid)).toBe(false), { timeout: 5000 });
      }
      const current = await lstat(dir, { bigint: true });
      if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error('Replaced stdio fixture directory ' + dir);
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}, 60_000);
