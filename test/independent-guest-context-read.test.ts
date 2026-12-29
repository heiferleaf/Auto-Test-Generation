import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import type { Script, Step } from '../src/types/step';
import { ContextFixture, sourceModule } from './helpers/independent-default-operation-context';

const { runScript } = await import(/* @vite-ignore */ sourceModule('src/executor/executor.ts')) as typeof import('../src/executor/executor');

// Run the executor without a screenshot plan. Each business command is
// independently recognizable on the wire and in the receiving document.
const base = { id: 'accept', source: 'agent', target: 'B' } as const;
const steps: Record<'eval' | 'select' | 'click', Step> = {
  eval: { ...base, type: 'eval', params: { code: 'window.acceptOrder8291()' } },
  select: { ...base, type: 'select', locator: { css: '#statusChoice' }, params: { value: 'ship-8291' } },
  click: { ...base, type: 'click', locator: { css: '#manage' } },
};

it.each([
  { action: 'eval', ordersFirst: true, fault: 'none' }, { action: 'eval', ordersFirst: true, fault: 'disconnect' },
  { action: 'eval', ordersFirst: false, fault: 'none' }, { action: 'eval', ordersFirst: false, fault: 'disconnect' },
  { action: 'eval', ordersFirst: true, fault: 'reuse' },
  { action: 'select', ordersFirst: true, fault: 'none' }, { action: 'select', ordersFirst: true, fault: 'reuse' },
  { action: 'click', ordersFirst: true, fault: 'none' }, { action: 'click', ordersFirst: true, fault: 'reuse' },
] as const)('selects a guest document before $action (orders first=$ordersFirst, $fault)', async ({ action, ordersFirst, fault }) => {
  const script: Script = {
    schema: 'electron-auto-test/step/v2', app: { name: 'Orders' },
    steps: [steps[action], { id: 'next', source: 'agent', target: 'A', type: 'click', locator: { css: '#manage' } }],
  };
  const fixture = new ContextFixture();
  const replacement = fault === 'reuse' ? new ContextFixture() : undefined;
  const orders = fixture.b.window;
  const frame = orders.document.createElement('iframe');
  frame.style.cssText = 'position:fixed;left:200px;top:10px;width:200px;height:140px';
  orders.document.body.append(frame);
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  const original = { id: ordersFirst ? 7 : 5, frameId: 'B', window: orders, uniqueId: '100.7' };
  const updated = replacement && { ...original, uniqueId: '101.7', window: replacement.b.window };
  const views = [original, { id: 6, frameId: 'notes', window: frame.contentWindow, uniqueId: '100.6' }];
  if (!ordersFirst) views.reverse();
  const sent: string[] = [], received: string[] = [], progress: string[] = [], errors: string[] = [];
  const inspected: string[] = [];
  const choices: HTMLSelectElement[] = [];
  const mouse: string[] = [];
  const handles = new Map<string, { view: typeof original; value: unknown; group: string }>();
  let nextHandle = 0;
  let pressed: Element | null = null;
  let dropped = false, switched = false;
  try {
    await once(server, 'listening');
    await fixture.start();
    for (const view of updated ? [...views, updated] : views) {
      const name = view === updated ? 'replacement' : view.frameId;
      const doc: Document = view.window.document;
      // jsdom has no layout or rendered text. Only the order has a visible control.
      view.window.Element.prototype.checkVisibility = function (this: Element) {
        if (!sent.length) inspected.push(view.frameId + ':' + this.tagName);
        return this.isConnected;
      };
      Object.defineProperty(view.window.HTMLElement.prototype, 'innerText', { get() { return this.textContent; } });
      view.window.HTMLElement.prototype.getClientRects = function (this: HTMLElement) {
        const box = this.getBoundingClientRect();
        return box.width && box.height ? [box] : [];
      };
      view.window.acceptOrder8291 = () => {
        received.push(name);
        doc.querySelector<HTMLElement>('#manage')?.click();
      };
      if (action === 'click') doc.querySelector('#manage')?.addEventListener('click', () => received.push(name));
      if (action === 'select' && view.frameId === 'B') {
        doc.body.insertAdjacentHTML('beforeend', '<select id="statusChoice" style="position:fixed;left:10px;top:110px;width:140px;height:32px">' +
          '<option value="pending">Pending</option><option value="ship-8291">Ship</option></select>');
        const field = doc.querySelector('select')!;
        choices.push(field);
        for (const event of ['input', 'change']) field.addEventListener(event, () => received.push(name + ':' + event + ':' + field.value));
      }
    }
    server.on('connection', peer => peer.on('error', error => errors.push(error.message)).on('message', async data => {
      const { id, method, params } = JSON.parse(data.toString());
      let response: unknown = {};
      const announce = ({ id, frameId, uniqueId }: typeof original) => peer.send(JSON.stringify({
        method: 'Runtime.executionContextCreated', params: { context: {
          id, uniqueId, origin: 'https://b.fixture.invalid', auxData: { isDefault: true, type: 'default', frameId },
        } },
      }));
      if (method === 'Runtime.enable') {
        for (const view of views) announce(view);
      } else if (method === 'Runtime.evaluate') {
        const view = views.find(item => item.id === params.contextId || item.uniqueId === params.uniqueContextId);
        if (!view && switched && params.uniqueContextId === original.uniqueId) {
          return peer.send(JSON.stringify({ id, error: { code: -32000, message: 'Execution context was destroyed' } }));
        }
        if (!view) { errors.push('Missing execution context'); return peer.terminate(); }
        if (/acceptOrder8291|ship-8291/.test(params.expression)) sent.push(view === updated ? 'replacement' : view.frameId);
        try {
          const before = inspected.length;
          const value = await view.window.eval(params.expression);
          if (params.returnByValue === false && value !== null && ['function', 'object'].includes(typeof value)) {
            const objectId = String(++nextHandle);
            handles.set(objectId, { view, value, group: params.objectGroup });
            response = { result: { type: typeof value, objectId } };
          } else response = { result: { type: typeof value, value } };
          if (fault === 'disconnect' && !dropped && !sent.length && !received.length && inspected.slice(before).includes('B:BUTTON')) {
            dropped = true;
            return peer.terminate();
          }
        } catch (error) { errors.push(String(error)); return peer.terminate(); }
      } else if (method === 'Runtime.callFunctionOn') {
        const handle = handles.get(params.objectId);
        if (!handle || !views.includes(handle.view)) {
          return peer.send(JSON.stringify({ id, error: { code: -32000, message: 'Object was destroyed' } }));
        }
        try {
          const fn = handle.view.window.eval('(' + params.functionDeclaration + ')');
          const value = await fn.call(handle.value);
          response = { result: { type: typeof value, value } };
        } catch (error) { errors.push(String(error)); return peer.terminate(); }
      } else if (method === 'Input.dispatchMouseEvent') {
        const view = switched ? updated! : original;
        const target = view.window.document.elementFromPoint(params.x, params.y);
        const event = ({ mouseMoved: 'mousemove', mousePressed: 'mousedown', mouseReleased: 'mouseup' } as Record<string, string>)[params.type];
        mouse.push(params.type);
        target?.dispatchEvent(new view.window.MouseEvent(event, { bubbles: true, clientX: params.x, clientY: params.y }));
        if (event === 'mousedown') {
          sent.push(view === updated ? 'replacement' : view.frameId);
          pressed = target;
        }
        if (event === 'mouseup' && target === pressed) target?.click();
      } else if (method === 'Runtime.releaseObjectGroup') {
        for (const [key, handle] of handles) if (handle.group === params.objectGroup) handles.delete(key);
        // The read has finished. Reuse both the frame and numeric ID before
        // acknowledging cleanup, with a new document at the same URL.
        if (updated && !switched && !sent.length && inspected.includes('B:BUTTON')) {
          switched = true;
          views[views.indexOf(original)] = updated;
          peer.send(JSON.stringify({ method: 'Runtime.executionContextDestroyed',
            params: { executionContextId: original.id, executionContextUniqueId: original.uniqueId } }));
          announce(updated);
        }
      } else if (method !== 'Runtime.runIfWaitingForDebugger') {
        errors.push('Unexpected request ' + method);
        return peer.terminate();
      }
      if (peer.readyState === peer.OPEN) peer.send(JSON.stringify({ id, result: response }));
    }));
    const targets = await (await fetch('http://127.0.0.1:39441/json')).json() as { id: string }[];
    const url = 'ws://127.0.0.1:' + (server.address() as AddressInfo).port + '/B';
    vi.stubGlobal('fetch', async () => Response.json(targets.map(target =>
      target.id === 'B' ? { ...target, webSocketDebuggerUrl: url } : target)));
    await fixture.adapter.refreshTargets();
    const failure = await runScript(fixture.adapter, script, (id, status) => { progress.push(id + ':' + status); })
      .then(() => null, (error: unknown) => error);
    expect(errors).toEqual([]);
    expect(inspected).toContain('B:BUTTON');
    expect(dropped, String(failure)).toBe(fault === 'disconnect');
    expect(switched).toBe(fault === 'reuse');
    expect.soft(sent, String(failure)).toEqual(fault === 'none' ? ['B'] : []);
    const expected = action === 'select' ? ['B:input:ship-8291', 'B:change:ship-8291'] : ['B'];
    expect.soft(received).toEqual(fault === 'none' ? expected : []);
    if (action === 'select') expect.soft(choices.map(field => field.value)).toEqual(fault === 'none' ? ['ship-8291'] : ['pending', 'pending']);
    if (action === 'click') expect.soft(mouse).toEqual(fault === 'none' ? ['mouseMoved', 'mousePressed', 'mouseReleased'] : []);
    expect.soft(fixture.counts()).toEqual(fault === 'none' ? { A: 1, B: action === 'select' ? 0 : 1 } : { A: 0, B: 0 });
    if (replacement) expect.soft(replacement.counts()).toEqual({ A: 0, B: 0 });
    if (fault !== 'none') {
      expect(progress).toEqual(['accept:running', 'accept:fail']);
      expect(failure).toMatchObject({ stepId: 'accept' });
      if (fault === 'disconnect') {
        expect.soft(String(failure)).toMatch(/断开|关闭|连接中断|disconnect|closed/i);
        expect.soft(String(failure)).toMatch(/(?:读取|定位|查询|检查).{0,16}(?:失败|中断|断开)|(?:无法|未能)(?:读取|定位|查询)|read failed/i);
      } else {
        expect(String(failure)).toMatch(/失效|变化|已变|切换|重建|替换|重新观察|changed|destroyed|stale/i);
        expect(String(failure)).not.toMatch(/断开|超时|disconnect|timed out/i);
      }
      expect.soft(String(failure)).not.toMatch(/结果未确认|结果不确定|已派发|已写入|已执行|outcome unknown|result unknown/i);
    } else {
      expect(failure).toBeNull();
      expect(progress).toEqual(['accept:running', 'accept:pass', 'next:running', 'next:pass']);
    }
  } finally {
    for (const peer of server.clients) peer.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    try { await replacement?.stop(); await fixture.stop(); }
    finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
  }
});
