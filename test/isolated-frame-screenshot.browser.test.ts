import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import type { CDPSession, Page } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { KernelSession } from '../src/session/kernel-session';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { useOrderSession } from './helpers/independent-order-session';
import { replyText } from './helpers/read-text-failure';
import { withScreenshotTransport } from './helpers/screenshot-transport';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const hostUrl = 'http://127.0.0.1/dispatch';
const localUrl = 'http://127.0.0.1/receipt';
const childUrl = 'http://127.0.0.2/receipt';
const clip = { x: 208, y: 82, width: 296, height: 184 };
const button = { x: 108, y: 68, width: 94, height: 46 };
const confirm = { role: 'button', name: 'Confirm', textExact: true };
const green = [23, 185, 74, 255];
const red = [202, 55, 65, 255];
const swappedTeal = [23, 185, 212, 255];
const swappedOrange = [207, 192, 50, 255];
const obscured = /遮挡|隐藏|覆盖|不可见|无法确认|命中|blocked|covered|occluded|hidden/i;
const replaced = /失效|移除|变化|变更|切换|替换|脱离|销毁|已关闭|不一致|无法确认|重新观察|changed|replaced|detached|destroyed|closed|stale/i;
type Target = { type: string; title: string; id: string; url?: string };
const host = `<!doctype html><title>Dispatch desk</title>
  <style>
    body { margin:0; background:#82342c }
    iframe { position:absolute; left:200px; top:74px; border:8px solid black; width:296px; height:184px }
  </style>
  <output>Host only</output>
  <iframe name="delivery" src="${childUrl}"></iframe>`;
const receipt = `<!doctype html><title>Delivery receipt</title>
  <style>
    body { margin:0; background:#ebfa72 }
    button { position:absolute; left:108px; top:68px; width:94px; height:46px; border:0; background:#17b94a }
    footer { position:fixed; bottom:0; right:0; width:12px; height:6px; background:#352170 }
  </style>
  <output>Parcel 592 ready</output><button>Confirm</button><footer></footer>`;
const reissued = receipt.replace('592', '777').replace('#17b94a', '#ca3741');

// The static fixture only adds nodes as it parses. A temporary overlay must
// be removed to restore the markup, and a style change leaves attribute records.
function watchMarkerChanges(url: string) {
  if (location.href !== url) return;
  const changes: string[] = [];
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') changes.push(record.target.nodeName + '.' + record.attributeName);
      for (const node of record.removedNodes) changes.push('removed ' + node.nodeName);
    }
  });
  observer.observe(document, { attributes: true, childList: true, subtree: true });
  Reflect.set(window, 'finishMarkerWatch', () => {
    observer.disconnect();
    return changes;
  });
}

function pixel(image: PNG, x: number, y: number) {
  const start = 4 * (image.width * y + x);
  return [...image.data.subarray(start, start + 4)];
}

function crop(image: PNG, rect: typeof clip) {
  const result = new PNG({ width: rect.width, height: rect.height });
  PNG.bitblt(image, result, rect.x, rect.y, rect.width, rect.height, 0, 0);
  return result;
}

function samePixels(actual: PNG, expected: PNG) {
  expect([actual.width, actual.height]).toEqual([expected.width, expected.height]);
  expect(actual.data.equals(expected.data), 'must return exactly the selected pixels').toBe(true);
}

