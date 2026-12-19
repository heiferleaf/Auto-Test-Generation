import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter, type CdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { runAssertion } from '../src/executor/assert';
import { runScript } from '../src/executor/executor';
import { createMcpServer } from '../src/mcp/server';
import { createLiveSession } from '../src/mcp/session';
import type { Assertion, Locator, Script, Step } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { replyText } from './helpers/read-text-failure';

const caption = '订单凭证'.repeat(50);
const locator = { role: 'button', text: caption, textExact: true };
const preview = { role: 'button', tag: 'button', text: caption, name: caption, visible: true };

function branch(condition: Assertion): Script {
  const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
  return {
    schema: 'electron-auto-test/step/v2', app: { name: '订单' },
    steps: [
      { id: 'route', type: 'repeat', source: 'agent', control: { kind: 'if', condition },
        children: [click('release'), click('hold')] },
      click('finish'),
    ],
  };
}

async function connect(reply: () => Promise<unknown>) {
  const adapter = new PlaywrightCdpAdapter();
  onTestFinished(async () => {
    try { await adapter.disconnect(); }
    finally { vi.restoreAllMocks(); }
  });
  const read = vi.fn(reply);
  prepareTransportConnection(read);
  await adapter.connect({ port: 9222 });
  read.mockClear();
  const snapshot = vi.spyOn(adapter, 'snapshot').mockResolvedValue([preview]);
  const write = vi.spyOn(adapter, 'click').mockResolvedValue(undefined);
  return { adapter, read, snapshot, write };
}

describe.each(['exists', 'visible'] as const)('生产适配器按完整查询判断 %s', kind => {
  const script = branch({ kind, locator });

  it.each([
    { label: '完整定位没有命中', result: null, release: false },
    { label: '精确标题可见', result: preview, release: true },
    { label: '精确标题隐藏', result: { ...preview, visible: false }, release: kind === 'exists' },
  ])('$label 时只读取一次并执行正确的分支', async ({ result, release }) => {
    const { adapter, read, snapshot, write } = await connect(async () => result);
    await runScript(adapter, script);
    expect.soft(write.mock.calls).toEqual([[{ css: release ? '#release' : '#hold' }], [{ css: '#finish' }]]);
    expect.soft(snapshot).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: '传输异常', reply: async () => { throw new Error('renderer disconnected'); } },
    { label: '缺失响应', reply: async () => undefined },
    { label: '布尔值', reply: async () => false },
    { label: '空对象', reply: async () => ({}) },
    { label: '字符串', reply: async () => 'unavailable' },
    { label: '错误的节点列表', reply: async () => [preview] },
    { label: '可见状态损坏', reply: async () => ({ ...preview, visible: 'false' }) },
  ])('$label 时终止在条件处，不得走任一分支或继续登记', async ({ reply }) => {
    const { adapter, read, snapshot, write } = await connect(reply);
    const failure = await runScript(adapter, script).then(() => null, (error: unknown) => error);
    expect.soft(write).not.toHaveBeenCalled();
    expect.soft(snapshot).not.toHaveBeenCalled();
    expect.soft(read).toHaveBeenCalledTimes(1);
    expect(failure).toMatchObject({ stepId: 'route' });
  });
});

describe('旧适配器只提供语义快照', () => {
  it.each([
    { label: '可见', nodes: [preview], passed: true },
    { label: '隐藏', nodes: [{ ...preview, visible: false }], passed: false },
    { label: '未匹配', nodes: [{ ...preview, name: '其它订单', text: '其它订单' }], passed: false },
  ])('保留 $label 的可见性判断', async ({ nodes, passed }) => {
    const legacy: CdpAdapter = {
      async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
      async click() {}, async fill() {}, async select() {}, async hover() {}, async wait() {},
      async eval() { return null; }, async query() { return null; }, async snapshot() { return nodes; },
    };
    expect(await runAssertion(legacy, { kind: 'visible', locator: { role: 'button', name: caption } })).toEqual({ passed });
  });
});

