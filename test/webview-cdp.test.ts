// 测试先行（M2-webview，方案 C）：沙箱 webview 内层 execution context 可达性。
// 先于 src/cdp/webview-session.ts / targets.ts / adapter.ts 的实现存在。
// 通过 ATG_RENDERED_TEXT_ELECTRON 启动专用原生 guest，检验真实编辑和业务 input 事件。

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication } from 'playwright';
import { describe, it, expect } from 'vitest';
import { JSDOM } from './helpers/dom';

// ---- 待测模块（实现前先声明契约）----
import { WebviewCdpTarget } from '../src/cdp/webview-session';
import { enumerateTargets } from '../src/cdp/targets';
import type { RawCdpTarget } from '../src/cdp/targets';

// ---------------------------------------------------------------------------
// 1) WebviewCdpTarget：独立 CDP 会话 + 内层 context 管理（mock WebSocket）
// ---------------------------------------------------------------------------

// 用 EventEmitter 模拟 ws，注入可控的 CDP 消息往返。
import { EventEmitter } from 'node:events';
import WebSocket from 'ws';

let mockHandler: (msg: any) => any = () => ({ id: 0, result: {} });

class MockWs extends EventEmitter {
  sent: any[] = [];
  readyState: number = WebSocket.OPEN;
  constructor(_url?: any, _opts?: any) {
    super();
  }
  send(raw: string, callback?: (error?: Error) => void) {
    const msg = JSON.parse(raw);
    this.sent.push(msg);
    // Renderer promises settle before a CDP Runtime.evaluate response with awaitPromise.
    const reply = mockHandler(msg);
    queueMicrotask(() => callback?.());
    if (reply) void Promise.resolve(reply).then(
      value => this.push(value),
      error => this.push({ id: msg.id, error: { message: String(error) } }),
    );
  }
  close() { this.readyState = WebSocket.CLOSED; this.emit('close', 1000, Buffer.alloc(0)); }
  terminate() { this.close(); }
  // 模拟服务端主动推送（如 executionContextCreated）
  push(event: any) {
    this.emit('message', JSON.stringify(event));
  }
}

function makeTargetWithMock(handler: (msg: any) => any, wsUrl = 'ws://mock/webview') {
  mockHandler = handler;
  const ws = new MockWs(wsUrl) as any;
  const t = new WebviewCdpTarget('wv1', wsUrl, ws);
  return { t, ws };
}

