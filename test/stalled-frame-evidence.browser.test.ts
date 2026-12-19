import { setTimeout as delay } from 'node:timers/promises';
import { PNG } from 'pngjs';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import type { SessionSnapshot } from '../src/session/shared-state';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { SCRIPT_SCHEMA, type Script } from '../src/types/step';
import { locator, orderStyle, outlinedOrders, useOrderSession } from './helpers/independent-order-session';

// Virtual time freezes timers and intersection delivery. On some Chromium builds
// compositor frames can still arrive. Hold those callbacks on our own pages too.
const probe = `
  const events = []
  for (const type of ['input', 'pointerdown', 'click', 'submit'])
    document.addEventListener(type, () => events.push(type), true)
  const active = new Set()
  let frameChecks = 0, callbacks = 0, mutations = 0
  const NativeObserver = IntersectionObserver
  window.IntersectionObserver = class extends NativeObserver {
    nodes = new Set()
    constructor(fn, opts) { super((...args) => { callbacks++; fn(...args) }, opts) }
    observe(node) {
      super.observe(node)
      if (node.matches('iframe[name="order"]')) frameChecks++
      this.nodes.add(node)
      active.add(this)
    }
    unobserve(node) { super.unobserve(node); this.nodes.delete(node); if (!this.nodes.size) active.delete(this) }
    disconnect() { super.disconnect(); this.nodes.clear(); active.delete(this) }
  }
  const clock = { timer: false, frame: false, intersection: false }
  const raf = requestAnimationFrame, cancel = cancelAnimationFrame, queue = new Map()
  let serial = 0
  function freeze() {
    new MutationObserver(records => mutations += records.length)
      .observe(document.documentElement, { subtree: true, childList: true, attributes: true })
    window.requestAnimationFrame = fn => { queue.set(--serial, fn); return serial }
    window.cancelAnimationFrame = id => { if (!queue.delete(id)) cancel(id) }
    requestAnimationFrame(() => clock.frame = true)
    setTimeout(() => clock.timer = true, 0)
    new NativeObserver((entries, observer) => {
      clock.intersection = true
      observer.disconnect()
    }).observe(document.querySelector('button'))
  }
  function resume() {
    window.requestAnimationFrame = raf
    window.cancelAnimationFrame = cancel
    for (const fn of queue.values()) requestAnimationFrame(fn)
    queue.clear()
  }
  function report() {
    return { active: active.size, frameChecks, callbacks, mutations, events, html: document.documentElement.outerHTML }
  }
  document.currentScript.remove()
`;

