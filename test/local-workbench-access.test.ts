import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { get, type OutgoingHttpHeaders } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { startWorkbench, stopWorkbench } from '../src/mcp/workbench';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { SessionSnapshot } from '../src/session/shared-state';
import type { Script } from '../src/types/step';
import { JSDOM } from './helpers/dom';

const loopback = '127.0.0.1';
const control = '/kernel-ws';

async function reserveAndRelease(port = 0) {
  const server = createServer();
  await once(server.listen(port, loopback), 'listening');
  const bound = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return bound;
}

function draft(label: string) {
  const name = 'app-' + label;
  const id = 'step-' + label;
  const testId = 'target-' + label;
  const script: Script = { schema: 'electron-auto-test/step/v2', app: { name }, steps: [
    { id, type: 'click', source: 'agent', locator: { testId } },
  ] };
  return { script, markers: [name, id, testId] };
}

type Reply = { status: number; body: string; headers: string };

// 连接目标始终是测试自己的 IPv4 回环端口。其余域名仅作为请求头值，不参与寻址。
function request(port: number, path: string, headers: OutgoingHttpHeaders, upgrade = false) {
  if (upgrade) headers = {
    ...headers, Connection: 'Upgrade', Upgrade: 'websocket',
    'Sec-WebSocket-Key': randomBytes(16).toString('base64'), 'Sec-WebSocket-Version': '13',
  };
  return new Promise<Reply>((resolve, reject) => {
    const req = get({ hostname: loopback, port, path, headers, agent: false, signal: AbortSignal.timeout(5000) });
    req.on('response', response => {
      let body = '';
      response.setEncoding('utf8').on('data', chunk => { body += chunk; });
      response.on('error', reject).on('end', () => resolve({
        status: response.statusCode!, body, headers: JSON.stringify(response.headers),
      }));
    });
    req.on('upgrade', (response, socket, head) => {
      socket.destroy();
      resolve({ status: response.statusCode!, body: head.toString(), headers: JSON.stringify(response.headers) });
    });
    req.on('error', error => {
      // 服务端可直接关闭被拒的升级请求。须已发出请求且未收到数据，连接失败和超时不算拒绝。
      if (upgrade && (error as NodeJS.ErrnoException).code === 'ECONNRESET'
        && req.socket?.bytesRead === 0 && req.socket.bytesWritten > 0) {
        resolve({ status: 0, body: '', headers: '' });
      } else reject(error);
    });
  });
}

function client(port: number, headers: Record<string, string> = {}) {
  return new RpcClient(`ws://${loopback}:${port}${control}`, {
    createSocket: url => new WebSocket(url, { headers }) as unknown as RpcSocket,
    connectTimeoutMs: 5000, requestTimeoutMs: 5000,
  });
}

function scriptPath(html: string, origin: string) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  try {
    const src = dom.window.document.querySelector('script[src]')?.getAttribute('src');
    if (!src) throw new Error('工作台没有引用脚本');
    const asset = new URL(src, origin);
    expect(asset.origin).toBe(origin);
    return asset.pathname + asset.search;
  } finally { dom.window.close(); }
}