describe('WebviewCdpTarget（方案 C 核心）', () => {
  it('连接后列出 execution contexts，并识别内层 UI context', async () => {
    const { t, ws } = makeTargetWithMock((msg) => {
      if (msg.method === 'Runtime.evaluate' && msg.params.expression.includes('querySelectorAll')) {
        // 默认 context 无 textbox；内层 context (id=3) 有
        const ctxId = msg.params.contextId;
        const hasBox = ctxId === 3;
        return {
          id: msg.id,
          result: {
            result: {
              type: 'number',
              value: hasBox ? 1 : 0,
            },
          },
        };
      }
      if (msg.method === 'Runtime.enable' || msg.method === 'Runtime.runIfWaitingForDebugger') {
        return { id: msg.id, result: {} };
      }
      return { id: msg.id, result: {} };
    });

    // 注入两个 context：默认(1) 空，内层(3) 有 UI
    ws.push({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, auxData: { isDefault: true } } } });
    ws.push({ method: 'Runtime.executionContextCreated', params: { context: { id: 3, auxData: { isDefault: false } } } });

    const inner = await t.findUiContext();
    expect(inner).toBe(3);
  });

  it('evaluate 自动转发到内层 context（contextId 正确）', async () => {
    let capturedCtx: number | undefined;
    const { t, ws } = makeTargetWithMock((msg) => {
      if (msg.method === 'Runtime.evaluate') {
        capturedCtx = msg.params.contextId;
        return { id: msg.id, result: { result: { type: 'string', value: '你好' } } };
      }
      return { id: msg.id, result: {} };
    });
    ws.push({ method: 'Runtime.executionContextCreated', params: { context: { id: 1, auxData: { isDefault: true } } } });
    ws.push({ method: 'Runtime.executionContextCreated', params: { context: { id: 3, auxData: { isDefault: false } } } });

    const val = await t.evaluate('document.querySelector("[role=textbox]").textContent', undefined);
    expect(val).toBe('你好');
    expect(capturedCtx).toBe(3); // 自动选内层 context
  });

  it.each(['allow', 'cancel', 'move-focus', 'rewrite-in-microtask'] as const)('preserves the original guest edit in scenario %s', async mode => {
    const { window } = new JSDOM('<div id="other" contenteditable="true">Keep</div>' +
      '<div id="draft" contenteditable="true">已有草稿</div>', { runScripts: 'outside-only' });
    const { document } = window;
    const draft = document.getElementById('draft')!;
    const other = document.getElementById('other')!;
    // jsdom has no layout or rendered-text reader. Both fixture fields contain visible, single-line text.
    Object.defineProperties(window.HTMLElement.prototype, {
      isContentEditable: { get() { return (this as HTMLElement).getAttribute('contenteditable') === 'true'; } },
      innerText: { get() { return (this as HTMLElement).textContent; } },
      getBoundingClientRect: { value: () => new window.DOMRect(0, 0, 120, 32) },
    });
    other.focus();
    const before: { owner: string; value: string | null; cancelable: boolean }[] = [];
    const inputs: { owner: string; value: string | null }[] = [];
    let hostValue = 'host draft';
    document.addEventListener('beforeinput', event => {
      const node = event.target as HTMLElement;
      before.push({ owner: node.id, value: node.textContent, cancelable: event.cancelable });
      if (mode === 'cancel') event.preventDefault();
      if (mode === 'move-focus') other.focus();
    });
    document.addEventListener('input', event => {
      const node = event.target as HTMLElement;
      inputs.push({ owner: node.id, value: node.textContent });
      if (mode === 'rewrite-in-microtask') queueMicrotask(() => { node.textContent = '应用回写'; });
    });
    // Supply jsdom's missing browser editing operation. The active DOM selection determines the recipient.
    document.execCommand = (command, _ui, value) => {
      const selection = window.getSelection();
      const owner = document.activeElement;
      if (!selection?.rangeCount || !owner || !owner.contains(selection.anchorNode)) return false;
      const range = selection.getRangeAt(0);
      if (command !== 'insertText' && command !== 'delete') return false;
      range.deleteContents();
      if (command === 'insertText') range.insertNode(document.createTextNode(value ?? ''));
      owner.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
      return true;
    };
    const { t, ws } = makeTargetWithMock(async msg => {
      if (msg.method === 'Runtime.evaluate') {
        expect(msg.params.contextId).toBe(3);
        try {
          const value = await window.eval(msg.params.expression);
          return { id: msg.id, result: { result: { type: typeof value, value } } };
        } catch (error) { return { id: msg.id, result: { exceptionDetails: { text: String(error) } } }; }
      }
      // Like the owned Electron when its host has keyboard focus, an unscoped keyboard insert edits the host.
      if (msg.method === 'Input.insertText') hostValue += msg.params.text;
      return { id: msg.id, result: {} };
    });
    ws.push({ method: 'Runtime.executionContextCreated', params: { context: { id: 3, auxData: { isDefault: false } } } });
    try {
      const fill = t.fill('#draft', '新草稿');
      if (mode === 'allow') await fill;
      else await expect.soft(fill).rejects.toThrow();
      expect.soft(before).toContainEqual({ owner: 'draft', value: '已有草稿', cancelable: true });
      const edited = mode === 'allow' || mode === 'rewrite-in-microtask';
      expect.soft(inputs).toEqual(edited ? [{ owner: 'draft', value: '新草稿' }] : []);
      const expected = { allow: '新草稿', cancel: '已有草稿', 'move-focus': '已有草稿', 'rewrite-in-microtask': '应用回写' };
      expect.soft(draft.textContent).toBe(expected[mode]);
      expect.soft(other.textContent).toBe('Keep');
      expect(hostValue).toBe('host draft');
    } finally { t.dispose(); window.close(); }
  });

  // pageText 是断言兜底的落点，webview 路径最容易出问题：
  // 内层 context 可能尚未就绪（真机上 WEBVIEW_NO_CONTEXT），且 innerText 在
  // 未完成布局的文档上会返回空。取不到必须安静返回 null 交上层降级，不能抛。
  describe('WebviewCdpTarget.pageText（整页文本兜底）', () => {
    const withCtx = (handler: (msg: any) => any) => {
      const r = makeTargetWithMock(handler);
      r.ws.push({ method: 'Runtime.executionContextCreated', params: { context: { id: 3, auxData: { isDefault: false } } } });
      return r;
    };

    it('返回内层 context 的整页文本（纯 div 文字也拿得到）', async () => {
      let ctxId: number | undefined;
      const { t } = withCtx((msg) => {
        if (msg.method === 'Runtime.evaluate') {
          ctxId = msg.params.contextId;
          return { id: msg.id, result: { result: { type: 'string', value: '保存成功，共 3 条' } } };
        }
        return { id: msg.id, result: {} };
      });
      await expect(t.pageText()).resolves.toBe('保存成功，共 3 条');
      expect(ctxId).toBe(3);
    });

    it('带 selector 时取子树文本，选择器被正确注入表达式', async () => {
      let expr = '';
      const { t } = withCtx((msg) => {
        if (msg.method === 'Runtime.evaluate') {
          expr = msg.params.expression;
          return { id: msg.id, result: { result: { type: 'string', value: '搜索完成' } } };
        }
        return { id: msg.id, result: {} };
      });
      await expect(t.pageText('#result')).resolves.toBe('搜索完成');
      expect(expr).toContain('"#result"');
      expect(expr).toContain('querySelector');
    });

    it('evaluate 抛错（内层 context 未就绪）时返回 null，不把异常抛给断言层', async () => {
      const { t } = withCtx((msg) => {
        if (msg.method === 'Runtime.evaluate') {
          return { id: msg.id, error: { message: 'Cannot find context' } };
        }
        return { id: msg.id, result: {} };
      });
      await expect(t.pageText()).resolves.toBeNull();
    });

    it('页面返回非字符串时不崩，统一转字符串', async () => {
      const { t } = withCtx((msg) => {
        if (msg.method === 'Runtime.evaluate') {
          return { id: msg.id, result: { result: { type: 'number', value: 42 } } };
        }
        return { id: msg.id, result: {} };
      });
      await expect(t.pageText()).resolves.toBe('42');
    });
  });
});

