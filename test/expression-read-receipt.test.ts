import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const expr = { kind: 'expr', value: 'window.order.ready' };
const locator = { css: '#submit' };

it.each([
  { name: 'assert.run', args: expr, method: 'readExpression', payload: expr.value },
  { name: 'page.waitUntil', args: { ...expr, timeoutMs: 500 }, method: 'playback',
    payload: { steps: [{ type: 'waitUntil', params: { assertion: expr } }] } },
  { name: 'page.click', args: { locator }, method: 'playback', payload: { steps: [{ type: 'click', locator }] } },
])('工作台收到 $name 后断线，准确报告读写状态，重连不重发', async ({ name, args, method, payload }) => {
  const client = new Client({ name: 'expression-receipt', version: '1' });
  const sessionId = 'orders';
  const targets = [{ id: 'desk', type: 'page', title: 'Orders' }];
  const server = createServer((request, response) => {
    if (request.url !== '/health') return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
      .end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId }));
  });
  const sockets = new WebSocketServer({ server, path: '/kernel-ws' });
  const received: { method: string; args: unknown[] }[] = [];
  let interrupt = false;
  sockets.on('connection', socket => socket.on('message', raw => {
    const { id, method, args } = JSON.parse(raw.toString());
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    if (method === 'session.state') return reply({ sessionId, connected: true, connectedPort: 39441, targets, mode: 'idle', revision: 1 });
    if (method === 'script.capabilities') return reply(['readExpression']);
    if (method === 'connect') return reply(null);
    if (method === 'listTargets' || method === 'refreshTargets') return reply(targets);
    // Record across sockets. An implicit retry would succeed but remain visible here.
    received.push({ method, args });
    if (interrupt) {
      interrupt = false;
      return socket.terminate();
    }
    return reply(method === 'readExpression' ? true : { ok: true });
  }));
  const call = (name: string, args: Record<string, unknown> = {}) => client.callTool({ name, arguments: args });
  const success = async (name: string, args?: Record<string, unknown>) => {
    const result = await call(name, args);
    expect(result.isError, replyText(result)).not.toBe(true);
    return JSON.parse(replyText(result));
  };
  try {
    await once(server.listen(0, '127.0.0.1'), 'listening');
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'] }));
    expect(await success('workbench.start', { port: (server.address() as AddressInfo).port })).toMatchObject({ reused: true });
    expect(await success('app.connect')).toMatchObject({ connected: true });
    interrupt = true;
    const response = await call(name, args);
    expect(received).toHaveLength(1);
    expect(received[0].method).toBe(method);
    if (typeof payload === 'string') expect(received[0].args).toEqual([payload]);
    else expect(received[0].args[0]).toMatchObject(payload);
    expect(await success('app.connect')).toMatchObject({ connected: true });
    expect(await success('app.list_targets')).toEqual(targets);
    expect(received).toHaveLength(1);
    expect(await success('assert.run', expr)).toMatchObject({ passed: true });
    expect(received).toHaveLength(2);
    expect(received.at(-1)).toEqual({ method: 'readExpression', args: [expr.value] });

    if (name === 'page.click') {
      expect(response.isError).toBe(true);
      expect(replyText(response)).toMatch(/(?:结果|回执)尚?(?:未确认|不确定|未知|丢失)|(?:outcome|result|receipt).{0,16}(?:unknown|uncertain|unconfirmed|lost)/i);
      return;
    }
    // assert.run can report a failed assertion inside a successful MCP envelope.
    // Check that envelope before normalizing only the error flag for the shared diagnostic checks.
    const wrapped = name === 'assert.run' && !response.isError;
    const assertion = wrapped ? JSON.parse(replyText(response)) : undefined;
    if (wrapped) expect(assertion).toMatchObject({ passed: false, reason: expect.stringMatching(/\S/) });
    const text = expectReadFailure(wrapped ? { ...response, isError: true } : response);
    const message = wrapped ? assertion.reason : text;
    expect.soft(message).toMatch(/读取|只读|查询|read/i);
    expect.soft(message).toMatch(/中断|断开|断连|关闭|TRANSPORT_CLOSED|disconnect|connection (?:closed|lost)/i);
    expect.soft(message).not.toMatch(/超时|timed? ?out|重复提交|未确认.*重发/i);
  } finally {
    try { await client.close(); }
    finally {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>(resolve => sockets.close(() => resolve()));
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
}, 30_000);
