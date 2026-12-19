import { execFile, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { createMcpServer } from '../src/mcp/server';
import { importScript } from '../src/script/io';
import { replyText } from './helpers/read-text-failure';
import { temporaryReports } from './helpers/temporary-reports';

// Keep the tokens as JSON text all the way to the public entry. Number() would erase the defect.
function json(count: string, escaped: boolean, withExtras = false) {
  const control = escaped ? 'c\\u006fntrol' : 'control';
  const key = escaped ? 'loop\\u0043ount' : 'loopCount';
  const click = (id: string) => JSON.stringify({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
  const note = JSON.stringify('{"control":{"loopCount":1e-400}}');
  const metadata = `"metadata":{"control":{"loopCount":1e-400},"note":${note},"loopCount":9007199254740990.1},`;
  const pause = '{"id":"pause","type":"wait","source":"agent","params":{"durationMs":1.00000000000000001}},';
  return `{
    "schema":"electron-auto-test/step/v2", "app":{"name":"Queue"}, ${withExtras ? metadata : ''}
    "steps":[
      ${click('begin')},
      {"id":"queue","type":"repeat","source":"agent","control":{"kind":"sequence"},"children":[
        {"id":"batch","type":"repeat","source":"agent","${control}":{"kind":"while","${key}": ${count}},
         "children":[${click('submit')}]}
      ]},
      ${withExtras ? pause : ''}
      ${click('finish')}
    ]
  }`;
}

async function mcp(remainingWrites = 0) {
  const effects: string[] = [];
  const unexpected = () => { throw new Error('Unexpected adapter call'); };
  const adapter: CdpAdapter = {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget: unexpected,
    async click(locator) {
      effects.push(locator.css!);
      if (remainingWrites-- <= 0) throw new Error('Unexpected write');
    },
    fill: unexpected, hover: unexpected, select: unexpected, async wait() { effects.push('wait'); }, snapshot: unexpected,
    eval: unexpected, query: unexpected,
  };
  const server = createMcpServer({
    adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
  });
  const client = new Client({ name: 'loop-json', version: '1' });
  onTestFinished(async () => { await Promise.all([client.close(), server.close()]); });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  return {
    effects,
    load: (json: string) => client.callTool({ name: 'script.import', arguments: { json } }),
    run: (script: string) => client.callTool({ name: 'actions.execute_steps', arguments: { script } }),
  };
}

it.each([
  { token: '1e-400', escaped: false },
  { token: '9007199254740990.1', escaped: false },
  { token: '1.00000000000000001', escaped: true },
])('rejects $token in raw MCP JSON before any write (escaped=$escaped)', async ({ token, escaped }) => {
  const script = json(token, escaped);
  const { load, run, effects } = await mcp();
  for (const reply of [await load(script), await run(script)]) {
    expect.soft(reply.isError).toBe(true);
    expect.soft(replyText(reply)).toMatch(/loopCount|循环次数/);
  }
  expect(effects).toEqual([]);
});

it.each([
  { token: '2.0', count: 2, escaped: false },
  { token: '1e2', count: 100, escaped: true },
])('preserves exact integer $token and unrelated metadata, strings and numbers', async ({ token, count, escaped }) => {
  const script = json(token, escaped, true);
  const { load, run, effects } = await mcp(count + 2); // begin and finish surround the loop
  const imported = await load(script);
  expect(imported.isError, replyText(imported)).not.toBe(true);
  expect(JSON.parse(replyText(imported))).toEqual(JSON.parse(script));
  const executed = await run(script);
  expect(executed.isError, replyText(executed)).not.toBe(true);
  expect(JSON.parse(replyText(executed))).toMatchObject({ ok: true });
  expect(effects).toEqual(['#begin', ...Array(count).fill('#submit'), 'wait', '#finish']);
});

it('imports 8 MiB of escaped note text before an exact decimal count without overflowing the stack', () => {
  const note = '\\'.repeat(4 * 1024 * 1024);
  const script = json('2.0', false).replace('{', '{"note":' + JSON.stringify(note) + ',');
  const imported = importScript(script);
  // A mismatch must not dump the entire fixture into the test output.
  expect((imported as { note?: string }).note === note).toBe(true);
  expect(imported.steps[1].children?.[0].control?.loopCount).toBe(2);
});

const scratch = temporaryReports();
it.each(['2.0', '1e-400'])('checks %s in a UTF-8 readFileSync Buffer without hanging', async token => {
  const file = join(scratch, 'queue-' + token + '.json');
  await writeFile(file, json(token, false).replace('Queue', '收件箱'), 'utf8');
  // Keep the synchronous JS caller outside Vitest so a stalled scanner cannot block its own timeout.
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import { readFileSync } from 'node:fs';
    import { importScript } from './src/script/io.ts';
    const bytes = readFileSync(process.argv[1]);
    console.log('read', Buffer.isBuffer(bytes));
    function load() {
      let script;
      try {
        script = importScript(bytes);
      } catch (error) {
        console.log('rejected', error.message);
        return;
      }
      console.log(JSON.stringify([script.app.name, script.steps[1].children[0].control.loopCount]));
    }
    load();
  `, file], { encoding: 'utf8', windowsHide: true, timeout: 5_000, killSignal: 'SIGKILL' });
  const output = child.stdout.trim().split(/\r?\n/);
  expect(child.status, child.stderr || child.error?.message + ' after ' + output[0]).toBe(0);
  expect(output[0]).toBe('read true');
  if (token === '2.0') expect(output.slice(1)).toEqual([JSON.stringify(['收件箱', 2])]);
  else expect(output.slice(1).join(' ')).toMatch(/^rejected .*(loopCount|循环次数)/);
}, 10_000);

it.each([
  { title: 'escaped fractional count', body: json('1e-400', true), reason: /loopCount|循环次数/ },
  { title: 'duplicate step ID', body: json('2.0', false).replace('"id":"finish"', '"id":"begin"'), code: 1 },
  { title: 'malformed JSON', body: '{"steps":[', code: 2 },
])('CLI --script rejects $title before connecting to the target', async ({ body, code, reason }) => {
  const file = join(scratch, 'queue.json');
  await writeFile(file, body, 'utf8');
  // The owned loopback endpoint refuses CDP. Even a regression cannot reach a real application.
  const endpoint = createServer((_, res) => res.writeHead(400).end());
  let connections = 0;
  endpoint.on('connection', () => { connections++; });
  onTestFinished(async () => {
    if (endpoint.listening) await new Promise<void>(resolve => endpoint.close(() => resolve()));
  });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  const port = (endpoint.address() as AddressInfo).port;
  const loader = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
  const cli = fileURLToPath(new URL('../src/cli-main.ts', import.meta.url));
  const result = await new Promise<{ code: number | string; output: string }>((resolve, reject) => {
    execFile(process.execPath, ['--import', loader, cli, 'replay', '--script', file, '--port', String(port)],
      { cwd: scratch, windowsHide: true, timeout: 10_000, killSignal: 'SIGKILL' }, (error, stdout, stderr) => {
        if (error && (error.killed || typeof error.code !== 'number')) return reject(error);
        resolve({ code: error?.code ?? 0, output: stdout + stderr });
      });
  });
  expect(connections).toBe(0);
  if (code !== undefined) expect(result.code, result.output).toBe(code);
  else expect(result.code).not.toBe(0);
  if (reason) expect(result.output).toMatch(reason);
}, 15_000);
