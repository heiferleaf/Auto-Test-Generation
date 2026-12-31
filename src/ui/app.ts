// 浏览器入口：实例化 UiShell 并绑定面板交互（M3.3 可视化蒙版 UI 壳）。
//
// 运行方式（本地宿主）：`npm run ui`（src/ui/serve.ts 起 HTTP server 托管本页 + index.html）。
// 演示内核：内置 DemoKernel，无需真机即可查看完整交互形态（供 UI 设计 / 人工验收）。
//
// 关于真机连接（重要架构说明）：
//   PlaywrightCdpAdapter 依赖 Node 原生模块（playwright/ws/child_process/fs），
//   无法在浏览器页面内运行。因此页面经 WebSocket 桥接真机：
//   WsKernel（浏览器侧 UiKernel 代理）↔ /kernel-ws ↔ bridge-server（Node 侧持有 PlaywrightCdpAdapter）。
//   `?live=1` 即走此真机链路，已验证可枚举目标、录制、截图流、回放（见 scripts/verify-ui-live.mjs）。
//   显式 ?demo=1 用模拟内核。?preview=1 只打开脚本查看器，不创建执行内核。

import { UiShell, type UiKernel } from './shell';
import type { Locator } from '../cdp/contracts';
import { WsKernel } from './ws-kernel';
import { RpcTransportError } from '../transport/rpc-client';
import { checkApplication, checkService } from './workbench-reconnect';
import { resolveCdpPort } from './cdp-port';
import { playIntro } from './intro';
import { openScriptPreview } from './script-preview';

/** 浏览器内演示内核：行为与单测 MockKernel 同构，但独立存在（测试文件不进浏览器）。 */
class DemoKernel implements UiKernel {
  private targets = [
    { id: 'main', type: 'page', title: '主窗口', url: 'app://main' },
    { id: 'wv1', type: 'webview', title: '设置面板', url: 'vscode-webview://x' },
  ];
  async connect() { /* demo: 模拟已连接 */ }
  async disconnect() {}
  listTargets() { return this.targets as any; }
  selectTarget(_id: string) {}
  async click(_l: Locator) { log('click', _l); }
  async fill(_l: Locator, v: string) { log('fill', _l, v); }
  async select(_l: Locator, o: string) { log('select', _l, o); }
  async hover(_l: Locator) { log('hover', _l); }
  async wait(_o: any) {}
  async eval(_c: string) { return undefined; }
  async snapshot() { return []; }
  async pageText() { return null; }
  async query() { return undefined; }
  async screenshot() {
    // Match WsKernel's browser-safe base64 representation, with an actual PNG for the image stage.
    return 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jV1sAAAAASUVORK5CYII=' as unknown as Buffer;
  }
  async locateVisual(_l: Locator) {
    return { x: 40, y: 60, width: 120, height: 36, visible: true, inViewport: true };
  }
  startRecording() { log('startRecording'); }
  async stopRecording() {
    // 演示：返回两条示例交互
    return [
      { type: 'click', locator: { role: 'button', name: '登录' } },
      { type: 'fill', locator: { testId: 'username' }, params: { value: 'demo_user' } },
    ] as any;
  }
  /** 演示用事件通道（与 WsKernel 的 on/off 同形，让演示模式也能看到逐步回显）。 */
  private listeners = new Map<string, Set<(d: unknown) => void>>();
  on(event: string, cb: (d: unknown) => void) {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(cb);
  }
  off(event: string, cb: (d: unknown) => void) {
    this.listeners.get(event)?.delete(cb);
  }
  private emit(event: string, data: unknown) {
    this.listeners.get(event)?.forEach((cb) => cb(data));
  }

  async playback(script: import('../types/step').Script, fromStepId?: string) {
    log('playback', script.steps.length, 'steps');
    // 演示逐步进度：与真机桥经 'step-progress' 推送的形态一致（UiShell 不感知差异）。
    // 支持「从此处运行」：前序跳过 fromStepId 之前的顶层步骤（演示与真机语义一致）。
    let started = fromStepId === undefined;
    for (const s of script.steps) {
      if (!started) {
        if (s.id === fromStepId) started = true;
        else continue;
      }
      this.emit('step-progress', { stepId: s.id, status: 'running' });
      await new Promise((r) => setTimeout(r, 300));
      this.emit('step-progress', { stepId: s.id, status: 'pass' });
    }
    return { ok: true } as const;
  }
}

