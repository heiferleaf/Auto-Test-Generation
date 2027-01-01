import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import type { CdpConnectionState } from '../src/cdp/adapter';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { Script } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { recoveryServer } from './helpers/online-recovery-server';

const first = 39441;
const other = 39442;
const target = (port: number) => ({ type: 'page', id: 'target-' + port, title: '窗口 ' + port });
type Identity = { sessionId: string; revision: number };
type State = Identity & { connected: boolean; connectedPort?: number; mode: string; targets: unknown[] };
const resume = ({ sessionId, revision }: Identity) => ({ resume: { sessionId, revision } });
const online = (port: number) => ({ connected: true, connectedPort: port, targets: [target(port)] });
const offline = { connected: false, targets: [] };

async function workbench() {
  let current: CdpConnectionState = { connected: false };
  const listeners = new Set<(state: CdpConnectionState) => void>();
  const operations: unknown[] = [];
  let nextConnect: Promise<void> | undefined;
  function delayOneConnect() {
    let release!: () => void;
    nextConnect = new Promise<void>(resolve => { release = resolve; });
    return release;
  }
  function change(state: CdpConnectionState) {
    current = state;
    for (const notify of listeners) notify(state);
  }
  const unexpected = () => { throw new Error('意外的业务请求'); };
  const adapter: BridgeAdapter = {
    async connect(options) {
      operations.push({ connect: options });
      if (!options?.port) throw new Error('受控软件要求明确端口');
      const held = nextConnect;
      nextConnect = undefined;
      if (held) await held;
      change({ connected: true, connectedPort: options.port });
    },
    async disconnect() { operations.push('disconnect'); change({ connected: false }); },
    getConnectionState: () => current,
    onConnectionChanged(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    listTargets: () => current.connected && current.connectedPort ? [target(current.connectedPort)] : [],
    selectTarget() {},
    click: unexpected, fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected,
    eval: unexpected, snapshot: unexpected, query: unexpected, screenshot: unexpected, locateVisual: unexpected,
    playback: unexpected, startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  const server = createServer();
  const bridge = attachKernelBridge(server, first, adapter);
  const clients: RpcClient[] = [];
  onTestFinished(async () => {
    try { for (const client of clients) client.close(); }
    finally {
      try { await bridge.close(); }
      finally { if (server.listening) await new Promise<void>(resolve => server.close(() => resolve())); }
    }
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/kernel-ws';
  function open() {
    const failures: string[] = [];
    const rpc = new RpcClient(url, {
      createSocket(address) {
        const socket = new WebSocket(address);
        socket.on('message', raw => {
          const message = JSON.parse(String(raw));
          if (message.ok === false) failures.push(message.error);
        });
        return socket as unknown as RpcSocket;
      },
      requestTimeoutMs: 3000,
    });
    clients.push(rpc);
    return { rpc, failures, read: () => rpc.call<State>('session.state') };
  }
  const page = open(), owner = open();
  await page.rpc.call('connect', [{ port: first }]);
  expect(await owner.read()).toMatchObject(online(first));
  expect(operations).toEqual([{ connect: { port: first } }]);
  async function loseApp() {
    change({ connected: false });
    const state = await page.read();
    expect(state).toMatchObject({ ...offline, mode: 'idle', sessionId: expect.stringMatching(/\S/) });
    expect(Number.isSafeInteger(state.revision)).toBe(true);
    return state;
  }
  async function reject(identity: Identity, options: { port: number; appPath?: string } = { port: first }) {
    const before = await owner.read();
    const actual = current;
    const attempts = operations.slice();
    // 失败必须由工作台明确返回。超时、断开套接字和客户端本地报错都不能代替拒绝。
    const conflict = /\bRESUME_CONFLICT\b/;
    await expect(page.rpc.call('connect', [options, resume(identity)])).rejects.toThrow(conflict);
    expect.soft(operations).toEqual(attempts);
    expect.soft(current).toEqual(actual);
    for (const client of [page, owner]) {
      const after = await client.read();
      expect.soft(after.connected).toBe(before.connected);
      expect.soft(after.connectedPort).toBe(before.connectedPort);
      expect.soft(after.targets).toEqual(before.targets);
    }
    expect(page.failures).toEqual([expect.stringMatching(conflict)]);
  }
  return { page, owner, operations, loseApp, reject, delayOneConnect };
}

it('网页已读到软件掉线，另一客户端先接入其它软件，迟到的恢复请求不能抢回连接', async () => {
  const h = await workbench();
  const seen = await h.loseApp();
  await h.owner.rpc.call('connect', [{ port: other }]);
  const active = await h.owner.read();
  expect(active).toMatchObject({ ...online(other), sessionId: seen.sessionId });
  expect(active.revision).toBeGreaterThan(seen.revision);
  await h.reject(seen);
});

it('原会话空闲且软件仍离线，可以按刚读取的修订号恢复原端口一次', async () => {
  const h = await workbench();
  const seen = await h.loseApp();
  await h.page.rpc.call('connect', [{ port: first }, resume(seen)]);
  for (const client of [h.page, h.owner]) expect(await client.read()).toMatchObject({ ...online(first), sessionId: seen.sessionId });
  expect(h.operations).toEqual([{ connect: { port: first } }, { connect: { port: first } }]);
});

it('省略恢复条件的普通首次接入和主动切换仍可用', async () => {
  const h = await workbench();
  await h.owner.rpc.call('connect', [{ port: other }]);
  for (const client of [h.page, h.owner]) expect(await client.read()).toMatchObject(online(other));
  expect(h.operations).toEqual([{ connect: { port: first } }, { connect: { port: other } }]);
});

it.each(['会话不同', '过期修订', '未来修订', '其它端口', '携带启动路径'])('同一工作台仍空闲离线，%s时拒绝恢复且不调用软件适配器', async reason => {
  const h = await workbench();
  const seen = await h.loseApp();
  if (reason === '会话不同') seen.sessionId += '-another';
  if (reason === '过期修订') seen.revision--;
  if (reason === '未来修订') seen.revision++;
  const port = reason === '其它端口' ? other : first;
  await h.reject(seen, reason === '携带启动路径' ? { port, appPath: 'C:/controlled/other.exe' } : { port });
});

it('原软件已由另一客户端恢复，即便修订号最新也不能重复恢复', async () => {
  const h = await workbench();
  await h.loseApp();
  await h.owner.rpc.call('connect', [{ port: first }]);
  const active = await h.page.read();
  expect(active).toMatchObject(online(first));
  await h.reject(active);
});

it('主动切换后新软件也掉线，最新修订只允许恢复上一次实际接入的端口', async () => {
  const h = await workbench();
  await h.owner.rpc.call('connect', [{ port: other }]);
  expect(await h.page.read()).toMatchObject(online(other));
  const latest = await h.loseApp();
  await h.reject(latest);
  const fresh = await h.page.read();
  await h.page.rpc.call('connect', [{ port: other }, resume(fresh)]);
  for (const client of [h.page, h.owner]) expect(await client.read()).toMatchObject(online(other));
  expect(h.operations).toEqual([first, other, other].map(port => ({ connect: { port } })));
});

it('另一客户端正在接入新软件，恢复请求不得并发接入或排队后抢占它', async () => {
  const h = await workbench();
  await h.loseApp();
  // 仅延迟第一次外部接入，适配器不加互斥锁，第二次接入若发生会立即生效。
  const release = h.delayOneConnect();
  const switching = h.owner.rpc.call('connect', [{ port: other }]);
  try {
    await vi.waitFor(() => expect(h.operations).toHaveLength(2));
    const seen = await h.page.read();
    expect(seen).toMatchObject(offline);
    // 竞争方尚未发布在线状态，真实服务应在本次接入完成前就明确拒绝恢复。
    const conflict = /\b(?:SESSION_BUSY|RESUME_CONFLICT)\b/;
    await expect(h.page.rpc.call('connect', [{ port: first }, resume(seen)])).rejects.toThrow(conflict);
    expect(h.page.failures).toEqual([expect.stringMatching(conflict)]);
    expect(h.operations).toHaveLength(2);
  } finally { release(); await switching; }
  expect(h.operations).toEqual([first, other].map(port => ({ connect: { port } })));
  for (const client of [h.page, h.owner]) expect(await client.read()).toMatchObject(online(other));
});

function draft(value = '订单完成') {
  const bytes = readFileSync(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url));
  const script: Script = {
    schema: 'electron-auto-test/step/v2', app: { name: '订单' },
    steps: [{ id: 'open', type: 'waitUntil', source: 'agent', params: {
      timeoutMs: 5000, assertion: { kind: 'textContains', locator: { testId: 'result' }, value },
    } }],
    shots: { open: 'data:image/png;base64,' + bytes.toString('base64') },
  };
  return script;
}

it('网页首次接入时明确使用指定端口且不附加恢复条件', async () => {
  const ui = await recoveryServer({ ...offline, sessionId: 'original', revision: 5, mode: 'idle', script: draft() },
    { cdpPort: first, connectError: 'ECONNREFUSED' });
  const connections = () => ui.deliveries.filter(r => r.method === 'connect');
  await vi.waitFor(() => expect(connections()).toHaveLength(1));
  await ui.flush();
  expect(connections().map(r => r.args)).toEqual([[{ port: first }]]);
});

async function editingPage() {
  const script = draft();
  const ui = await recoveryServer({ ...online(first), sessionId: 'original', revision: 11, mode: 'idle', script });
  const status = () => ui.doc.querySelector('[data-conn-status]')?.textContent;
  await vi.waitFor(() => {
    expect(status()).toBe('已连接');
    expect(ui.button('toggle-record')?.disabled).toBe(false);
    expect(ui.doc.querySelector('[data-cfg-node="open"]')).toBeTruthy();
  });
  const step = ui.doc.querySelector<HTMLElement>('[data-cfg-node="open"]')!;
  if (step.dataset.cfgSelected !== 'true') step.click();
  ui.click('edit');
  expect(ui.button('pick')?.disabled).toBe(false);
  const input = () => ui.doc.querySelector<HTMLInputElement>('[data-edit-field="assertion.value"]');
  const typed = '  未应用修改 731  ';
  input()!.value = typed;
  input()!.dispatchEvent(new Event('input', { bubbles: true }));
  input()!.focus();
  await ui.flush();
  const start = ui.deliveries.length;
  ui.publish({ ...offline, connectedPort: undefined });
  await vi.waitFor(() => {
    expect(ui.button('toggle-record')?.disabled).toBe(true);
    expect(ui.button('pick')?.disabled).toBe(true);
    expect(input()?.value).toBe(typed);
  });
  return { ...ui, status, start, script, input, typed };
}

it.runIf(process.env.INDEPENDENT_BROWSER_LIVE === '1')('加载正式工作台样式后，仅在未连接时显示重新连接按钮', async () => {
  const { contractServer } = await import('./helpers/independent-ui-contract');
  const { launchContractBrowser } = await import('./helpers/independent-ui-browser');
  const app = await contractServer(1);
  try {
    const browser = await launchContractBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' });
      page.setDefaultTimeout(3000);
      await page.goto(app.url);
      const connected = page.locator('[data-conn-status]').filter({ hasText: '已连接' });
      const reconnect = page.locator('[data-action="reconnect"]');
      // hidden 可能被正式样式的 display 覆盖，以浏览器实际布局为准。
      await connected.waitFor();
      expect.soft(await reconnect.isVisible()).toBe(false);
      const session = { sessionId: 'owned-ui-contract', mode: 'idle' };
      app.emit('session-state', { ...session, revision: 42, ...offline });
      await connected.waitFor({ state: 'hidden' });
      await reconnect.waitFor();
      expect(await reconnect.isEnabled()).toBe(true);
      app.emit('session-state', { ...session, revision: 43, ...online(9123) });
      await connected.waitFor();
      expect(await reconnect.isVisible()).toBe(false);
    } finally { await browser.close(); }
  } finally { await app.close(); }
}, 20_000);

it('尚未点重新连接时另一客户端先接入不同软件，首次和后续广播均不能让本页向它运行原稿', async () => {
  const ui = await editingPage();
  const business = () => ui.deliveries.slice(ui.start).filter(r =>
    ['connect', 'playback', 'startRecording', 'startPick'].includes(r.method));
  // 先仅换端口，确保错误页面不能靠检测稿件差异才拦下第一次运行。
  ui.publish(online(other));
  await ui.flush();
  await verifyRejectedPage(ui);
  expect.soft(business().map(r => r.method)).toEqual([]);
  const foreign = draft('其它应用的状态');
  ui.publish({ ...online(other), script: foreign });
  ui.emit('load-script', foreign);
  await ui.flush();
  await verifyRejectedPage(ui);
  expect(business().map(r => r.method)).toEqual([]);
});

it.each(['确认', '取消'])('同一工作台恢复原端口，未确认的修改拦截运行，%s后再次点击才执行一次', async choice => {
  const ui = await editingPage();
  ui.publish(online(first));
  await vi.waitFor(() => {
    expect(ui.status()).toBe('已连接');
    expect(ui.button('toggle-record')?.disabled).toBe(false);
    expect(ui.button('pick')?.disabled).toBe(false);
  });
  expect(ui.input()?.value).toBe(ui.typed);
  expect(ui.doc.activeElement).toBe(ui.input());
  expect(await ui.exported()).toEqual(ui.script);
  const business = () => ui.deliveries.slice(ui.start).filter(r =>
    ['connect', 'playback', 'startRecording', 'startPick'].includes(r.method));
  expect(business()).toEqual([]);

  // 连接恢复只解除离线限制，仍须处理当前表单，不能误跑已保存的旧稿。
  const notices = () => Array.from(ui.doc.querySelectorAll<HTMLElement>(
    '[data-banner],[data-run-notice],[data-edit-error],[role="alert"],[role="status"],[aria-live]',
  )).filter(node => {
    if (node.closest('[hidden],[aria-hidden="true"],details:not([open])')) return false;
    for (let item: HTMLElement | null = node; item; item = item.parentElement) {
      const style = getComputedStyle(item);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    }
    return true;
  }).map(node => node.textContent?.trim() ?? '');
  const previous = new Set(notices());
  ui.click('run-all');
  await vi.waitFor(() => {
    const fresh = notices().filter(text => !previous.has(text));
    expect(fresh.join(' ')).toMatch(/确认|确定|关闭|取消|保存/);
  });
  await ui.flush();
  expect(business()).toEqual([]);
  expect(ui.input()?.value).toBe(ui.typed);
  expect(ui.doc.activeElement).toBe(ui.input());
  expect(await ui.exported()).toEqual(ui.script);

  ui.click(choice === '确认' ? 'save-edit' : 'close-inspector');
  const expected = choice === '确认' ? draft(ui.typed) : ui.script;
  const saved = await ui.exported();
  expect(saved.steps).toEqual(expected.steps);
  if (choice === '取消') expect(saved).toEqual(ui.script);
  await ui.flush();
  expect(business()).toEqual([]);
  ui.click('run-all');
  await vi.waitFor(() => {
    expect(business()).toHaveLength(1);
    expect(ui.button('run-all')?.disabled).toBe(false);
  });
  await ui.flush();
  expect(business().map(r => [r.connection, r.method, (r.args?.[0] as Script).steps])).toEqual([[1, 'playback', expected.steps]]);
  expect(business()[0].args?.[1] ?? null).toBeNull();
});

it('网页只带刚读取的原会话和最新修订恢复，在接入答复前遇到竞争也不改稿或派发业务', async () => {
  const ui = await editingPage();
  const claims = { sessionId: 'original', revision: 27 };
  ui.update(claims);
  const release = ui.hold('connect');
  const requests = () => ui.deliveries.slice(ui.start);
  ui.click('reconnect');
  await vi.waitFor(() => expect(requests().filter(r => r.method === 'connect')).toHaveLength(1));
  expect(requests().slice(0, requests().findIndex(r => r.method === 'connect')).some(r => r.method === 'session.state')).toBe(true);
  expect.soft(requests().filter(r => r.method === 'connect').map(r => r.args)).toEqual([[{ port: first }, { resume: claims }]]);
  ui.publish({ ...online(other), script: draft('竞争稿') });
  await ui.flush();
  expect.soft(ui.status()).not.toBe('已连接');
  expect.soft(ui.input()?.value).toBe(ui.typed);
  ui.failConnect('原软件连接已变化，请重新打开正确工作台');
  release();
  await ui.flush();
  ui.publish({ ...online(other), script: draft('迟到稿') });
  await ui.flush();
  expect.soft(ui.status()).not.toBe('已连接');
  expect.soft(ui.input()?.value).toBe(ui.typed);
  expect.soft(await ui.exported()).toEqual(ui.script);
  expect(requests().filter(r => r.method !== 'session.state').map(r => r.method)).toEqual(['connect']);
});

it.each(['SESSION_BUSY', 'RESUME_CONFLICT'])('恢复先被 %s 拒绝，另一客户端随后才发布在线状态，页面不能因此派发业务', async code => {
  const ui = await editingPage();
  const error = code + ': 正在连接软件';
  const identity = { sessionId: 'original', revision: 28 };
  ui.update(identity);
  const replies: unknown[] = [];
  ui.clients[0].on('message', raw => replies.push(JSON.parse(String(raw))));
  ui.failConnect(error);
  const attempts = () => ui.deliveries.slice(ui.start).filter(r => r.method === 'connect');
  ui.click('reconnect');
  await vi.waitFor(() => {
    expect(attempts()).toHaveLength(1);
    expect(attempts()[0]).toMatchObject({ connection: 1, args: [{ port: first }, resume(identity)] });
    expect(replies).toContainEqual(expect.objectContaining({ id: attempts()[0].id, ok: false, error }));
  });
  await ui.flush();
  expect(ui.status()).not.toBe('已连接');
  expect(ui.input()?.value).toBe(ui.typed);
  // 只改变软件端口，稿件和会话保持一致，确保不会借助稿件冲突拦住错误运行。
  ui.publish(online(other));
  await ui.flush();
  await verifyRejectedPage(ui);
  expect(ui.deliveries.slice(ui.start).filter(r => r.method !== 'session.state').map(r => r.method)).toEqual(['connect']);
});

it.each([[other, '原稿'], [other, '异稿'], [first, '原稿'], [first, '异稿']] as const)('软件掉线后原连接握手发现其它端口，被拒绝后端口 %i 的迟到%s不得解锁业务或换稿', async (port, kind) => {
  const ui = await editingPage();
  const { start, status, script } = ui;
  const release = ui.hold('session.state');
  ui.click('reconnect');
  await vi.waitFor(() => expect(ui.deliveries.slice(start).map(r => [r.connection, r.method])).toEqual([[1, 'session.state']]));
  ui.update(online(other));
  release();
  await vi.waitFor(() => {
    const visible = ui.doc.body.cloneNode(true) as HTMLElement;
    visible.querySelectorAll('script, style, [hidden], [aria-hidden="true"]').forEach(element => element.remove());
    expect(visible.textContent).toMatch(/(?:重开|重新打开|重新进入|重新选择).{0,14}工作台|工作台.{0,14}(?:重新打开|重新进入|重新选择)/);
    expect(status()).not.toBe('已连接');
  });
  const late = kind === '原稿' ? script : draft('迟到的另一稿');
  ui.publish({ ...online(port), script: late });
  if (kind === '异稿') ui.emit('load-script', late);
  await ui.flush();
  await verifyRejectedPage(ui);
  expect(ui.deliveries.slice(start).map(r => r.method)).toEqual(['session.state']);
});

async function verifyRejectedPage(ui: Awaited<ReturnType<typeof editingPage>>) {
  const { start, status, script } = ui;
  expect.soft(ui.input()?.value).toBe(ui.typed);
  expect.soft(await ui.exported()).toEqual(script);
  expect.soft(status()).not.toBe('已连接');
  expect.soft(ui.button('toggle-record')?.disabled).toBe(true);
  expect.soft(ui.button('pick')?.disabled).toBe(true);
  expect(ui.button('run-all')).toBeTruthy();
  ui.button('run-all')!.click();
  await ui.flush();
  // 错误实现已派发时也让其回包处理完毕，防止页面清理和未完成的调用相互干扰。
  if (ui.deliveries.slice(start).some(r => r.method === 'playback')) {
    await vi.waitFor(() => expect(ui.button('run-all')?.disabled).toBe(false));
    await ui.flush();
  }
  expect.soft(ui.input()?.value).toBe(ui.typed);
  expect.soft(await ui.exported()).toEqual(script);
}
