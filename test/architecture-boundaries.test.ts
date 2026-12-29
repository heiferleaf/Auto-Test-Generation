import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import Module from 'node:module';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import type { Script } from '../src/types/step';

const script: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '收件箱' },
  steps: [{ id: 'open', type: 'click', source: 'agent', locator: { testId: 'open-message' } }],
};
const unexpected = () => { throw new Error('Unexpected adapter operation'); };

function standaloneAdapter(playback: KernelAdapter['playback']): KernelAdapter {
  return {
    connect: unexpected, disconnect: unexpected, getConnectionState: () => ({ connected: true }),
    listTargets: () => [{ id: 'inbox', type: 'page', title: '收件箱', isMain: true }],
    selectTarget: unexpected, click: unexpected, fill: unexpected, select: unexpected,
    hover: unexpected, query: unexpected, wait: unexpected, eval: unexpected, snapshot: unexpected,
    startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
    screenshot: unexpected, locateVisual: unexpected, playback,
  };
}

async function checkMcp() {
  const { createMcpServer } = await import('../src/mcp/server');
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
  const { CallToolResultSchema } = await import('@modelcontextprotocol/sdk/types.js');
  const server = createMcpServer({
    adapter: standaloneAdapter(unexpected), loadScript: unexpected,
    launchTarget: unexpected, stopTarget: unexpected, startWorkbench: unexpected, stopWorkbench: unexpected,
  });
  const client = new Client({ name: 'standalone-script', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(remote);
    await client.connect(local);
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === 'script.export'));
    const result = CallToolResultSchema.parse(await client.callTool({ name: 'script.export', arguments: { script } }));
    const part = result.content[0];
    assert.equal(part.type, 'text');
    assert.ok(!result.isError, part.text);
    assert.deepEqual(JSON.parse(JSON.parse(part.text).json), script);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
}

async function checkScript() {
  const { readScriptArg } = await import('../src/mcp/script-delivery');
  assert.deepEqual(readScriptArg({ script: JSON.stringify(script) }), script);
  assert.throws(() => readScriptArg({ script: { app: script.app, steps: script.steps } }));
}

async function checkSession() {
  const { KernelSession } = await import('../src/session/kernel-session');
  const deliveries: string[][] = [];
  const adapter = standaloneAdapter(async input => {
    deliveries.push(input.steps.map(step => step.id));
    return { ok: true };
  });
  const session = new KernelSession(adapter, () => {});
  try {
    assert.equal((await session.playback(script)).ok, true);
    assert.deepEqual(deliveries, [['open']]);
    assert.equal(session.state.run?.status, 'passed');
  } finally { session.dispose(); }
}

const probes = {
  mcp: checkMcp, script: checkScript, session: checkSession,
  async adapter() {
    const { PlaywrightCdpAdapter } = await import('../src/cdp/adapter');
    assert.equal(typeof PlaywrightCdpAdapter, 'function');
  },
  async control() {
    await import('playwright');
    await import('../src/cdp/adapter');
    await import('../src/ui/ws-kernel');
  },
};

// Observe completed loads without blocking imports or rewriting the dependency graph.
async function observe(probe: keyof typeof probes) {
  if (!('registerHooks' in Module && typeof Module.registerHooks === 'function')) throw new Error('Node module hooks unavailable');
  const source = new URL('../src/', import.meta.url).pathname;
  const seen = new Map<string, string>();
  const hooks = Module.registerHooks({
    load(url: string, context: unknown, next: (url: string, context: unknown) => unknown) {
      const loaded = next(url, context);
      if (url.startsWith('file:')) {
        const path = new URL(url).pathname;
        const kind = path.startsWith(source + 'ui/') ? 'ui'
          : path === source + 'cdp/adapter.ts' ? 'adapter'
          : /\/node_modules\/playwright(?:-core)?\//.test(path) ? 'playwright' : undefined;
        if (kind && !seen.has(kind)) seen.set(kind, path);
      }
      return loaded;
    },
  });
  try { await probes[probe](); }
  finally { hooks.deregister(); }
  return Object.fromEntries(seen);
}

if (process.argv[2] === '--probe-dependencies') {
  const seen = await observe(process.argv[3] as keyof typeof probes);
  process.stdout.write(JSON.stringify(seen));
} else {
  const { expect, it, onTestFinished } = await import('vitest');
  // Each entry point needs a cold module cache, including the positive control.
  it.runIf('registerHooks' in Module).each(Object.keys(probes))('独立 Node 进程的实际加载边界 %s', async name => {
    const child = new AbortController();
    onTestFinished(() => child.abort());
    const { stdout } = await promisify(execFile)(process.execPath, [
      '--import', 'tsx', fileURLToPath(import.meta.url), '--probe-dependencies', name,
    ], { windowsHide: true, encoding: 'utf8', signal: child.signal });
    const seen = JSON.parse(stdout);
    if (name === 'control') expect(Object.keys(seen).sort()).toEqual(['adapter', 'playwright', 'ui']);
    else if (name === 'adapter') expect(seen).not.toHaveProperty('ui');
    else expect(seen).toEqual({});
  }, 15_000);
}