function log(...args: unknown[]) {
  // 演示日志：可在控制台面板查看编排调用
  // eslint-disable-next-line no-console
  console.log('[UiShell]', ...args);
}

function boot() {
  const mount = document.getElementById('app')!;
  const query = new URLSearchParams(location.search);
  // Even a copied live URL with a port or demo flag must remain inert in preview mode.
  if (query.getAll('preview').includes('1')) {
    openScriptPreview(mount, location.hash.slice(1));
    return;
  }
  const demo = query.get('demo') === '1';
  let destination: { port: number } | undefined;
  if (!demo && query.has('cdp')) {
    // Do not even subscribe to an unrelated workbench on a malformed link.
    try { destination = { port: resolveCdpPort(location.search) }; }
    catch (error) {
      const warning = document.createElement('p');
      warning.setAttribute('role', 'alert');
      warning.textContent = error instanceof Error ? error.message : '请检查工作台地址中的调试端口。';
      mount.replaceChildren(warning);
      return;
    }
  }

  // 真机内核：WsKernel 经 WebSocket 桥接 Node 侧 PlaywrightCdpAdapter；
  // 显式 demo 模式：DemoKernel（浏览器可运行，无需真机，操作为模拟）。
  // 二者都满足 UiKernel 接口，UiShell 不感知差异（DIP）。
  const kernel: UiKernel = demo
    ? new DemoKernel()
    : new WsKernel(`ws://${location.host}/kernel-ws`);

  const shell = new UiShell({ kernel, mount });

  // 刷新顶部录制指示灯（录制态变化后）。
  const refreshHeader = () => {
    const dot = mount.querySelector('.ui-shell-header .rec-dot') as HTMLElement | null;
    if (dot) dot.classList.toggle('on', shell.isRecording());
  };
  mount.addEventListener('click', (e) => {
    const el = (e.target as HTMLElement).closest('[data-action="toggle-record"]');
    if (el) refreshHeader();
  });

  // 显式 demo：提示为模拟，不连真机。
  if (demo) {
    shell.setBanner('演示模式（显式 ?demo=1）：内置示例内核，操作为模拟，不驱动真实软件。', true);
    void shell.connect().then(() => {
      shell.setBanner('演示模式（显式 ?demo=1）：内置示例内核，操作为模拟，不驱动真实软件。', true);
    });
  } else {
    // 默认连真机：连接成功后不刷实时画面；截图跟步骤走。
    // 失败 → 降级：顶部红条提示，但面板仍可手动插入/编辑步骤（操作不下发）。
    shell.connect(destination)
      .then(() => { refreshHeader(); })
      .catch((e) => {
        if (!mount.isConnected) return; // A delayed bridge rejection belongs to the closed workbench.
        // A failed socket handshake tells us nothing about the application or its ports.
        console.error('[UiShell] 连接失败:', e instanceof Error ? e.message : e);
        shell.setBanner(e instanceof RpcTransportError ? checkService : checkApplication);
      });
  }

  // 先渲染骨架（含可能的降级横幅）
  shell.render();

  // 开场粒子进场必须在 render() 之后挂：落点坐标是实测 .ui-shell-wordmark 矩形算的，
  // 元素得先存在才量得到。进场层挂在 body 上，后续 render() 重建也冲不掉它。
  // 条件不满足（减少动效 / 无 2d 上下文 / 量不到矩形）时 playIntro 自己走降级，这里不关心返回值。
  playIntro();

  // 演示模式才放两条种子步，让无靶机时也能看见 CFG 形态。
  // 真机工作台必须空脚本起步：click/fill 只能来自靶机录制（spec §2.2）。
  if (demo) {
    shell.insertStep({ id: 'seed-1', type: 'click', source: 'recorded', locator: { role: 'button', name: '打开设置' } });
    shell.insertStep({ id: 'seed-2', type: 'fill', source: 'recorded', locator: { testId: 'search' }, params: { value: '关键词' } });
  }

  // 用户交互（插入 4 类、编辑区、建组、运行、导出、录制……）全部由 UiShell 内部事件委托处理，
  // app.ts 不再用 prompt/alert 实现交互（避免 jsdom 不可测、且不符合 spec §2.6 真实编辑区）。
  // app.ts 仅负责：内核装配（DemoKernel / WsKernel）、真机连接与截图流、录制指示灯刷新。
  // 录制指示灯刷新（refreshHeader）与 click 订阅已在上方 boot 开头定义。
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