// Advancing virtual time can accelerate timers even after detaching CDP.
// Every case uses a fresh browser for its normal-speed control replay.
describe.runIf(process.env.STALLED_FRAME_EVIDENCE_LIVE === '1').each([true, false])('同源订单停绘时，文字匹配为 %s', pass => {
  const session = useOrderSession();
  const { call } = session;

  async function mount() {
    await session.page.route('http://orders.test/**', route => {
      const child = route.request().url().endsWith('/detail');
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <title>${child ? '内嵌订单' : '订单主页面'}</title>${orderStyle}
        <div style="position:absolute;left:0;top:0;width:16px;height:16px;background:${child ? 'lime' : 'red'}"></div>
        <button id="live" aria-label="确认订单">${child ? '已完成' : '待支付'}</button>
        ${child ? '' : '<iframe name="order" src="/detail" style="position:absolute;left:24px;top:125px;width:480px;height:180px;border:0"></iframe>'}
        <script>${probe}</script>` });
    });
    await session.page.goto('http://orders.test/host');
  }

  async function state() {
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    try { return await rpc.call<SessionSnapshot>('session.state'); }
    finally { rpc.close(); }
  }

  function checkImage(base64: string, warm: boolean, snapshot: SessionSnapshot) {
    const png = PNG.sync.read(Buffer.from(base64, 'base64'));
    expect([png.width, png.height]).toEqual([480, 180]);
    const offset = (png.width * 8 + 8) * 4;
    expect([...png.data.subarray(offset, offset + 4)]).toEqual(warm ? [0, 255, 0, 255] : [0, 0, 255, 255]);
    if (warm !== pass) expect(outlinedOrders(base64)).toEqual(['live']);
    else expect(snapshot.run?.failure?.rect).toMatchObject({ x: warm ? 300 : 40, y: 60, width: 120, height: 40 });
  }

  it('同一断言按本次子页文字返回，配图不阻塞回放，解冻后无迟到操作', async () => {
    const { page } = session;
    await mount();
    const frame = page.frame({ name: 'order' })!;
    const targets = await call<{ id: string; type: string; title: string }[]>('app.list_targets');
    const target = targets.find(t => t.type === 'webview' && t.title === '内嵌订单')!.id;
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '订单' }, steps: [
      { id: 'check', type: 'assert', target, source: 'agent', expect: {
        kind: 'textContains', locator, value: pass ? '待支付' : '已完成',
      } },
    ] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const both = <T>(expression: string) => Promise.all([page.mainFrame(), frame].map(f => f.evaluate<T>(expression)));
    const report = () => both<{ html: string; active: number; frameChecks: number; callbacks: number; events: string[] }>('report()');
    const execute = () => call<{ runId: string; error?: string }>('actions.execute_steps', { script, includeProgress: true });
    const success = { ok: true, progress: { check: 'pass' } };
    const failure = {
      ok: false, failedStepId: 'check', progress: { check: 'fail' },
      error: expect.stringMatching(/(?:断言失败|断言未通过|assertion failed).{0,60}textContains|(?:文案|文本).{0,24}(?:不匹配|未包含|不包含)/i),
    };
    const previous = await execute();
    expect(previous).toMatchObject(pass ? failure : success);
    const warm = await state();
    const image = pass ? warm.run?.failure?.pngBase64 : warm.script?.shots?.check?.split(',')[1];
    expect(image, warm.run?.failure?.error ?? warm.run?.error).toBeTruthy();
    checkImage(image!, true, warm);
    await both(`document.querySelector('button').textContent = top === window ? '已完成' : '待支付'`);
    // The failure outline must follow this run's actual object, even if the
    // correct screenshot is paired with a stale rectangle from the prior run.
    await frame.evaluate(move => {
      document.querySelector('div')!.style.background = 'blue';
      if (move) document.querySelector('button')!.style.left = '40px';
    }, !pass);
    await frame.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await both("document.querySelector('button').textContent")).toEqual(['已完成', '待支付']);
    const expected = pass ? success : failure;
    const cdp = await page.context().newCDPSession(page);
    let pending: ReturnType<typeof execute> | undefined;
    let frozen: Awaited<ReturnType<typeof report>>;
    const deadline = new AbortController();
    try {
      await cdp.send('Emulation.setVirtualTimePolicy', { policy: 'pause' });
      await both('freeze()');
      const before = await report();
      pending = execute();
      // Driver wall clock allows the automatic capture budget plus MCP transport.
      const result = await Promise.race([pending, delay(7_000, null, { signal: deadline.signal })]);
      frozen = await report();
      expect(await both('clock')).toEqual(Array(2).fill({ timer: false, frame: false, intersection: false }));
      frozen.forEach((r, i) => {
        expect.soft(r.active).toBe(0);
        expect.soft(r.events).toEqual([]);
        expect.soft(r.html).toBe(before[i].html);
      });
      expect.soft(result).toMatchObject(expected);
      if (result) {
        const current = await state();
        const { script: saved, run } = current;
        expect(run).toMatchObject({ id: result.runId, steps: expected.progress });
        expect(result.runId).not.toBe(previous.runId);
        if (!pass) {
          expect(result.error).not.toMatch(/(?:无法|未能|不能)(?:读取|定位)|(?:读取|定位|查询).{0,12}(?:异常|超时|失败)|failed to read|read error/i);
          expect(run).toMatchObject({ error: expect.stringContaining(result.error!), failure: { stepId: 'check', target } });
        } else expect(run?.failure).toBeUndefined();
        const shot = pass ? saved?.shots?.check?.split(',')[1] : run?.failure?.pngBase64;
        if (shot) checkImage(shot, false, current);
        else {
          // A missing image alone could mean the capture was skipped. The probe
          // uses a native observer on a button, outside this iframe-only count.
          expect(frozen[0].frameChecks).toBeGreaterThan(before[0].frameChecks);
          expect(frozen[0].callbacks).toBe(before[0].callbacks);
          if (!pass) expect(run?.failure?.error).toMatch(/\S/);
        }
      }
    } finally {
      deadline.abort();
      try {
        await cdp.send('Emulation.setVirtualTimePolicy', { policy: 'advance' });
        await both('resume()');
      } finally { await cdp.detach(); }
      if (pending) expect(await pending).toMatchObject(expected);
    }
    await vi.waitFor(async () => {
      expect(await both('clock')).toEqual(Array(2).fill({ timer: true, frame: true, intersection: true }));
    }, { timeout: 3_000 });
    await delay(300);
    expect(await report()).toEqual(frozen);
  }, 30_000);
});
