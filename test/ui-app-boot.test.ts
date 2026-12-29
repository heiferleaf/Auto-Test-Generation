// @vitest-environment jsdom
// 关键补强（暴露盲区后的强制防护，见 CODEBUDDY.md §4.1）：
// 此前 8 个 UI e2e case 全部用 bootShell() 直接 new UiShell() ，
// **绕过了真实浏览器入口 app.ts 的 boot()**。用户实际打开的是经 app.ts 启动的页面，
// 而测试从未执行过 app.ts —— 这正是「测试全绿、浏览器点不动」的盲区来源。
//
// 本文件在 import app.ts 之前先就位 #app 挂载点（贴近真实浏览器：
// script type=module 执行时 DOM 已就绪），真正执行 boot()，覆盖两条用户真实路径：
//   A) 默认模式工作台服务握手失败时说明原因，保留本地编辑，不能运行或录制；
//   B) ?demo=1 显式演示：DemoKernel，点击录制进入态、再点复位。
// 禁止再用内部 API 直调冒充用户路径。

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// jsdom 的 WebSocket 会真去连 localhost:5173/kernel-ws 并失败（行为不确定/慢）。
// 握手失败只说明工作台不可达，尚未获得被测软件及调试端口的状态。
class MockWebSocket {
  onopen: (() => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  onmessage: ((e: unknown) => void) | null = null;
  constructor(_url: string) {
    // 异步通知，留给调用方注册 onerror。
    setTimeout(() => this.onerror?.(new Error('mock ws connect failed')), 0);
  }
  send() {}
  close() {}
}

function expectServiceNotice() {
  const banner = document.querySelector<HTMLElement>('[data-banner]');
  expect(banner).toBeTruthy();
  expect(banner!.hidden).toBe(false);
  const text = banner!.textContent ?? '';
  expect(text).toMatch(/工作台|服务|WebSocket/i);
  expect(text).toMatch(/失败|无法|连不上|不可用|不可达|未连|中断|断开|失联|离线|未启动|未运行/);
  expect(text).toMatch(/检查|确认|核实|重试|再试|重开|重启|重新打开|重新启动|启动后|再连接|请.{0,8}(?:重连|启动|打开|开启|连接)/);
  // Explaining that CDP was never checked is truthful. Claiming it was probed
  // and no software could be found is not supported by a failed WS handshake.
  expect(text).not.toMatch(/未连接靶机|(?:未检测到|未发现|未找到|没有找到|无法连接).{0,8}(?:应用|软件|靶机)|(?:应用|软件|靶机).{0,5}(?:未启动|未运行|离线|掉线)|(?:调试端口|CDP|9222|自动探测).{0,24}(?:均无|没有发现|不可用|拒绝连接|无响应|未开放|连接失败)|(?:请|建议).{0,6}(?:检查|开启|启动).{0,8}(?:调试端口|CDP|被测软件)/i);
  expect(banner!.classList.contains('banner--demo')).toBe(false);
}

describe('app.ts boot() 真实入口（用户实际打开的页面）', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  beforeEach(() => {
    // 真实浏览器里 <script type=module> 在 DOM 解析后执行，#app 已存在。
    // 必须在 import app.ts 之前就位，否则 boot() 即时执行时 getElementById('app') 为 null。
    // 先清空 body：app.ts 的 boot() 用 document.getElementById('app') 取挂载点，
    // 多 case 累积多个 #app 会导致取到旧的、已脱离当前测试的节点（测试隔离陷阱）。
    // vi.resetModules：ESM import 有缓存，不 reset 则仅首个 case 真正执行 boot()。
    document.body.innerHTML = '';
    vi.resetModules();
    vi.stubGlobal('WebSocket', MockWebSocket);
    window.history.replaceState({}, '', '/');
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const mount = document.createElement('div');
    mount.id = 'app';
    document.body.appendChild(mount);
  });

  it('默认模式的工作台握手失败，保留操作栏，明确服务问题，不误报软件或调试端口', async () => {
    await import('../src/ui/app');
    await vi.waitFor(() => expect(document.querySelector('[data-banner]')).toBeTruthy());

    const actions = document.querySelector('[data-actions]');
    expect(actions).toBeTruthy();
    const recBtn = document.querySelector('[data-action="toggle-record"]');
    expect(recBtn).toBeTruthy();
    expect(recBtn!.textContent).toContain('开始录制');

    expectServiceNotice();
  });

  it('工作台服务无法连接仍可本地写稿，点击运行或录制不派发业务，保留连接提示', async () => {
    const send = vi.spyOn(MockWebSocket.prototype, 'send');
    await import('../src/ui/app');
    await vi.waitFor(() => expect(document.querySelector('[data-banner]')).toBeTruthy());

    const recBtn = () => document.querySelector('[data-action="toggle-record"]') as HTMLButtonElement;
    const dot = () => document.querySelector('.rec-dot');

    expect(dot()?.classList.contains('on')).toBe(false);
    expect(recBtn().disabled).toBe(true);
    recBtn().click();
    const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
    click('[data-action="insert"]');
    click('[data-insert-type="wait"]');
    const input = document.querySelector<HTMLInputElement>('[data-edit-field="params.durationMs"]')!;
    input.value = '731';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    click('[data-action="save-edit"]');
    expect(document.querySelectorAll('[data-cfg-node]')).toHaveLength(1);
    click('[data-action="run-all"]');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(send).not.toHaveBeenCalled();
    expect(dot()?.classList.contains('on')).toBe(false);
    expect(document.querySelector('[data-cfg-node]')?.getAttribute('data-cfg-status')).toBe('pending');
    click('[data-action="close-inspector"]');
    click('[data-cfg-node]');
    click('[data-action="edit"]');
    expect(document.querySelector<HTMLInputElement>('[data-edit-field="params.durationMs"]')?.value).toBe('731');
    expectServiceNotice();
  });

  it('?demo=1：演示内核，点击开始录制进入态、再次点击复位', async () => {
    // 模拟 ?demo=1：在 import 前改写 location.search
    window.history.replaceState({}, '', '/?demo=1');
    await import('../src/ui/app');
    await new Promise((r) => setTimeout(r, 50));

    const banner = document.querySelector('[data-banner]');
    expect(banner?.textContent).toContain('演示模式');
    // 显式 demo 横幅应为琥珀色变体（区别于红色降级条）
    expect(banner?.classList.contains('banner--demo')).toBe(true);

    const recBtn = () => document.querySelector('[data-action="toggle-record"]') as HTMLButtonElement;
    const dot = () => document.querySelector('.rec-dot');

    expect(dot()?.classList.contains('on')).toBe(false);
    expect(recBtn().disabled).toBe(false);
    recBtn().click();
    await new Promise((r) => setTimeout(r, 30));
    expect(dot()?.classList.contains('on')).toBe(true);
    expect(document.querySelector('[data-recording-banner]')?.textContent).toContain('录制中');

    recBtn().click();
    await new Promise((r) => setTimeout(r, 200));
    expect(dot()?.classList.contains('on')).toBe(false);
  });
});