describe.runIf(!!executablePath)('an independently rendered cross-site receipt frame', () => {
  const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call, client } = session;
  let targetId: string;

  let serving: Promise<void> | undefined;
  async function serveOffline() {
    const context = session.page.context();
    await context.setOffline(true);
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url === childUrl + '?reissued') return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: reissued,
      });
      if (url !== hostUrl && url !== childUrl && url !== localUrl) return route.abort();
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: url === hostUrl ? host : receipt });
    });
  }

  beforeEach(async () => {
    const { page } = session;
    const context = page.context();
    await (serving ??= serveOffline());
    await page.goto(hostUrl);
    const frames = page.frames();
    expect(frames.map(frame => frame.url())).toEqual([hostUrl, childUrl]);
    expect(frames[1].parentFrame()).toBe(page.mainFrame());
    expect(await page.locator('iframe').evaluate(el => (el as HTMLIFrameElement).contentDocument === null)).toBe(true);
    expect(await frames[1].locator('output').innerText()).toBe('Parcel 592 ready');
    // A foreign URL on its own does not establish a separate renderer.
    const cdp = await context.newCDPSession(page);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      const native = targetInfos.filter(t => t.url === hostUrl || t.url === childUrl);
      const targets = await call<Target[]>('app.list_targets');
      const evidence = JSON.stringify({ native: native.map(({ type, url }) => ({ type, url })), targets });
      expect(native.filter(t => t.type === 'iframe' && t.url === childUrl), evidence).toHaveLength(1);
      const children = targets.filter(t => t.type === 'webview');
      expect(children, evidence).toHaveLength(1);
      targetId = children[0].id;
      expect(targetId).toMatch(/\S/);
      expect(targets.filter(t => t.type === 'page' && t.id !== targetId)).toHaveLength(1);
    } finally { await cdp.detach(); }
  }, 30_000);

  async function observe(status: string, id = targetId) {
    const nodes = await call<{ name: string; visible: boolean; role: string }[]>('page.snapshot', { targetId: id });
    expect(nodes.filter(n => n.visible && n.role === 'button').map(n => n.name)).toEqual(['Confirm']);
    expect(await call('page.read_text', { targetId: id, locator: { css: 'output' } }))
      .toEqual({ text: status, truncated: false });
  }

  async function reference(color: number[], rect = clip, control = button) {
    const native = await vi.waitFor(async () => {
      const image = PNG.sync.read(await session.page.screenshot());
      expect(pixel(image, rect.x - 2, rect.y - 2)).toEqual([0, 0, 0, 255]);
      expect(pixel(image, rect.x + 1, rect.y + 1)).toEqual([235, 250, 114, 255]);
      expect(pixel(image, rect.x + control.x + 4, rect.y + control.y + 4)).toEqual(color);
      expect(pixel(image, rect.x + rect.width - 1, rect.y + rect.height - 1)).toEqual([53, 33, 112, 255]);
      return image;
    }, { timeout: 3_000 });
    return crop(native, rect);
  }

  async function viewport(id = targetId, marked = false) {
    const shot = await call<{ pngBase64: string; byteLength: number }>('page.screenshot',
      { targetId: id, ...(marked && { highlight: confirm }) });
    const bytes = Buffer.from(shot.pngBase64, 'base64');
    expect(bytes.length).toBe(shot.byteLength);
    return PNG.sync.read(bytes);
  }

  async function element(id = targetId) {
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    try {
      const result = await rpc.call<{ __base64: string }>('screenshot', [{ target: id, element: confirm }]);
      return PNG.sync.read(Buffer.from(result.__base64, 'base64'));
    } finally { rpc.close(); }
  }

  async function rejectShot(reason: RegExp, options: Record<string, unknown> = {}) {
    const reply = await client.callTool({ name: 'page.screenshot', arguments: { targetId, ...options } });
    expect(reply.isError, 'an unverifiable frame must not provide evidence').toBe(true);
    expect(replyText(reply)).toMatch(reason);
    expect(JSON.stringify(reply)).not.toMatch(/pngBase64|iVBORw0KGgo|image\/png/);
  }

  it('discovers the selected receipt and captures the inner viewport without the host or border', async () => {
    await observe('Parcel 592 ready');
    const image = await reference(green);
    samePixels(await viewport(), image);
  }, 30_000);

  it('crops the requested button using the workbench element contract', async () => {
    const image = await reference(green);
    samePixels(await element(), crop(image, button));
  }, 30_000);

  async function addPeer(position: 'before' | 'after' = 'after') {
    const { page } = session;
    await page.evaluate(async position => {
      const original = document.querySelector('iframe')!;
      original.style.left = '4px';
      const copy = original.cloneNode() as HTMLIFrameElement;
      copy.name = 'copy';
      copy.style.left = '324px';
      await new Promise<void>(resolve => {
        copy.onload = () => resolve();
        original[position](copy);
      });
    }, position);
    const frames = page.frames().filter(frame => frame.url() === childUrl);
    expect(frames).toHaveLength(2);
    const peer = page.frame({ name: 'copy' })!;
    await peer.evaluate(() => { document.querySelector('button')!.style.background = '#ca3741'; });
    const cdp = await page.context().newCDPSession(page);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      expect(targetInfos.filter(t => t.type === 'iframe' && t.url === childUrl)).toHaveLength(2);
    } finally { await cdp.detach(); }
    const entries = (await call<Target[]>('app.list_targets')).filter(t => t.type === 'webview');
    expect(entries).toHaveLength(2);
    expect(entries.map(t => t.id)).toContain(targetId);
    const other = entries.filter(t => t.id !== targetId);
    expect(other).toHaveLength(1);
    const peerId = other[0].id;
    for (const frame of frames) expect(await frame.title()).toBe('Delivery receipt');
    return { peer, peerId };
  }

  async function addDistinctPeer(position: 'before' | 'after' = 'after') {
    const { peer, peerId } = await addPeer(position);
    const otherButton = { ...button, x: 24, y: 123 };
    await peer.evaluate(({ x, y }) => {
      document.querySelector('output')!.textContent = 'Parcel 715 ready';
      const style = document.querySelector('button')!.style;
      style.left = x + 'px';
      style.top = y + 'px';
    }, otherButton);
    await observe('Parcel 592 ready');
    await observe('Parcel 715 ready', peerId);
    return { peer, otherButton };
  }

  async function swapReceipts() {
    await session.page.evaluate(() => {
      document.querySelector<HTMLIFrameElement>('[name=delivery]')!.style.left = '324px';
      document.querySelector<HTMLIFrameElement>('[name=copy]')!.style.left = '4px';
    });
  }

  async function swapAndRecolorReceipts() {
    await swapReceipts();
    // A cached image keyed by target ID must fail even when each receipt
    // retains its own button position relative to the inner viewport.
    await session.page.frame({ name: 'delivery' })!.evaluate(() => {
      document.querySelector('button')!.style.background = '#17b9d4';
    });
    await session.page.frame({ name: 'copy' })!.evaluate(() => {
      document.querySelector('button')!.style.background = '#cfc032';
    });
  }

  it('keeps same-URL, same-title receipts distinct even after swapping their screen positions', async () => {
    const { peerId } = await addPeer();
    for (const id of [targetId, peerId]) await observe('Parcel 592 ready', id);
    for (const swap of [false, true]) {
      if (swap) await swapAndRecolorReceipts();
      const sources: [string, number[], number][] = [
        [targetId, swap ? swappedTeal : green, swap ? 332 : 12],
        [peerId, swap ? swappedOrange : red, swap ? 12 : 332],
      ];
      for (const [id, color, x] of sources) {
        const expected = await reference(color, { ...clip, x });
        samePixels(await viewport(id), expected);
        samePixels(await element(id), crop(expected, button));
      }
    }
  }, 30_000);

  async function checkHighlight(actual: PNG, expected: PNG, rect = clip, control = button) {
    expect([actual.width, actual.height]).toEqual([clip.width, clip.height]);
    const { x, y, width, height } = control;
    const blue = (i: number, j: number) => {
      const [r, g, b, a] = pixel(actual, i, j);
      return a === 255 && b > r + 50 && b > g + 40;
    };
    const delta = [-2, -1, 0, 1, 2];
    // Allow rounded corners and a small inset or outset. Each side must
    // contain a continuous opaque line.
    const span = (length: number) => Array.from({ length: length - 12 }, (_, i) => i + 6);
    const rows = span(height), columns = span(width);
    for (const edge of [x, x + width - 1]) {
      expect(delta.some(dx => rows.every(dy => blue(edge + dx, y + dy))), 'vertical edge at ' + edge).toBe(true);
    }
    for (const edge of [y, y + height - 1]) {
      expect(delta.some(dy => columns.every(dx => blue(x + dx, edge + dy))), 'horizontal edge at ' + edge).toBe(true);
    }
    let mismatches = 0;
    for (let j = 0; j < clip.height; j++) for (let i = 0; i < clip.width; i++) {
      const inside = i >= x + 6 && i < x + width - 6 && j >= y + 6 && j < y + height - 6;
      const outside = i < x - 4 || i >= x + width + 4 || j < y - 4 || j >= y + height + 4;
      const source = pixel(expected, i, j), marked = pixel(actual, i, j);
      if (marked[3] !== 255 || ((inside || outside) &&
          source.some((c, k) => Math.abs(c - marked[k]) > (inside ? 64 : 0)))) mismatches++;
    }
    expect(mismatches, 'must preserve the label, background and surrounding document').toBe(0);
    await vi.waitFor(async () => samePixels(crop(PNG.sync.read(await session.page.screenshot()), rect), expected));
  }

  it('highlights the actual button and restores the original pixels', async () => {
    const expected = await reference(green);
    await checkHighlight(await viewport(targetId, true), expected);
  }, 30_000);

  // Only the new connection loses the frame list. The fixture's original
  // connection still sees the complete scene and provides independent pixels.
  async function withMissingFrames(
    run: Parameters<typeof withScreenshotTransport>[2],
    beforeReply: Parameters<typeof withScreenshotTransport>[1] = async () => {},
  ) {
    const { page } = session;
    const observer = await page.context().newCDPSession(page);
    try {
      const { targetInfos } = await observer.send('Target.getTargets');
      const children = targetInfos.filter(t => t.type === 'iframe' && t.url === childUrl);
      expect(children).toHaveLength(page.frames().length - 1);
      const owners = new Set<number>();
      for (const { targetId: frameId } of children) {
        const { backendNodeId } = await observer.send('DOM.getFrameOwner', { frameId });
        const { node } = await observer.send('DOM.describeNode', { backendNodeId });
        expect(node).toMatchObject({ nodeName: 'IFRAME', frameId, backendNodeId });
        owners.add(backendNodeId);
      }
      expect(owners.size).toBe(children.length);
    } finally { await observer.detach(); }
    const prototype = Object.getPrototypeOf(page) as Page;
    const frames = prototype.frames;
    let omitted = false;
    const spy = vi.spyOn(prototype, 'frames').mockImplementation(function (this: Page) {
      if (this === page || this.url() !== hostUrl) return frames.call(this);
      omitted = true;
      return [this.mainFrame()];
    });
    try {
      await withScreenshotTransport(session.workbenchUrl, beforeReply, run);
    } finally {
      spy.mockRestore();
      expect.soft(omitted, 'the reconnected host only enumerated the main frame').toBe(true);
    }
  }

  it('captures an existing receipt omitted from the reconnected frame list', async () => {
    await observe('Parcel 592 ready');
    const expected = await reference(green);
    await withMissingFrames(async adapter => {
      const children = adapter.listTargets().filter(t => t.type === 'webview');
      expect(children).toHaveLength(1);
      const target = children[0].id;
      expect(await adapter.readText({ targetId: target, locator: { css: 'output' } }))
        .toMatchObject({ text: 'Parcel 592 ready' });
      samePixels(PNG.sync.read(await adapter.screenshot({ target })), expected);
      samePixels(PNG.sync.read(await adapter.screenshot({ target, element: confirm })), crop(expected, button));
      const marked = PNG.sync.read(await adapter.screenshot({ target, highlight: confirm }));
      await checkHighlight(marked, expected);
    });
  }, 30_000);

  it('keeps same-title receipts omitted from the reconnected frame list distinct after a swap', async () => {
    const { page } = session;
    const original = page.frame({ name: 'delivery' })!;
    // Creation order and DOM order disagree before the new connection, even
    // on runtimes without state-preserving moveBefore.
    const { peer, otherButton } = await addDistinctPeer('before');
    expect(await page.evaluate(() => [...document.querySelectorAll('iframe')].map(frame => frame.name)))
      .toEqual(['copy', 'delivery']);
    await withMissingFrames(async adapter => {
      const ids = new Map<string, string>();
      const children = adapter.listTargets().filter(t => t.type === 'webview');
      expect(children).toHaveLength(2);
      for (const { id } of children) {
        const { text } = await adapter.readText({ targetId: id, locator: { css: 'output' } });
        ids.set(text, id);
      }
      expect([...ids.keys()].sort()).toEqual(['Parcel 592 ready', 'Parcel 715 ready']);
      // The independent reader identified the two IDs. Leave no text-based
      // difference for a screenshot implementation to use as a shortcut.
      await peer.evaluate(() => { document.querySelector('output')!.textContent = 'Parcel 592 ready'; });
      for (const swap of [false, true]) {
        if (swap) {
          await swapAndRecolorReceipts();
          // Reordering with insertBefore would reload the content. Preserve
          // both live documents while invalidating position and DOM order.
          const order = await page.evaluate(() => {
            const body = document.body as HTMLElement & { moveBefore?(node: Node, child: Node): void };
            const [first, second] = document.querySelectorAll('iframe');
            const supported = typeof body.moveBefore === 'function';
            if (supported) body.moveBefore!(second, first);
            return { supported, names: [...document.querySelectorAll('iframe')].map(frame => frame.name) };
          });
          expect(order.names).toEqual(order.supported ? ['delivery', 'copy'] : ['copy', 'delivery']);
          expect(page.frame({ name: 'delivery' })).toBe(original);
          expect(page.frame({ name: 'copy' })).toBe(peer);
        }
        for (const [status, color, x, control] of [
          ['Parcel 592 ready', swap ? swappedTeal : green, swap ? 332 : 12, button],
          ['Parcel 715 ready', swap ? swappedOrange : red, swap ? 12 : 332, otherButton],
        ] as const) {
          const target = ids.get(status)!;
          const rect = { ...clip, x };
          const expected = await reference(color, rect, control);
          samePixels(PNG.sync.read(await adapter.screenshot({ target })), expected);
          const marked = PNG.sync.read(await adapter.screenshot({ target, highlight: confirm }));
          await checkHighlight(marked, expected, rect, control);
        }
      }
      // The captures above use the original IDs without a rediscovery first.
      const refreshed = await adapter.refreshTargets();
      expect(refreshed.filter(t => t.type === 'webview').map(t => t.id).sort()).toEqual([...ids.values()].sort());
    });
  }, 30_000);

  it('discards a pending image when an omitted receipt is replaced at the same address and size', async () => {
    const { page } = session;
    const previous = page.frame({ url: childUrl })!;
    await observe('Parcel 592 ready');
    const original = await reference(green);
    let pending = false, changed = false;
    await withMissingFrames(async adapter => {
      const child = () => {
        const children = adapter.listTargets().filter(t => t.type === 'webview');
        expect(children).toHaveLength(1);
        return children[0].id;
      };
      const target = child();
      samePixels(PNG.sync.read(await adapter.screenshot({ target })), original);
      pending = true;
      await expect(adapter.screenshot({ target }).then(bytes => bytes.length)).rejects.toThrow(replaced);
      expect(changed, 'the owner changed before delivery of the capture').toBe(true);
      await adapter.refreshTargets();
      const next = child();
      expect(next).not.toBe(target);
      const expected = await reference(red);
      samePixels(PNG.sync.read(await adapter.screenshot({ target: next })), expected);
    }, async ({ method }) => {
      if (method !== 'Page.captureScreenshot' || !pending) return;
      pending = false;
      await page.evaluate(() => new Promise<void>(resolve => {
        const prior = document.querySelector('iframe')!;
        const replacement = prior.cloneNode() as HTMLIFrameElement;
        replacement.onload = () => resolve();
        prior.replaceWith(replacement);
      }));
      expect(previous.isDetached()).toBe(true);
      const replacement = page.frame({ url: childUrl })!;
      expect(await replacement.title()).toBe('Delivery receipt');
      await replacement.evaluate(() => {
        document.querySelector('button')!.style.background = '#ca3741';
        document.querySelector('output')!.textContent = 'Parcel 777 ready';
      });
      changed = true;
    });
  }, 30_000);

  it('refuses a click-through cover on a receipt omitted from the frame list and recovers', async () => {
    const { page } = session;
    await observe('Parcel 592 ready');
    await withMissingFrames(async adapter => {
      const children = adapter.listTargets().filter(t => t.type === 'webview');
      expect(children).toHaveLength(1);
      const target = children[0].id;
      const point = { x: clip.x + button.x + 4, y: clip.y + button.y + 4 };
      await page.evaluate(() => {
        const cover = document.createElement('div');
        cover.id = 'veil';
        cover.style.cssText = 'position:fixed;inset:0;pointer-events:none;background:#ab1623;z-index:4';
        document.body.append(cover);
      });
      try {
        expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y) === document.querySelector('iframe'),
          point)).toBe(true);
        await vi.waitFor(async () => {
          expect(pixel(PNG.sync.read(await page.screenshot()), point.x, point.y)).toEqual([171, 22, 35, 255]);
        });
        for (const options of [{}, { element: confirm }, { highlight: confirm }]) {
          await expect(adapter.screenshot({ target, ...options }).then(bytes => bytes.length))
            .rejects.toThrow(/遮挡|覆盖|不可见|可见性|(?:无法|不能|未能).{0,16}可见|可见.{0,12}(?:无法|不能|未能|不确定)|blocked|covered|occluded|visibility|not visible/i);
        }
      } finally { await page.locator('#veil').evaluate(el => el.remove()); }
      await page.frame({ url: childUrl })!.evaluate(() => {
        document.querySelector('button')!.style.background = '#ca3741';
      });
      const expected = await reference(red);
      samePixels(PNG.sync.read(await adapter.screenshot({ target })), expected);
    });
  }, 30_000);

  it.each(['detach', 'page clock'])('bounds automatic evidence for an omitted receipt with stalled %s', async stall => {
    const { page } = session;
    const original = await reference(green);
    let armed = false, ownerSeen = false, captures = 0;
    await withMissingFrames(async adapter => {
      const children = adapter.listTargets().filter(t => t.type === 'webview');
      expect(children).toHaveLength(1);
      const target = children[0].id;
      const kernel = new KernelSession(adapter, () => undefined);
      const run = () => kernel.playback({ schema: 'electron-auto-test/step/v2', app: { name: 'Dispatch' }, steps: [
        { id: 'receipt', type: 'assert', target, source: 'agent',
          expect: { kind: 'textContains', locator: confirm, value: 'Confirm' } },
      ] });
      const shot = () => kernel.state.script?.shots?.receipt;
      const checkShot = async (expected: PNG) => {
        const data = shot();
        expect(data).toMatch(/^data:image\/png;base64,/);
        await checkHighlight(PNG.sync.read(Buffer.from(data!.split(',')[1], 'base64')), expected);
      };
      let current = original;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const deadline = new AbortController();
      let restore = async () => {};
      let pending: ReturnType<typeof run> | undefined;
      let detachHeld = false;
      try {
        expect(await run()).toMatchObject({ ok: true });
        await checkShot(original);
        if (stall === 'detach') {
          await page.frame({ url: childUrl })!.evaluate(() => {
            document.querySelector('button')!.style.background = '#ca3741';
          });
          current = await reference(red);
          const observer = await page.context().newCDPSession(page);
          const prototype = Object.getPrototypeOf(observer) as CDPSession;
          await observer.detach();
          const detach = prototype.detach;
          const spy = vi.spyOn(prototype, 'detach').mockImplementation(async function (this: CDPSession) {
            const hold = armed && ownerSeen;
            // Release the native session immediately. Only the acknowledgement
            // is held, and the test always releases that in its own finally.
            await detach.call(this);
            if (hold) { detachHeld = true; await gate; }
          });
          restore = async () => { spy.mockRestore(); };
        } else {
          await page.evaluate(() => {
            const Native = IntersectionObserver, timer = window.setTimeout;
            const active = new Set<IntersectionObserver>();
            let checks = 0, ticked = false;
            window.IntersectionObserver = class extends Native {
              constructor(_callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
                super(() => {}, options);
              }
              observe(node: Element) {
                super.observe(node);
                if (node.matches('iframe')) { checks++; active.add(this); }
              }
              unobserve(node: Element) { super.unobserve(node); if (node.matches('iframe')) active.delete(this); }
              disconnect() { super.disconnect(); active.delete(this); }
            };
            // Keep CDP evaluation live while the page cannot deliver timers
            // or observer callbacks. Do not advance this browser's virtual time.
            Reflect.set(window, 'setTimeout', () => -1);
            setTimeout(() => { ticked = true; }, 0);
            Reflect.set(window, 'visibilityStateForTest', () => ({ checks, ticked, active: active.size }));
            Reflect.set(window, 'restoreVisibilityForTest', () => {
              window.IntersectionObserver = Native;
              window.setTimeout = timer;
              for (const observer of active) observer.disconnect();
            });
          });
          restore = () => page.evaluate(() => Reflect.get(window, 'restoreVisibilityForTest')());
        }
        armed = true;
        pending = run();
        // Four seconds for evidence plus the assertion and local CDP transport.
        const result = await Promise.race([pending, delay(5_500, null, { signal: deadline.signal })]);
        expect(ownerSeen, 'the host actually resolved the missing receipt').toBe(true);
        if (stall === 'detach') {
          expect(detachHeld).toBe(true);
          expect(captures).toBeLessThanOrEqual(1);
          if (result && shot() !== undefined) {
            expect(captures).toBe(1);
            await checkShot(current);
          }
        } else {
          const state = await page.evaluate(() => Reflect.get(window, 'visibilityStateForTest')());
          expect(state.checks).toBeGreaterThan(0);
          expect(state.ticked).toBe(false);
          expect.soft(state.active, 'the original observer must be stopped before the clock resumes').toBe(0);
          expect(shot()).toBeUndefined();
        }
        expect(result, 'automatic evidence must not block the text assertion').toMatchObject({ ok: true });
      } finally {
        armed = false;
        deadline.abort();
        release();
        try { await restore(); }
        finally {
          if (pending) await Promise.race([pending.catch(() => undefined), delay(500)]);
          kernel.dispose();
        }
      }
      samePixels(PNG.sync.read(await adapter.screenshot({ target })), current);
    }, async ({ method, result }) => {
      if (armed && method === 'DOM.getFrameOwner' && result.backendNodeId) ownerSeen = true;
      if (armed && method === 'Page.captureScreenshot') captures++;
    });
  }, 30_000);

  it('reconnects to already rendered same-title, same-URL receipts and marks each in its own coordinates', async () => {
    const { page } = session;
    const original = page.frame({ name: 'delivery' })!;
    const { peer, otherButton } = await addDistinctPeer();
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    try {
      const state = () => rpc.call<{ connected: boolean; connectedPort: number }>('session.state');
      const port = (await state()).connectedPort;
      expect(port).toBeGreaterThan(0);
      await call('app.disconnect');
      try {
        expect(await state()).toMatchObject({ connected: false, targets: [] });
        await swapReceipts();
        await original.evaluate(() => { document.querySelector('output')!.textContent = 'Parcel 592 updated'; });
      } finally { await call('app.connect', { port }); }
      expect(await state()).toMatchObject({ connected: true, connectedPort: port });
    } finally { rpc.close(); }
    expect(page.frame({ name: 'delivery' })).toBe(original);
    expect(page.frame({ name: 'copy' })).toBe(peer);
    const entries = (await call<Target[]>('app.list_targets')).filter(t => t.type === 'webview');
    expect(entries).toHaveLength(2);
    // Reconnection can issue fresh IDs. Match them only by the visible business result.
    const ids = new Map<string, string>();
    for (const { id } of entries) {
      const result = await call<{ text: string }>('page.read_text', { targetId: id, locator: { css: 'output' } });
      ids.set(result.text, id);
    }
    expect([...ids.keys()].sort()).toEqual(['Parcel 592 updated', 'Parcel 715 ready']);
    const sources = [
      { status: 'Parcel 592 updated', color: green, rect: { ...clip, x: 332 }, control: button },
      { status: 'Parcel 715 ready', color: red, rect: { ...clip, x: 12 }, control: otherButton },
    ];
    for (const { status, color, rect, control } of sources) {
      const id = ids.get(status)!;
      await observe(status, id);
      const expected = await reference(color, rect, control);
      const unmarked = PNG.sync.read(await page.screenshot());
      samePixels(await viewport(id), expected);
      await checkHighlight(await viewport(id, true), expected, rect, control);
      samePixels(PNG.sync.read(await page.screenshot()), unmarked);
    }
  }, 30_000);

  it('rejects a queued same-origin screenshot if the same iframe loads an equal-sized new document', async () => {
    const { page } = session;
    await page.evaluate(url => new Promise<void>(resolve => {
      const frame = document.querySelector('iframe')!;
      frame.onload = () => resolve();
      frame.src = url;
    }), localUrl);
    const local = page.frame({ name: 'delivery' })!;
    expect(local.url()).toBe(localUrl);
    expect(await page.locator('iframe').evaluate(el => (el as HTMLIFrameElement).contentDocument?.title))
      .toBe('Delivery receipt');
    const original = await reference(green);
    const observer = await page.context().newCDPSession(page);
    let frameId: string;
    try {
      const { frameTree } = await observer.send('Page.getFrameTree');
      const frames = frameTree.childFrames?.filter(item => item.frame.url === localUrl) ?? [];
      expect(frames).toHaveLength(1);
      frameId = frames[0].frame.id;
    } finally { await observer.detach(); }
    let signal!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { signal = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    let holdHost = false;
    let checkingChild = false, usedOwner = false, checkedOwner = false;
    let stream: string, node: number | undefined, owner: string | undefined;
    await withScreenshotTransport(session.workbenchUrl, async command => {
      const { method, result } = command;
      if (checkingChild && command.stream === stream) {
        if (method === 'DOM.getFrameOwner' && command.frameId === frameId) node ??= result.backendNodeId;
        if (method === 'DOM.resolveNode' && node && command.backendNodeId === node) owner ??= result.object?.objectId;
        // The handle can be the receiver or a Playwright utility's argument.
        if (method === 'Runtime.callFunctionOn' && owner &&
            (command.objectId === owner || command.arguments.includes(owner))) usedOwner = true;
        if (method === 'Runtime.releaseObject' && usedOwner && command.objectId === owner) checkedOwner = true;
      }
      if (method !== 'Page.captureScreenshot' || !holdHost) return;
      holdHost = false;
      stream = command.stream;
      signal();
      await resume;
    }, async adapter => {
      const child = () => {
        const found = adapter.listTargets().filter(t => t.type === 'webview');
        expect(found).toHaveLength(1);
        return found[0].id;
      };
      const id = child();
      const hostId = adapter.listTargets().find(t => t.type === 'page')!.id;
      expect(id).not.toBe(hostId);
      samePixels(PNG.sync.read(await adapter.screenshot({ target: id })), original);
      holdHost = true;
      const first = adapter.screenshot({ target: hostId });
      let queued: Promise<{ image: PNG } | { error: unknown }> | undefined;
      try {
        await Promise.race([entered, first.then(() => { throw new Error('Host capture was not intercepted'); })]);
        // The public request is submitted before navigation. No discovery or
        // selection change may invalidate it on the adapter's behalf.
        checkingChild = true;
        let settled = false;
        queued = adapter.screenshot({ target: id }).then(
          bytes => ({ image: PNG.sync.read(bytes) }), (error: unknown) => ({ error }),
        ).finally(() => { settled = true; });
        // Wait for the child's owner probe to finish. An immediate navigation
        // can fail that initial probe and never exercise the pending capture.
        await vi.waitFor(() => expect(checkedOwner, 'the original owner handle was released').toBe(true),
          { timeout: 3_000 });
        expect(settled, 'the child capture must still be queued before navigation').toBe(false);
        checkingChild = false;
        const change = await page.evaluate(async () => {
          const frame = document.querySelector('iframe')!;
          const before = frame.contentDocument!;
          const prior = [before.URL, before.title, frame.clientWidth, frame.clientHeight];
          await new Promise<void>(resolve => {
            frame.onload = () => resolve();
            frame.src = before.URL;
          });
          const after = frame.contentDocument!;
          after.querySelector('output')!.textContent = 'Parcel 777 ready';
          after.querySelector('button')!.style.background = '#ca3741';
          return [frame === document.querySelector('iframe'), before !== after, prior,
            [after.URL, after.title, frame.clientWidth, frame.clientHeight]];
        });
        const shape = [localUrl, 'Delivery receipt', clip.width, clip.height];
        expect(change).toEqual([true, true, shape, shape]);
        expect(page.frame({ name: 'delivery' })).toBe(local);
        await reference(red);
      } finally {
        release();
        await Promise.allSettled([first, queued]);
      }
      samePixels(crop(PNG.sync.read(await first), clip), original);
      const stale = await queued;
      if ('image' in stale) {
        const color = pixel(stale.image, button.x + 4, button.y + 4);
        throw new Error('Old document ID returned an image with button RGBA ' + color.join(','));
      }
      expect(String(stale.error)).toMatch(/(?:子页|框架|内嵌页|文档|iframe|frame|document).{0,30}(?:更换|重建|替换|变化|切换|重载|已变|失效|不一致|stale|changed|replaced|detached)/i);
      expect(String(stale.error)).not.toMatch(/超时|timed?\s*out/i);
      await adapter.refreshTargets();
      const current = child();
      expect(current).not.toBe(id);
      samePixels(PNG.sync.read(await adapter.screenshot({ target: current })), await reference(red));
    });
  }, 30_000);

  it('does not transfer a pending highlight to a replacement document', async ({ onTestFinished }) => {
    const { page } = session;
    const old = page.frame({ url: childUrl })!;
    const clean = await page.evaluate(html =>
      new DOMParser().parseFromString(html, 'text/html').documentElement.outerHTML, reissued);
    await observe('Parcel 592 ready');
    const watch = await page.addInitScript(watchMarkerChanges, childUrl + '?reissued');
    onTestFinished(() => watch.dispose());
    await page.evaluate(watchMarkerChanges, hostUrl);
    await page.evaluate(() => {
      const original = document.querySelector('iframe')!;
      const reissue = () => {
        if (!original.isConnected) return;
        const next = original.cloneNode() as HTMLIFrameElement;
        next.src = original.src + '?reissued';
        original.replaceWith(next);
      };
      window.addEventListener('message', event => {
        if (event.source === original.contentWindow && event.data === 'reissue') reissue();
      }, { once: true });
      // Either the host or the child can be measured first. Retire the same
      // owner at the first observable layout read during this request.
      for (const name of ['getBoundingClientRect', 'getClientRects'] as const) {
        const measure = original[name].bind(original);
        Object.defineProperty(original, name, { configurable: true, value() {
          const bounds = measure();
          queueMicrotask(reissue);
          return bounds;
        } });
      }
    });
    await old.evaluate(() => {
      const current = document.querySelector('button')!;
      let requested = false;
      const requestReissue = () => {
        if (requested) return;
        requested = true;
        parent.postMessage('reissue', 'http://127.0.0.1');
      };
      new MutationObserver(requestReissue).observe(document.documentElement, {
        childList: true, attributes: true, subtree: true,
      });
      for (const name of ['getBoundingClientRect', 'getClientRects'] as const) {
        const measure = current[name].bind(current);
        Object.defineProperty(current, name, { configurable: true, value() {
          const bounds = measure();
          requestReissue();
          return bounds;
        } });
      }
    });
    try { await rejectShot(replaced, { highlight: confirm }); }
    finally { await vi.waitFor(() => expect(old.isDetached()).toBe(true), { timeout: 3_000 }); }
    const { next, frame } = await vi.waitFor(async () => {
      const frames = page.frames().filter(frame => frame.url() === childUrl + '?reissued');
      expect(frames).toHaveLength(1);
      expect(await frames[0].locator('output').innerText()).toBe('Parcel 777 ready');
      expect(await frames[0].evaluate(() => document.documentElement.outerHTML)).toBe(clean);
      const entries = (await call<Target[]>('app.list_targets')).filter(t => t.type === 'webview');
      expect(entries).toHaveLength(1);
      expect(entries[0].id).not.toBe(targetId);
      return { next: entries[0].id, frame: frames[0] };
    }, { timeout: 3_000 });
    expect(await page.evaluate(() => Reflect.get(window, 'finishMarkerWatch')())).toEqual(['removed IFRAME']);
    // Calibrate the same observer with both kinds of mark, each undone in one
    // task. A final DOM snapshot alone cannot distinguish either from no mark.
    const evidence = await frame.evaluate(async () => {
      const button = document.querySelector('button')!;
      button.setAttribute('style', 'outline: 2px solid blue');
      button.removeAttribute('style');
      const overlay = document.createElement('div');
      overlay.style.cssText = 'position:absolute; inset:0; border:2px solid blue';
      document.body.append(overlay);
      overlay.remove();
      await Promise.resolve();
      return { changes: Reflect.get(window, 'finishMarkerWatch')(), html: document.documentElement.outerHTML };
    });
    expect(evidence).toEqual({ changes: ['BUTTON.style', 'BUTTON.style', 'removed DIV'], html: clean });
    await observe('Parcel 777 ready', next);
    const fresh = await reference(red);
    for (const [x, y] of [[button.x, button.y + 8], [button.x + button.width - 1, button.y + 8],
      [button.x + 12, button.y], [button.x + 12, button.y + button.height - 1]]) {
      expect(pixel(fresh, x, y)).toEqual(red);
    }
    samePixels(await viewport(next), fresh);
  }, 30_000);

  it('refuses fullPage beyond the visible receipt without scrolling, resizing or changing focus', async () => {
    const child = session.page.frame({ url: childUrl })!;
    const before = await child.evaluate(async () => {
      document.body.style.height = '760px';
      document.querySelector('button')!.focus({ preventScroll: true });
      window.scrollTo(0, 26);
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const events = document.body.dataset;
      events.changes = '';
      for (const type of ['scroll', 'resize', 'focusout']) {
        window.addEventListener(type, () => { events.changes += type; });
      }
      return [document.documentElement.scrollHeight, innerHeight, scrollY, document.activeElement?.tagName];
    });
    expect(before).toEqual([760, clip.height, 26, 'BUTTON']);
    try { await rejectShot(/full.?page|整页|全页|完整页面|超出|视口|viewport/i, { fullPage: true }); }
    finally {
      const after = await child.evaluate(async () => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return [document.documentElement.scrollHeight, innerHeight, scrollY, document.activeElement?.tagName,
          document.body.dataset.changes];
      });
      expect(after).toEqual([...before, '']);
    }
    await child.evaluate(() => {
      document.body.style.height = '';
      document.querySelector('button')!.blur();
      document.querySelector('button')!.style.background = '#ca3741';
      document.querySelector('output')!.textContent = 'Parcel 594 ready';
    });
    await observe('Parcel 594 ready');
    const updated = await reference(red);
    samePixels(await viewport(), updated);
  }, 30_000);

  it('rejects the covered receipt and captures only the new receipt after recovery', async () => {
    const { page } = session;
    await page.evaluate(() => {
      const cover = document.createElement('div');
      cover.id = 'cover';
      cover.style.cssText = 'position:fixed;inset:0;background:#ab1623;z-index:4';
      document.body.append(cover);
    });
    try {
      await vi.waitFor(async () => {
        expect(pixel(PNG.sync.read(await page.screenshot()), clip.x + 112, clip.y + 72)).toEqual([171, 22, 35, 255]);
      });
      await rejectShot(obscured);
      await expect(element().then(image => image.width)).rejects.toThrow(obscured);
    } finally { await page.locator('#cover').evaluate(el => el.remove()); }
    await page.frame({ url: childUrl })!.evaluate(() => {
      document.querySelector('output')!.textContent = 'Parcel 593 ready';
      document.querySelector('button')!.style.background = '#3a6596';
    });
    await observe('Parcel 593 ready');
    const updated = await reference([58, 101, 150, 255]);
    samePixels(await viewport(), updated);
    samePixels(await element(), crop(updated, button));
  }, 30_000);
});
