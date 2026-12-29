import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createMcpServer } from '../src/mcp/server';

const click = vi.fn(async () => {});
const client = new Client({ name: 'locator-choice', version: '1' });
const server = createMcpServer({
  adapter: {
    async connect() {}, async disconnect() {}, listTargets: () => [], selectTarget() {},
    click, async fill() {}, async select() {}, async hover() {}, async wait() {},
    async eval() {}, async query() { return null; }, async snapshot() { return []; },
  },
  loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
});
let tools: Tool[];

beforeAll(async () => {
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  await server.connect(serverEnd);
  await client.connect(clientEnd);
  tools = (await client.listTools()).tools;
});
afterAll(async () => {
  try { await client.close(); } finally { await server.close(); }
});

function tool(name: string) {
  const entry = tools.find(t => t.name === name);
  if (!entry) throw new Error('Missing tool ' + name);
  return entry;
}

type Field = { type?: string; description?: string; required?: string[]; properties?: Record<string, Field> };
const partial = /包含|子串|部分匹配|\bcontains?\b|substring|partial match/i;
const exact = /(?:完整|精确|完全|逐字|全字)(?:匹配|相等|相同|一致)|全等|exact match|full match/i;
const omitted = /默认|缺省|省略|未(?:设置|指定|提供|传)|false|default|omit/i;
const enabled = /true|开启|启用|打开|设为真|enable/i;

function expectMatchingHelp(help: string) {
  const statements = help.split(/[。；;\n]/);
  const defaults = statements.filter(s => omitted.test(s) && partial.test(s)).join(' ');
  expect(defaults).toMatch(/\bname\b/);
  expect(defaults).toMatch(/\btext\b/);
  const full = statements.filter(s => /textExact/.test(s) && enabled.test(s) && exact.test(s));
  expect(full, help).not.toHaveLength(0);
  expect(defaults + full.join(' ')).not.toMatch(/不包含匹配|不支持完整匹配|(?:仅|只)对\s*(?:name|text)\b|(?:name|text) only\b/i);
}

function scriptLocatorHelp(help: string) {
  expectMatchingHelp(help);
  const instructions = help.split(/[。\n]/).filter(s => /textExact/.test(s)).join(' ');
  expect(instructions).toMatch(/\blocator\b/);
  expect(instructions).not.toMatch(/顶层|根级|(?:params|step|script)\.textExact|\}\s*,\s*["']?textExact/i);
}

describe('tools/list exposes locator choices without reading application code', () => {
  it.each([
    ['page.click', 'locator'], ['page.fill', 'locator'], ['page.waitUntil', 'locator'],
    ['assert.run', 'locator'], ['page.screenshot', 'highlight'],
    ['page.read_text', 'locator'], ['page.read_options', 'locator'],
  ])('%s documents how to match both fields on %s', (name, key) => {
    const entry = tool(name);
    const locator = entry.inputSchema.properties?.[key] as Field;
    const fields = locator?.properties;
    expect(fields).toMatchObject({ name: { type: 'string' }, text: { type: 'string' }, textExact: { type: 'boolean' } });
    expect(locator.required ?? []).not.toContain('textExact');
    const help = [entry.description, locator.description,
      fields!.textExact.description && 'textExact ' + fields!.textExact.description,
      fields!.name.description && 'name ' + fields!.name.description,
      fields!.text.description && 'text ' + fields!.text.description].filter(Boolean).join('。');
    expectMatchingHelp(help);
    if (key === 'highlight') {
      expect(help).toMatch(/\bhighlight\b/);
      expect(help.split('。').filter(s => s.includes('textExact')).join(' ')).not.toMatch(/\blocator\b/);
    }
  });

  it.each(['script.import', 'actions.execute_steps'])('%s teaches the same choice in a script', name => {
    const entry = tool(name);
    const payload = entry.inputSchema.properties?.[name === 'script.import' ? 'json' : 'script'] as Field;
    scriptLocatorHelp(entry.description?.includes('textExact') ? entry.description : payload.description ?? '');
  });
});

const repeatedAction = /重试|重发|重放|重跑|(?:再|再次|重新|重复)(?:执行|提交|派发|点击|点|发|试|写入)|retry|try again|resubmit/i;
const prohibition = /不要|请勿|勿|禁止|不可|不应|不得|不能|切勿|避免|不允许|严禁|do not|never|don't/i;

function unsafeAdvice(text: string) {
  return text.split(/[，,。；;！!\n]|(?:但|仍可|也可|可以改为|but )/i)
    .some(part => repeatedAction.test(part) && !prohibition.test(part) && !/核实是否|确认是否/.test(part));
}

it('distinguishes per-field rules, locator ownership and safe responses', () => {
  expectMatchingHelp('name, text 默认按子串查找。开启 textExact 后须逐字相同');
  scriptLocatorHelp('name 和 text 默认按子串查找。开启 locator.textExact 后须逐字相同');
  expect(() => expectMatchingHelp('name 和 text 默认不包含匹配。开启 textExact 后不支持完整匹配')).toThrow();
  expect(() => expectMatchingHelp('name 默认包含匹配。text 完整匹配。')).toThrow();
  expect(() => scriptLocatorHelp('locator 的 name 和 text 默认包含，params.textExact=true 为完整匹配')).toThrow();
  expect(() => scriptLocatorHelp('locator:{name:"a"},textExact:true。name 和 text 默认包含，开启 textExact 后须逐字相同')).toThrow();
  expect(unsafeAdvice('结果未确认，请再执行一次')).toBe(true);
  expect(unsafeAdvice('请勿自动重发但可手动重试')).toBe(true);
  expect(unsafeAdvice('结果未确认，请勿再次提交。先核实回执')).toBe(false);
});

describe.each(['page.click', 'actions.execute_steps'])('%s preserves unsafe-to-repeat failures', name => {
  it.each([
    { cause: 'LOCATOR_AMBIGUOUS: 定位结果已变化，定位信息匹配多个可见控件', reason: /变化|改变|changed/i },
    { cause: '点击已派发，连接断开，执行结果未确认，请勿自动重发。复查时 LOCATOR_AMBIGUOUS: 定位信息匹配多个可见控件', reason: /未确认|不确定|未知|unconfirmed|unknown/i },
  ])('$cause', async ({ cause, reason }) => {
    click.mockReset().mockRejectedValue(new Error(cause));
    const locator = { role: 'button', name: '转交' };
    const script = { schema: 'electron-auto-test/step/v2', app: { name: '工单' },
      steps: [{ id: 'forward', type: 'click', source: 'agent', locator }] };
    const reply = await client.callTool({ name, arguments: name === 'page.click' ? { locator } : { script } });
    const blocks = (reply.content as { type: string; text: string }[]).filter(part => part.type === 'text');
    const body = blocks[0].text;
    expect(click.mock.calls).toEqual([[locator]]);
    if (name === 'page.click') expect(reply.isError).toBe(true);
    else expect(JSON.parse(body)).toMatchObject({ ok: false, failedStepId: 'forward' });
    const error = name === 'page.click' ? body : JSON.parse(body).error;
    expect(error).toMatch(reason);
    if (cause.includes('连接断开')) {
      expect(error).toMatch(/断开|失联|disconnect/i);
      expect(error.split(/[，,。；;\n]/).some((s: string) => prohibition.test(s) && repeatedAction.test(s))).toBe(true);
    }
    for (const part of blocks) expect(unsafeAdvice(part.text), part.text).toBe(false);
    if (reply.structuredContent) expect(unsafeAdvice(JSON.stringify(reply.structuredContent))).toBe(false);
  });
});
