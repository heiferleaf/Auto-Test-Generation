import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { expect } from 'vitest';

type Reply = Awaited<ReturnType<Client['callTool']>>;

// Only match a missing tool itself, not a missing target described after the tool name.
const missingTool = /(?:未知|未注册的?)\s*(?:MCP\s*)?(?:工具|tool)|(?:unknown|missing|unregistered|no such)\s+(?:MCP\s+)?tool|(?:工具|\btool\b)\s*(?:["']?page\.read_text["']?\s*)?(?:不存在|未注册|未知|not found)/i;
// A read request can have gone out without any business action being sent.
const readRequest = /已经?执行只读(?:查询|检查|操作)|只读(?:查询|检查|操作)已经?执行|(?:只读|读取|查询|检查)(?:请求|指令)已经?(?:发出|发送|派发|下发|提交)|已经?(?:发出|发送|派发|下发|提交)(?:只读|读取|查询|检查)(?:请求|指令)|\b(?:read(?:-only)?|query) request (?:was|already|may have been) dispatched\b/gi;
const writeDispatched = /(?:已经?|可能|或许|也许|部分)(?:发出|发送|派发|下发|执行|写入|按下|点击|提交|触发|生效)|已确认按下|(?:写操作|写入|提交|点击)(?:已经?|可能)?(?:生效|完成|成功)|(?:was|already|may have been) dispatched|\b(?:action|click|write|input)\s+(?:was\s+|may (?:have been |be ))?(?:sent|dispatched|performed|executed|triggered)\b/i;
const readResult = /(?:只读|读取|查询|检查)(?:请求|指令)?(?:结果|回执)|\b(?:read(?:-only)?|query) (?:outcome|result|receipt)\b/gi;
const uncertain = /(?:结果|回执)尚?(?:未确认|不确定|未知|丢失)|(?:outcome|result|receipt).{0,16}(?:unknown|uncertain|unconfirmed|lost)/i;

// Check both MCP text blocks and structured results, including nested success envelopes.
function hasReading(value: unknown): boolean {
  if (typeof value === 'string' && /^\s*[\[{]/.test(value)) {
    try { return hasReading(JSON.parse(value)); }
    catch { return false; }
  }
  if (!value || typeof value !== 'object') return false;
  if ('text' in value && typeof value.text === 'string' && 'truncated' in value && typeof value.truncated === 'boolean') return true;
  return Object.values(value).some(hasReading);
}

export function replyText(reply: Reply) {
  const parts = reply.content as Array<{ type: string; text?: string }>;
  const text = parts.find(part => part.type === 'text')?.text;
  if (!text?.trim()) throw new Error('Missing text in MCP response');
  if (!reply.isError && hasReading(text)) {
    expect(parts).toHaveLength(1);
    if (reply.structuredContent !== undefined) expect(reply.structuredContent).toEqual(JSON.parse(text));
  }
  return text;
}

export function expectReadFailure(reply: Reply, excludedReceipts: string[] = []) {
  const message = replyText(reply);
  expect(reply.isError, message).toBe(true);
  expect(message).not.toMatch(missingTool);
  const body = JSON.stringify(reply);
  expect(body.replace(readRequest, '')).not.toMatch(writeDispatched);
  expect(body.replace(readResult, '')).not.toMatch(uncertain);
  for (const value of excludedReceipts) expect(body).not.toContain(value);
  expect(hasReading(reply), body).toBe(false);
  return message;
}