// ---------------------------------------------------------------------------
// 2) enumerateTargets 工厂：webview 走独立 native CDP 会话（OCP）
// ---------------------------------------------------------------------------

describe('enumerateTargets 工厂（方案 C 路径）', () => {
  it('webview 原始 target 带 webSocketDebuggerUrl 时建 WebviewCdpTarget', async () => {
    const raw: RawCdpTarget[] = [
      { id: 'p1', type: 'page', title: 'main', url: 'vscode-file://app', webSocketDebuggerUrl: 'ws://x/page' },
      {
        id: 'wv1',
        type: 'iframe',
        title: 'dialog',
        url: 'vscode-webview://abc',
        webSocketDebuggerUrl: 'ws://x/webview1',
      },
    ];
    // 提供假的 ws 构造器，避免真实连接；提供假 browser 以匹配 page 目标。
    const fakeWsCtor: any = (url: string) => new MockWs(() => ({ id: 0, result: {} }));
    // The Page exposes a fixed native ID through its own context; display URL is not identity.
    const fakePage = { url: () => 'vscode-file://app', isClosed: () => false };
    const fakeContext = {
      pages: () => [fakePage],
      newCDPSession: async (selected: unknown) => {
        if (selected !== fakePage) throw new Error('Page belongs to another context');
        return {
          send: async (method: string) => {
            if (method !== 'Target.getTargetInfo') throw new Error(`Unexpected fixture CDP method ${method}`);
            return { targetInfo: { targetId: 'p1' } };
          },
          detach: async () => undefined,
        };
      },
    };
    Object.assign(fakePage, { context: () => fakeContext });
    const fakeBrowser = { contexts: () => [fakeContext] } as any;
    const entries = await enumerateTargets(fakeBrowser, raw, fakeWsCtor as any);
    expect(entries.length).toBe(2);
    expect(entries[0].target.type).toBe('page');
    expect(entries[1].target.type).toBe('webview');
    expect(entries[1].target).toBeInstanceOf(WebviewCdpTarget);
  });
});