it('A22 同一工作台只向本机同源浏览器或无 Origin 的本机客户端提供页面、预览与控制连接', async () => {
  const requested = await reserveAndRelease();
  const owned = await startWorkbench({ root: process.cwd(), port: requested });
  if (owned.reused || !owned.child) throw new Error('未取得独立工作台，禁止访问已有会话');
  let owner: RpcClient | undefined;
  try {
    const port = Number(new URL(owned.url).port);
    expect(port).toBe(requested);
    const host = `${loopback}:${port}`;
    const origin = 'http://' + host;
    const browser = { Host: host, Origin: origin };
    owner = client(port);
    const live = draft('local-live-A22');
    const preview = draft('local-preview-A22');
    await owner.call('loadScript', [live.script]);
    const { id } = await owner.call<{ id: string }>('previewScript', [preview.script]);
    const snapshot = '/preview/' + id;
    const initial = await owner.call<SessionSnapshot>('session.state');
    expect(initial).toMatchObject({ connected: false, mode: 'idle', script: live.script });
    expect(initial.sessionId).toMatch(/\S/);
    const health = { service: 'electron-auto-test', protocol: 1, sessionId: initial.sessionId };

    const page = await request(port, '/', browser);
    expect(page.status).toBe(200);
    const asset = scriptPath(page.body, origin);
    const js = await request(port, asset, browser);
    expect(js.status).toBe(200);
    expect(js.headers).toMatch(/javascript/i);
    expect(js.body.trim()).not.toBe('');
    expect((await request(port, control, browser, true)).status).toBe(101);

    const otherPort = port === 65535 ? 65534 : port + 1;
    const denied: Record<string, OutgoingHttpHeaders> = {
      '其它域名': { Host: `outside.invalid:${port}` },
      '外站 Host 与来源一致': { Host: `outside.invalid:${port}`, Origin: `http://outside.invalid:${port}` },
      'Host 缺端口': { Host: loopback },
      'Host 错端口': { Host: `${loopback}:${otherPort}` },
      '外站来源': { Host: host, Origin: `http://outside.invalid:${port}` },
      '本机别名不同源': { Host: host, Origin: `http://localhost:${port}` },
      '来源错端口': { Host: host, Origin: `http://${loopback}:${otherPort}` },
      '来源错协议': { Host: host, Origin: 'https://' + host },
      '空来源': { Host: host, Origin: '' },
      '不透明来源': { Host: host, Origin: 'null' },
      '非规范来源': { Host: host, Origin: origin + '/page' },
      '多个来源': { Host: host, Origin: [origin, origin] },
    };
    function checkDenied(result: Reply, label: string) {
      expect.soft(result.status === 0 || (result.status >= 400 && result.status < 500), label).toBe(true);
      const payload = result.headers + result.body;
      for (const marker of [...live.markers, ...preview.markers, initial.sessionId, 'electron-auto-test']) {
        expect.soft(payload.includes(marker), label + ' 泄露 ' + marker).toBe(false);
      }
    }
    for (const [label, headers] of Object.entries(denied)) {
      for (const path of ['/health', snapshot, '/', asset]) {
        checkDenied(await request(port, path, headers), label + ' ' + path);
      }
      checkDenied(await request(port, control, headers, true), label + ' 控制连接');
    }
    checkDenied(await request(port, '/health', browser, true), '非控制端点不能升级');

    // 拒绝后旧连接和全新客户端都应看到原来的在线稿，预览只返回另一份快照。
    expect(await owner.call('session.state')).toStrictEqual(initial);
    const localPage = await request(port, '/', {});
    expect(localPage.status).toBe(200);
    expect(scriptPath(localPage.body, origin)).toBe(asset);
    const localJs = await request(port, asset, {});
    expect(localJs.status).toBe(200);
    expect(localJs.body).toBe(js.body);
    for (const name of [undefined, loopback, 'localhost', '[::1]']) {
      const headers: Record<string, string> = {};
      if (name) {
        headers.Host = `${name}:${port}`;
        headers.Origin = 'http://' + headers.Host;
      }
      const identity = await request(port, '/health', headers);
      expect(identity.status).toBe(200);
      expect(JSON.parse(identity.body)).toMatchObject(health);
      const data = await request(port, snapshot, headers);
      expect(data.status).toBe(200);
      expect(JSON.parse(data.body)).toStrictEqual(preview.script);
      const peer = client(port, headers);
      try { expect(await peer.call('session.state')).toStrictEqual(initial); }
      finally { peer.close(); }
    }
  } finally {
    try { owner?.close(); }
    finally { expect(await stopWorkbench(owned)).toMatchObject({ stopped: true }); }
    await vi.waitFor(async () => expect(await reserveAndRelease(requested)).toBe(requested), { timeout: 3000 });
  }
}, 45_000);
