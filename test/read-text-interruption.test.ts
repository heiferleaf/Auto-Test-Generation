import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const faults = ['disconnect', '4001 code points', 'null'] as const;

it.each(['只读查询已执行，连接中断', '已执行只读查询，连接中断', '只读请求已下发，连接中断'])(
  'accepts read-only failure wording that reports the read itself (%s)', text => {
    expect(expectReadFailure({ isError: true, content: [{ type: 'text', text }] })).toBe(text);
  },
);

it.each(['读取中断，写操作已下发', '读取中断，已下发写操作', '只读查询已执行，写操作已下发'])(
  'rejects read-only failure wording that reports a business write (%s)', text => {
    expect(() => expectReadFailure({ isError: true, content: [{ type: 'text', text }] })).toThrow();
  },
);

it.each(faults)('treats a bad readText reply (%s) as a failed read and waits for an explicit fresh read', async fault => {
  const client = new Client({ name: 'interrupted-reading', version: '1' });
  const server = createServer((req, res) => {
    if (req.url !== '/health') { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' })
      .end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: state.sessionId }));
  });
  const sockets = new WebSocketServer({ server, path: '/kernel-ws' });
  const targetId = 'parcel-counter-57';
  const targets = [{ id: targetId, type: 'page', title: 'Parcel counter' }];
  const state = { sessionId: 'interrupted-reading', revision: 1, connected: true, connectedPort: 39441, mode: 'idle', targets };
  const reads: Array<{ socket: WebSocket; text: string; args: unknown }> = [];
  let connects = 0;
  const unexpected: string[] = [];
  const limit = '📦'.repeat(4000);
  let text = fault === '4001 code points' ? limit : 'Parcel 57 queued';
  let injectFault = false;

  // Interrupt the real MCP process at the workbench boundary, after receipt of the
  // scoped request. Count across sockets so reconnecting cannot hide a replay.
  sockets.on('connection', socket => {
    socket.on('message', raw => {
      const { id, method, args } = JSON.parse(raw.toString());
      let result: unknown;
      switch (method) {
        case 'connect': connects++; break;
        case 'session.state': result = state; break;
        case 'listTargets':
        case 'refreshTargets': result = targets; break;
        case 'readText':
          reads.push({ socket, text, args });
          if (injectFault) {
            injectFault = false;
            if (fault === 'disconnect') {
              socket.terminate();
              return;
            }
            result = fault === 'null' ? null : { text: limit + '尾', truncated: false };
            break;
          }
          result = { text, truncated: false };
          break;
        default:
          unexpected.push(method);
          socket.send(JSON.stringify({ id, ok: false, error: 'Unexpected operation: ' + method }));
          return;
      }
      socket.send(JSON.stringify({ id, ok: true, result }));
    });
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await client.callTool({ name, arguments: args });
    expect(reply.isError, replyText(reply)).not.toBe(true);
    return JSON.parse(replyText(reply));
  };
  const connect = async () => {
    expect(await call('app.connect')).toMatchObject({ connected: true, port: state.connectedPort });
    expect(await call('app.list_targets')).toEqual(targets);
  };
  const name = 'page.read_text';
  const args = { targetId, locator: { css: '#dispatch-status' } };
  function expectRead(index: number, expectedText: string) {
    expect(reads).toHaveLength(index + 1);
    expect(reads[index].text).toBe(expectedText);
    expect(reads[index].args).toEqual([args]);
  }
  try {
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'] }));
    expect(await call('workbench.start', { port })).toMatchObject({ reused: true });
    await connect();
    expect(connects).toBe(1);
    expect(await call(name, args)).toEqual({ text, truncated: false });
    expectRead(0, text);

    text = 'Parcel 57 loading';
    injectFault = true;
    const interrupted = await client.callTool({ name, arguments: args });
    expectRead(1, text);
    expect(connects).toBe(1);

    text = 'Parcel 57 delivered';
    await connect();
    expect(connects).toBe(2);
    expect(reads).toHaveLength(2);
    expect(await call(name, args)).toEqual({ text, truncated: false });
    expectRead(2, text);
    expect(connects).toBe(2);
    if (fault === 'disconnect') expect(reads[2].socket).not.toBe(reads[1].socket);
    expect(unexpected).toEqual([]);

    const message = expectReadFailure(interrupted, reads.map(read => read.text));
    if (fault === 'disconnect') {
      expect(message).toMatch(/读取|只读|查询|read/i);
      expect(message).toMatch(/TRANSPORT_CLOSED|断开|中断|关闭|断线|断连|disconnect|connection (?:closed|lost)/i);
    } else {
      expect(message).toMatch(/异常|无效|格式|不合法|不完整|缺失|缺少|空值|长度|上限|超出|malformed|invalid|missing|too long|limit/i);
    }
  } finally {
    try { await client.close(); }
    finally {
      for (const socket of sockets.clients) socket.terminate();
      await new Promise<void>(resolve => sockets.close(() => resolve()));
      if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }
}, 30_000);