// ---------------------------------------------------------------------------
// 3) 专用 Electron 实例。宿主和 guest 都有同名编辑区，业务监听记录归属与次数。
// ---------------------------------------------------------------------------

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixturePath = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
type GuestElement = HTMLElement & { executeJavaScript<T>(expression: string): Promise<T> };
type InputReceipt = { field: string; value: string; trusted: boolean };
type EditorState = { draft: string; other: string; events: InputReceipt[] };

describe.runIf(!!executablePath)('owned native Electron contenteditable', () => {
  it('replaces a preexisting draft exactly once in its guest and restores its original value', async () => {
    const { PlaywrightCdpAdapter } = await import('../src/cdp/adapter');
    const adapter = new PlaywrightCdpAdapter();
    const profile = await mkdtemp(join(tmpdir(), 'atg-contenteditable-'));
    let app: ElectronApplication | undefined;
    try {
      app = await _electron.launch({ executablePath, args: [fixturePath, '--user-data-dir=' + profile] });
      const host = await app.firstWindow();
      await host.waitForFunction(() => document.body.dataset.guestReady === 'yes');
      const embed = host.locator('webview');
      const arrange = (scope: string) => `(() => {
        const main = document.querySelector('main');
        main.innerHTML = '<div id="other" role="textbox" aria-label="Other draft" contenteditable="true">Keep</div>' +
          '<div id="draft" role="textbox" aria-label="Dispatch draft" contenteditable="true"></div>';
        document.getElementById('draft').textContent = ${JSON.stringify(scope)} + ' 你好，已有内容';
        window.fillReceipts = [];
        main.addEventListener('input', event => window.fillReceipts.push({
          field:event.target.id, value:event.target.textContent, trusted:event.isTrusted
        }));
        document.getElementById('other').focus();
      })()`;
      await host.evaluate(arrange('Host'));
      await embed.evaluate((el, source) => (el as GuestElement).executeJavaScript(source), arrange('Guest'));
      const read = `({ draft:document.getElementById('draft').textContent, other:document.getElementById('other').textContent,
        events:window.fillReceipts })`;
      const readGuest = () => embed.evaluate((el, source) => (el as GuestElement).executeJavaScript<EditorState>(source), read);
      const before = await readGuest();
      const hostBefore = await host.evaluate<EditorState>(read);
      expect(before).toEqual({ draft:'Guest 你好，已有内容', other:'Keep', events:[] });

      const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
      await adapter.connect({ port });
      const guests = adapter.listTargets().filter(t => t.type === 'webview' && t.title === 'Scoped guest ledger');
      expect(guests).toHaveLength(1);
      adapter.selectTarget(guests[0].id);
      const value = '新稿 · 427';
      expect(value).not.toBe(before.draft);
      const locator = { css: '[role="textbox"]', name: 'Dispatch draft' };
      let changed: EditorState;
      let cleared: EditorState;
      try {
        await adapter.fill(locator, value);
        changed = await readGuest();
        await adapter.fill(locator, '');
        cleared = await readGuest();
      } finally {
        await adapter.fill(locator, before.draft);
      }
      const send = { field: 'draft', value, trusted: true };
      const remove = { field: 'draft', value: '', trusted: true };
      const restore = { field: 'draft', value: before.draft, trusted: true };
      expect.soft(changed).toEqual({ draft: value, other: 'Keep', events: [send] });
      expect.soft(cleared).toEqual({ draft: '', other: 'Keep', events: [send, remove] });
      expect.soft(await readGuest()).toEqual({ ...before, events: [send, remove, restore] });
      expect(await host.evaluate(read)).toEqual(hostBefore);
    } finally {
      try { await adapter.disconnect(); }
      finally {
        try { await app?.close(); }
        finally { await rm(profile, { recursive: true, force: true, maxRetries: 4 }); }
      }
    }
  }, 30_000);
});