async function throughWorkbench(adapter: BridgeAdapter) {
  const http = createServer();
  const bridge = attachKernelBridge(http, undefined, adapter);
  const client = new Client({ name: 'condition-identity', version: '1' });
  let session: ReturnType<typeof createLiveSession> | undefined;
  let server: ReturnType<typeof createMcpServer> | undefined;
  onTestFinished(async () => {
    try {
      await client.close();
      await server?.close();
    } finally {
      try { await session?.dispose(); }
      finally {
        await bridge.close();
        if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
      }
    }
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const workbenchUrl = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
  session = createLiveSession(undefined, { workbenchUrl });
  server = createMcpServer(session);
  const [local, remote] = InMemoryTransport.createLinkedPair();
  await server.connect(remote);
  await client.connect(local);
  return (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
}

function legacyAdapter(visible: boolean, result: unknown) {
  const unexpected = () => { throw new Error('Unexpected adapter call'); };
  const capture = async () => Buffer.from('orders');
  const snapshot = vi.fn(async () => [{ ...preview, visible }]);
  const write = vi.fn(async (_locator: Locator) => {});
  const adapter: BridgeAdapter = {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget: unexpected,
    async query() { return result; }, snapshot, click: write,
    playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId }),
    captureRunScene: capture, captureClickScene: capture, screenshot: capture,
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected, eval: unexpected,
    startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected, locateVisual: unexpected,
  };
  return { adapter, snapshot, write };
}

describe('工作台 WebSocket 桥保留查询能力差异', () => {
  type Case = { label: string; kind: 'exists' | 'visible'; legacy: boolean; visible: boolean; result: unknown; passed: boolean };
  it.each<Case>([
    { label: '旧适配器快照命中可见项', kind: 'visible', legacy: true, visible: true, result: null, passed: true },
    { label: '旧适配器快照只含隐藏项', kind: 'visible', legacy: true, visible: false, result: null, passed: false },
    { label: '生产适配器查询无匹配但快照预览相同', kind: 'visible', legacy: false, visible: true, result: null, passed: false },
    { label: '旧适配器 exists 用空对象表示命中', kind: 'exists', legacy: true, visible: false, result: {}, passed: true },
    { label: '旧适配器 exists 用 undefined 表示无匹配', kind: 'exists', legacy: true, visible: true, result: undefined, passed: false },
  ])('$label 时断言、等待与整稿判断一致', async ({ kind, legacy, visible, result: response, passed }) => {
    const { adapter, snapshot, write } = legacy ? legacyAdapter(visible, response) : await connect(async () => response);
    const usesSnapshot = legacy && kind === 'visible';
    const query = usesSnapshot ? undefined : vi.spyOn(adapter, 'query');
    onTestFinished(() => { query?.mockRestore(); });
    if (adapter instanceof PlaywrightCdpAdapter) {
      // Keep screenshots separate from condition reads. The transport has no renderer layout.
      vi.spyOn(adapter, 'captureRunScene').mockResolvedValue(Buffer.from('orders'));
      vi.spyOn(adapter, 'captureClickScene').mockResolvedValue(Buffer.from('orders'));
    }
    function checkReads(count: number) {
      expect.soft(snapshot).toHaveBeenCalledTimes(usesSnapshot ? count : 0);
      if (query) expect.soft(query.mock.calls).toEqual(Array.from({ length: count }, () => [locator]));
    }
    const call = await throughWorkbench(adapter);
    const condition: Assertion = { kind, locator };
    const assertion = await call('assert.run', condition);
    expect.soft(assertion.isError, replyText(assertion)).not.toBe(true);
    if (!assertion.isError) expect.soft(JSON.parse(replyText(assertion))).toEqual({ passed });
    checkReads(1);

    const wait = await call('page.waitUntil', { ...condition, timeoutMs: 0 });
    if (passed) {
      expect.soft(wait.isError, replyText(wait)).not.toBe(true);
      if (!wait.isError) expect.soft(JSON.parse(replyText(wait))).toMatchObject({ ok: true });
    } else {
      expect.soft(wait.isError, replyText(wait)).toBe(true);
      expect.soft(replyText(wait)).toMatch(/超时|timed?\s*out/i);
    }
    checkReads(2);
    expect(write).not.toHaveBeenCalled();

    const run = await call('actions.execute_steps', { script: branch(condition), includeProgress: true });
    expect(run.isError, replyText(run)).not.toBe(true);
    const result = JSON.parse(replyText(run));
    const chosen = passed ? 'release' : 'hold';
    expect.soft(result.ok, result.error).toBe(true);
    expect.soft(result.progress).toEqual({ route: 'pass', [chosen]: 'pass', finish: 'pass' });
    expect.soft(write.mock.calls).toEqual([[{ css: '#' + chosen }], [{ css: '#finish' }]]);
    checkReads(3);
  });
});
