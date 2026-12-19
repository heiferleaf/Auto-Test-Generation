import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter, type CdpAdapter } from '../src/cdp/adapter';
import { runAssertion } from '../src/executor/assert';
import { createMcpServer } from '../src/mcp/server';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { independentDom } from './helpers/independent-dom';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const receipt = '订单 A17 已受理';
const locator = { role: 'status' };
const condition = { kind: 'textContains', value: receipt } as const;

describe('真实适配器等待正文时的传输边界', () => {
  const cleanup: Array<() => void | Promise<void>> = [];
  let client: Client;
  let adapter: PlaywrightCdpAdapter;
  let resultArea: HTMLElement;
  let intercept: ((reading: unknown) => Promise<unknown>) | undefined;

  beforeEach(async () => {
    const dom = independentDom('<div role="status">待处理</div>');
    cleanup.push(() => dom.window.close());
    resultArea = dom.window.document.querySelector('[role="status"]');
    intercept = undefined;
    prepareTransportConnection(async expression => {
      const reading = await dom.window.eval(expression);
      return intercept ? intercept(reading) : reading;
    });
    adapter = new PlaywrightCdpAdapter();
    cleanup.push(() => adapter.disconnect());
    const server = createMcpServer({
      adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(),
      startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
    });
    const [agentEnd, serverEnd] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'receipt-transport', version: '1' });
    cleanup.push(() => server.close(), () => client.close());
    await server.connect(serverEnd);
    await client.connect(agentEnd);
    const connected = await client.callTool({ name: 'app.connect', arguments: { port: 9222 } });
    expect(connected.isError, replyText(connected)).not.toBe(true);
  });

  afterEach(async () => {
    const failures = [];
    for (const close of cleanup.splice(0).reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    vi.restoreAllMocks();
    if (failures.length) throw new AggregateError(failures, 'Closing receipt transport');
  });

  const probes = [
    { label: '旧稿整页', name: 'page.wait', args: { text: receipt, durationMs: 0 }, success: { ok: true } },
    { label: '整页断言', name: 'assert.run', args: condition, success: { passed: true } },
    { label: '区域断言', name: 'assert.run', args: { ...condition, locator }, success: { passed: true } },
  ];

  // Identify the reply by changing only the result area. Do not assume the first evaluate reads it.
  async function matchedReading(probe: () => ReturnType<Client['callTool']>, name: string, success: object) {
    const capture = async (text: string) => {
      resultArea.textContent = text;
      const readings: unknown[] = [];
      intercept = async reading => { readings.push(reading); return reading; };
      try { return { reply: await probe(), readings }; }
      finally { intercept = undefined; }
    };
    const pending = await capture('待处理');
    if (name === 'page.wait') expect(expectReadFailure(pending.reply)).toMatch(/超时|timed?\s*out/i);
    else {
      expect(pending.reply.isError, replyText(pending.reply)).not.toBe(true);
      expect(JSON.parse(replyText(pending.reply))).toMatchObject({ passed: false });
    }
    const accepted = await capture(receipt);
    expect(accepted.reply.isError, replyText(accepted.reply)).not.toBe(true);
    expect(JSON.parse(replyText(accepted.reply))).toMatchObject(success);
    expect(pending.readings.length).toBeGreaterThan(0);
    const changed = accepted.readings.filter(reading => !pending.readings.some(previous => isDeepStrictEqual(previous, reading)));
    expect(changed).toHaveLength(1);
    return changed[0];
  }

  // Change one matching reply only. Subsequent queries and snapshots can still see the receipt.
  function interceptOnce(expected: unknown, transform: (reading: unknown) => Promise<unknown>) {
    const apply = vi.fn(transform);
    intercept = async reading => {
      if (!isDeepStrictEqual(reading, expected)) return reading;
      intercept = undefined;
      return apply(reading);
    };
    return apply;
  }

  describe.each(probes)('$label', ({ name, args, success }) => {
    it.each([
      { label: '无返回值', value: undefined },
      { label: '空值', value: null },
      { label: '畸形对象', value: { text: [receipt] } },
    ])('正文返回$label 时明确读取失败，不能改读快照或其他查询', async ({ value }) => {
      const probe = () => client.callTool({ name, arguments: args });
      const expected = await matchedReading(probe, name, success);
      expect(await adapter.snapshot()).toContainEqual(expect.objectContaining({ text: receipt }));
      expect(await adapter.query(locator)).toMatchObject({ text: receipt });
      const damage = interceptOnce(expected, async () => value);
      const reply = await probe();
      expect(damage).toHaveBeenCalledOnce();
      const message = expectReadFailure(reply);
      expect(message).toMatch(/读取|返回|响应|结果|格式|无效|invalid|malformed|response|read/i);
      expect(message).not.toMatch(/未出现|未匹配|未找到|超时|timed?\s*out|not found/i);
      const recovered = await probe();
      expect(recovered.isError, replyText(recovered)).not.toBe(true);
      expect(JSON.parse(replyText(recovered))).toMatchObject(success);
    });
  });

  it('page.wait 匹配回包迟到应说明超出时限，不能误报文字从未出现', async () => {
    const wait = (durationMs: number) => client.callTool({ name: 'page.wait', arguments: { text: receipt, durationMs } });
    const expected = await matchedReading(() => wait(0), 'page.wait', { ok: true });
    const slow = interceptOnce(expected, async reading => {
      await delay(120);
      return reading;
    });
    const reply = await wait(30);
    expect(slow).toHaveBeenCalledOnce();
    const reason = expectReadFailure(reply);
    expect(reason).toMatch(/迟到|过晚|太晚|晚于|超出时限|时限(?:以)?外|(?:截止|期限|时限|超时).{0,6}后|too late|after (?:the )?deadline/i);
    expect(reason).not.toMatch(/未出现|从未|没有出现|never appeared/i);
  });
});

it('旧式仅有快照的适配器仍能核对可见节点正文，忽略隐藏副本', async () => {
  const noAction = async () => { throw new Error('Unexpected business action during observation'); };
  const legacy = {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
    click: noAction, fill: noAction, select: noAction, hover: noAction, wait: noAction,
    async eval() { return null; }, async query() { return null; },
    async snapshot() { return [
      { text: receipt, visible: true }, { text: '旧单已作废', visible: false },
    ]; },
  } satisfies CdpAdapter;
  expect(await runAssertion(legacy, condition)).toMatchObject({ passed: true });
  expect(await runAssertion(legacy, { ...condition, value: '旧单已作废' })).toMatchObject({ passed: false });
});
