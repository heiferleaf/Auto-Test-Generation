import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { PNG } from 'pngjs';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { useOrderSession } from './helpers/independent-order-session';
import { replyText } from './helpers/read-text-failure';
import { withScreenshotTransport } from './helpers/screenshot-transport';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const layouts = [
  { name: 'invoice', left: 263, top: 97, border: 7, width: 258, height: 148, x: 140, y: 60 },
  { name: 'manifest', left: 116, top: 31, border: 11, width: 355, height: 213, x: 211, y: 120 },
];
const selected = { css: '#current', role: 'button', name: 'Check order', textExact: true };
const cell = { width: 88, height: 38 };
const previousColor = [220, 25, 90, 255];
const obstructed = /不可见|隐藏|遮挡|阻挡|覆盖|命中|挡住|无法确认|可见性|不可用|hidden|visible|covered|occluded|blocked/i;
const incomplete = /超出|越界|完整|部分|裁剪|截断|视口|不可见|范围|outside|viewport|clipp|partial|bounds/i;
const changed = /变化|变更|已变|切换|失效|丢失|更换|替换|脱离|不一致|无法确认|重新观察|stale|changed|replaced|detached|destroyed/i;
type Layout = typeof layouts[number];
type Guest = HTMLElement & {
  executeJavaScript(source: string): Promise<unknown>;
  sendInputEvent(event: object): Promise<void>;
  capturePage(): Promise<{ toDataURL(): string }>;
};

function sheet({ x, y }: Layout, label: string, color: number[]) {
  return `<!doctype html><style>
    body { margin:0; background:#ffed91; overflow:hidden }
    button { position:absolute; padding:0; border:0; width:${cell.width}px; height:${cell.height}px;
      background:rgb(${previousColor.slice(0, 3)}); left:14px; top:16px }
    #current { left:${x}px; top:${y}px; background:rgb(${color.slice(0, 3)}) }
    output { position:absolute; bottom:8px; left:12px }
    aside { position:absolute; right:0; bottom:0; width:7px; height:11px; background:#4f172c }
  </style><button aria-label="Check order">Old</button>
  <button id="current" aria-label="Check order">Current</button><output>${label}</output><aside></aside>`;
}

function rgba(image: PNG, x: number, y: number) {
  const offset = (y * image.width + x) * 4;
  return [...image.data.subarray(offset, offset + 4)];
}

function crop(image: PNG, x: number, y: number, width: number, height: number) {
  const result = new PNG({ width, height });
  PNG.bitblt(image, result, x, y, width, height, 0, 0);
  return result;
}

function samePixels(actual: PNG, expected: PNG) {
  expect([actual.width, actual.height]).toEqual([expected.width, expected.height]);
  expect(actual.data.equals(expected.data), 'every pixel must match the native capture').toBe(true);
}

describe.runIf(!!executablePath)('a native webview with one business document inside an iframe', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { client, call } = session;
  let targetId: string, host: string;
  let order = 0;

  // Both the viewport and the element crop must identify this observation, even
  // if the previous invoice occupied exactly the same pixels.
  function nextOrder(layout: Layout) {
    const id = ++order;
    return { label: `Open ${layout.name} #${id}`, color: [30 + (id % 32) * 4, 175, 60, 255] };
  }

  const guest = (source: string) => session.page.locator('webview').evaluate((view, code) =>
    (view as Guest).executeJavaScript(code), source);

  // Native Electron pixels provide an independent reference even for an opaque sandbox.
  async function native() {
    const url = await session.page.locator('webview').evaluate(async view =>
      (await (view as Guest).capturePage()).toDataURL());
    return PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'));
  }

  async function pressGuest(x: number, y: number) {
    await session.page.locator('webview').evaluate(async (el, at) => {
      const view = el as Guest;
      await view.sendInputEvent({ type: 'mouseMove', ...at });
      for (const type of ['mouseDown', 'mouseUp']) {
        await view.sendInputEvent({ type, ...at, button: 'left', clickCount: 1 });
      }
    }, { x, y });
  }

  beforeEach(async () => {
    await session.page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await session.page.evaluate(() => document.querySelector('dialog')?.remove());
    await guest(`document.body.replaceChildren();
      document.body.style.cssText = 'margin:0;background:#543318;overflow:hidden';`);
    const targets = await call<{ type: string; title: string; id: string }[]>('app.list_targets');
    function id(type: string, title: string) {
      const matches = targets.filter(entry => entry.type === type && entry.title === title);
      expect(matches).toHaveLength(1);
      return matches[0].id;
    }
    targetId = id('webview', 'Scoped guest ledger');
    host = id('page', 'Scoped ledger');
    expect(targetId).not.toBe(host);
  }, 30_000);

  async function mount(layout: Layout, sandbox = false) {
    const { left, top, border, width, height, x, y } = layout;
    const { label, color } = nextOrder(layout);
    const setup = await guest(`(async () => {
      const frame = document.createElement('iframe');
      frame.id = 'sheet';
      if (${sandbox}) frame.setAttribute('sandbox', 'allow-scripts');
      frame.style.cssText = 'position:absolute;box-sizing:content-box;left:${left}px;top:${top}px;' +
        'border:${border}px solid black;width:${width}px;height:${height}px';
      const retired = frame.cloneNode();
      retired.id = 'retired';
      retired.style.opacity = '0';
      retired.style.pointerEvents = 'none';
      retired.style.left = '0';
      retired.style.top = '0';
      const load = (el, source) => new Promise(resolve => {
        el.onload = () => resolve();
        el.srcdoc = source;
        document.body.append(el);
      });
      await load(retired, ${JSON.stringify(sheet(layout, 'Retired', previousColor))});
      await load(frame, ${JSON.stringify(sheet(layout, label, color))});
      return [document.body.innerText.trim(), frame.contentDocument === null,
        document.elementFromPoint(${left + border + x + 5}, ${top + border + y + 5}) === frame];
    })()`);
    expect(setup).toEqual(['', sandbox, true]);
    const reference = await vi.waitFor(async () => {
      const image = await native();
      const frame = crop(image, left + border, top + border, width, height);
      expect(rgba(image, left + 1, top + 1)).toEqual([0, 0, 0, 255]);
      expect(rgba(frame, 1, 1)).toEqual([255, 237, 145, 255]);
      expect(rgba(frame, width - 1, height - 1)).toEqual([79, 23, 44, 255]);
      expect(rgba(frame, 17, 19)).toEqual(previousColor);
      expect(rgba(frame, x + 3, y + 3)).toEqual(color);
      return frame;
    }, { timeout: 3_000 });
    if (!sandbox) {
      expect(await call('page.read_text', { targetId, locator: { css: 'output' } }))
        .toEqual({ text: label, truncated: false });
    }
    return reference;
  }

  async function refreshOrder(layout: Layout) {
    const { label, color } = nextOrder(layout);
    expect(await guest(`(() => {
      const doc = document.querySelector('#sheet').contentDocument;
      doc.querySelector('output').textContent = ${JSON.stringify(label)};
      doc.querySelector('#current').style.background = 'rgb(${color.slice(0, 3)})';
      return doc.querySelector('output').innerText;
    })()`)).toBe(label);
    return vi.waitFor(async () => {
      const frame = await nativeFrame(layout);
      expect(rgba(frame, layout.x + 5, layout.y + 5)).toEqual(color);
      return frame;
    }, { timeout: 3_000 });
  }

  async function viewport(marked = false, id = targetId) {
    const reply = await call<{ pngBase64: string; byteLength: number }>('page.screenshot',
      { targetId: id, ...(marked && { highlight: selected }) });
    const bytes = Buffer.from(reply.pngBase64, 'base64');
    expect(bytes.length).toBe(reply.byteLength);
    return PNG.sync.read(bytes);
  }

  // The socket exposes an element crop. MCP page.screenshot has a highlight parameter.
  async function element() {
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    try {
      const result = await rpc.call<{ __base64: string }>('screenshot', [{ target: targetId, element: selected }]);
      return PNG.sync.read(Buffer.from(result.__base64, 'base64'));
    } finally { rpc.close(); }
  }

  async function refuse(reason: RegExp, marked = false) {
    const reply = await client.callTool({ name: 'page.screenshot', arguments: {
      targetId, ...(marked && { highlight: selected }),
    } });
    expect(reply.isError, 'must not return a successful picture').toBe(true);
    expect(replyText(reply)).toMatch(reason);
    expect(JSON.stringify(reply)).not.toMatch(/pngBase64|iVBORw0KGgo|image\/png/);
  }

  for (const layout of layouts) {
    const { x, y } = layout;
    it(`returns exactly the visible ${layout.name} document, excluding its border and the shell`, async () => {
      const reference = await mount(layout);
      samePixels(await viewport(), reference);
      const updated = await refreshOrder(layout);
      samePixels(await viewport(), updated);
    }, 30_000);

    it(`crops the current ${layout.name} button and excludes its neighbour`, async () => {
      const reference = await mount(layout);
      samePixels(await element(), crop(reference, x, y, cell.width, cell.height));
      const updated = await refreshOrder(layout);
      samePixels(await element(), crop(updated, x, y, cell.width, cell.height));
    }, 30_000);
  }

  it('outlines only the requested button in local coordinates and clears the mark', async () => {
    const layout = layouts[1];
    const { x, y, width, height } = layout;
    const reference = await mount(layout);
    const marked = await viewport(true);
    expect([marked.width, marked.height]).toEqual([width, height]);
    const right = x + cell.width - 1, bottom = y + cell.height - 1;
    const offsets = [-2, -1, 0, 1, 2];
    const blue = (i: number, j: number) => {
      const [r, g, b] = rgba(marked, i, j);
      return b > r + 50 && b > g + 40;
    };
    for (const edge of [x, right]) for (const dy of [8, 18, 28])
      expect(offsets.some(dx => blue(edge + dx, y + dy))).toBe(true);
    for (const edge of [y, bottom]) for (const dx of [10, 40, 70])
      expect(offsets.some(dy => blue(x + dx, edge + dy))).toBe(true);
    // Permit a translucent tint, but require the native green background and dark
    // glyphs to remain distinguishable at their original positions inside the outline.
    let ink = 0, background = 0, obscured = 0;
    for (let j = y + 6; j <= bottom - 6; j++) for (let i = x + 6; i <= right - 6; i++) {
      const source = rgba(reference, i, j);
      const actual = rgba(marked, i, j);
      if (source[1] < 45) ink++;
      if (source[1] === 175) background++;
      if (actual[3] !== 255 || source.some((channel, k) => Math.abs(channel - actual[k]) > 64)) obscured++;
    }
    expect(ink).toBeGreaterThan(20);
    expect(background).toBeGreaterThan(500);
    expect(obscured, 'the highlight must preserve the button label and fill').toBe(0);
    let unrelated = 0;
    for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
      if (i >= x - 4 && i <= right + 4 && j >= y - 4 && j <= bottom + 4) continue;
      if (marked.data.readUInt32LE((j * width + i) * 4) !== reference.data.readUInt32LE((j * width + i) * 4)) unrelated++;
    }
    expect(unrelated).toBe(0);
    await vi.waitFor(async () => samePixels(await nativeFrame(layout), reference), { timeout: 3_000 });
    const updated = await refreshOrder(layout);
    samePixels(await viewport(), updated);
  }, 30_000);

  async function nativeFrame({ left, top, border, width, height }: Layout) {
    return crop(await native(), left + border, top + border, width, height);
  }

  it.each([
    { action: 'fill', name: '处理意见', attributes: 'contenteditable="plaintext-only"', receipt: '已记录 复检通过' },
    { action: 'click', name: '打开工单', attributes: 'tabindex="0"', receipt: '已打开工单 A17' },
  ])('discovers and operates the sole textless $name control in the business document', async ({ action, name, attributes, receipt }) => {
    const source = `<!doctype html><style>
      body { margin:0; background:#fff }
      div { width:180px; height:40px; background:#ecd5ac; border:1px solid #444 }
    </style><main><div ${attributes} aria-label="${name}"></div></main>`;
    const setup = await guest(`(async () => {
      const frame = document.createElement('iframe');
      frame.style.cssText = 'position:absolute;left:49px;top:37px;border:0;width:280px;height:140px';
      await new Promise(resolve => {
        frame.onload = () => resolve();
        frame.srcdoc = ${JSON.stringify(source)};
        document.body.append(frame);
      });
      const doc = frame.contentDocument;
      const box = doc.querySelector('div');
      const log = [];
      frame.observation = () => ({ log, value: box.innerText, result: doc.querySelector('output')?.innerText ?? '' });
      doc.querySelector('main').addEventListener(${JSON.stringify(action === 'fill' ? 'input' : 'click')}, event => {
        if (event.target !== box) return;
        log.push([event.type, event.isTrusted, box.innerText]);
        const output = doc.querySelector('output') ?? doc.createElement('output');
        output.textContent = box.isContentEditable ? '已记录 ' + box.innerText : '已打开工单 A17';
        doc.body.append(output);
      });
      return [document.body.innerText.trim(), doc.body.innerText.trim(),
        document.elementFromPoint(100, 52) === frame, doc.elementFromPoint(51, 15) === box];
    })()`);
    expect(setup).toEqual(['', '', true, true]);
    const observe = () => guest("document.querySelector('iframe').observation()");
    type Node = { name?: string; role?: string; visible: boolean; enabled: boolean };
    const nodes = await call<Node[]>('page.snapshot', { targetId });
    const hits = nodes.filter(node => node.visible && node.enabled && node.name === name);
    expect(hits, JSON.stringify(nodes)).toHaveLength(1);
    const { role, name: observed } = hits[0];
    const step = {
      id: 'work-order', source: 'agent', type: action, target: targetId,
      locator: { name: observed, ...(role && { role }), textExact: true },
      ...(action === 'fill' && { params: { value: '复检通过' } }),
    };
    const script = { schema: 'electron-auto-test/step/v2', app: { name: '工单' }, steps: [step] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    expect(await observe()).toEqual({ log: [], value: '', result: '' });
    expect(await call('actions.execute_steps', { script, includeProgress: true }))
      .toMatchObject({ ok: true, progress: { 'work-order': 'pass' } });
    const result = await observe() as { log: [string, boolean, string][]; value: string; result: string };
    expect(result.result).toBe(receipt);
    if (action === 'click') expect(result.log).toEqual([['click', true, '']]);
    else {
      expect(result.value).toBe('复检通过');
      expect(result.log.at(-1)).toEqual(['input', true, '复检通过']);
      for (const [type, trusted] of result.log) expect([type, trusted]).toEqual(['input', true]);
    }
    expect(await call('page.read_text', { targetId, locator: { css: 'output' } })).toEqual({ text: receipt, truncated: false });
    expect(await observe()).toEqual(result);
  }, 30_000);

  it('never substitutes the shell when sandbox prevents direct host DOM access', async () => {
    const layout = layouts[0];
    const reference = await mount(layout, true);
    const reply = await client.callTool({ name: 'page.screenshot', arguments: { targetId } });
    if (reply.isError) {
      expect(replyText(reply)).toMatch(/无法|不可|隔离|不支持|坐标|权限|sandbox|unavailable|unsupported/i);
      expect(JSON.stringify(reply)).not.toMatch(/pngBase64|iVBORw0KGgo|image\/png/);
    } else {
      const data = JSON.parse(replyText(reply));
      samePixels(PNG.sync.read(Buffer.from(data.pngBase64, 'base64')), reference);
    }
  }, 30_000);

  it('refuses two simultaneously visible business documents and recovers after disambiguation', async () => {
    const layout = layouts[0];
    await mount(layout);
    expect(await guest(`(() => {
      const retired = document.querySelector('#retired');
      retired.style.cssText += ';top:10px;left:4px;opacity:1;pointer-events:auto';
      document.querySelector('#sheet').style.left = '380px';
      return [document.elementFromPoint(25, 25) === retired,
        document.elementFromPoint(412, 125) === document.querySelector('#sheet')];
    })()`)).toEqual([true, true]);
    await refuse(/歧义|不唯一|多个|多处|多项|无法唯一|ambiguous|multiple|not unique/i);
    await guest("document.querySelector('#retired').remove()");
    const updated = await refreshOrder({ ...layout, left: 380 });
    samePixels(await viewport(), updated);
  }, 30_000);

  it('rejects a clipped viewport even with the entire button in view, then recovers', async () => {
    const layout = layouts[0];
    await mount(layout);
    const left = 780 - layout.border - layout.width + 12;
    expect(await guest(`(() => {
      const panel = document.querySelector('#sheet');
      panel.style.left = '${left}px';
      const bounds = panel.getBoundingClientRect();
      return [bounds.right - panel.clientLeft - innerWidth,
        document.elementFromPoint(${left + layout.border + layout.x + cell.width - 1}, ${layout.top + layout.border + layout.y + 5}) === panel];
    })()`)).toEqual([12, true]);
    await refuse(incomplete);
    await guest(`document.querySelector('#sheet').style.left = '${layout.left}px'`);
    const updated = await refreshOrder(layout);
    samePixels(await viewport(), updated);
  }, 30_000);

  it('refuses a displaced frame even if its viewport dimensions equal the guest dimensions', async () => {
    await mount(layouts[0]);
    expect(await guest(`(() => {
      const panel = document.querySelector('#sheet');
      panel.style.cssText = 'position:absolute;border:0;left:26px;top:0;width:100vw;height:100vh';
      const bounds = panel.getBoundingClientRect();
      return [innerWidth, innerHeight, panel.contentWindow.innerWidth, panel.contentWindow.innerHeight,
        bounds.right - innerWidth, document.elementFromPoint(5, 5) === panel];
    })()`)).toEqual([780, 310, 780, 310, 26, false]);
    await vi.waitFor(async () => {
      const image = await native();
      expect(rgba(image, 5, 5)).toEqual([84, 51, 24, 255]);
      expect(rgba(image, 31, 5)).toEqual([255, 237, 145, 255]);
    });
    await refuse(incomplete);
  }, 30_000);

  it('rejects an overlay over the selected button inside the guest and recovers', async () => {
    const layout = layouts[1];
    await mount(layout);
    const left = layout.left + layout.border + layout.x, top = layout.top + layout.border + layout.y;
    expect(await guest(`(() => {
      const cover = document.createElement('div');
      cover.id = 'cover';
      cover.style.cssText = 'position:absolute;z-index:5;left:${left}px;top:${top}px;' +
        'width:${cell.width}px;height:${cell.height}px;background:#902345';
      document.body.append(cover);
      return document.elementFromPoint(${left + 44}, ${top + 19}) === cover;
    })()`)).toBe(true);
    await vi.waitFor(async () => expect(rgba(await native(), left + 44, top + 19)).toEqual([144, 35, 69, 255]));
    await expect.soft(element().then(img => img.width)).rejects.toThrow(obstructed);
    await refuse(obstructed);
    await refuse(obstructed, true);
    await guest("document.querySelector('#cover').remove()");
    const updated = await refreshOrder(layout);
    samePixels(await element(), crop(updated, layout.x, layout.y, cell.width, cell.height));
  }, 30_000);

  it.each(['pointer-events:none', 'opacity:0.5'])('rejects foreign pixels despite a valid pointer hit with %s', async effect => {
    const layout = layouts[1];
    const reference = await mount(layout);
    const { left, top, border, x, y } = layout;
    const dx = x + 8, dy = y + 8;
    const clear = rgba(reference, dx, dy);
    const obstruction = effect === 'pointer-events:none' ? [144, 35, 69, 255]
      : [84, 51, 24, 255].map((value, k) => Math.round((value + clear[k]) / 2));
    const reason = effect === 'pointer-events:none' ? obstructed : /透明|合成|混合|不可见|遮挡|opacity|transparent|blend/i;
    expect(await guest(`(() => {
      const frame = document.querySelector('#sheet');
      if (${effect === 'pointer-events:none'}) {
        const layer = document.createElement('div');
        layer.id = 'glass';
        layer.style.cssText = 'position:absolute;z-index:5;pointer-events:none;background:#902345;' +
          'left:${left + border + x}px;top:${top + border + y}px;width:${cell.width}px;height:${cell.height}px';
        document.body.append(layer);
      } else frame.style.opacity = '0.5';
      return document.elementFromPoint(${left + border + dx}, ${top + border + dy}) === frame &&
        frame.contentDocument.elementFromPoint(${dx}, ${dy}).id === 'current';
    })()`)).toBe(true);
    const visible = await vi.waitFor(async () => {
      const pixel = rgba(await nativeFrame(layout), dx, dy);
      expect(pixel).not.toEqual(clear);
      // Allow rounding of a composited channel at half opacity.
      expect(pixel.every((channel, k) => Math.abs(channel - obstruction[k]) <= 1)).toBe(true);
      return pixel;
    }, { timeout: 3_000 });
    const reply = await client.callTool({ name: 'page.screenshot', arguments: { targetId } });
    if (reply.isError) {
      expect(replyText(reply)).toMatch(reason);
      expect(JSON.stringify(reply)).not.toMatch(/pngBase64|iVBORw0KGgo|image\/png/);
    } else {
      const shot = PNG.sync.read(Buffer.from(JSON.parse(replyText(reply)).pngBase64, 'base64'));
      const detail = JSON.stringify({ clear, visible, received: rgba(shot, dx, dy) });
      expect.soft(reply.isError, 'must reject a contaminated viewport ' + detail).toBe(true);
    }
    await expect.soft(element().then(img => rgba(img, 8, 8))).rejects.toThrow(reason);
    await refuse(reason, true);
    await guest("document.querySelector('#glass')?.remove(); document.querySelector('#sheet').style.opacity = '1'");
    const updated = await refreshOrder(layout);
    samePixels(await viewport(), updated);
    samePixels(await element(), crop(updated, x, y, cell.width, cell.height));
  }, 30_000);

  it('refuses the hidden business document behind a host modal and recovers', async () => {
    await mount(layouts[0]);
    expect(await session.page.evaluate(() => {
      const dialog = document.createElement('dialog');
      dialog.style.cssText = 'position:fixed;inset:0;margin:0;width:100%;height:100%';
      document.body.append(dialog);
      dialog.showModal();
      const box = document.querySelector('webview')!.getBoundingClientRect();
      return document.elementFromPoint(box.left + 350, box.top + 150) === dialog;
    })).toBe(true);
    try { await refuse(obstructed); }
    finally { await session.page.locator('dialog').evaluate(el => el.remove()); }
    const updated = await refreshOrder(layouts[0]);
    samePixels(await viewport(), updated);
  }, 30_000);

  it('refuses a document replaced while measuring the highlighted button', async () => {
    const layout = layouts[0];
    await mount(layout);
    const reissued = JSON.stringify(sheet(layout, 'Reissued', previousColor));
    const clean = await guest(`new DOMParser().parseFromString(${reissued}, 'text/html').documentElement.outerHTML`);
    await guest(`(() => {
      const frame = document.querySelector('#sheet');
      const button = frame.contentDocument.querySelector('#current');
      window.replaced = false;
      const replace = () => {
        if (window.replaced) return;
        window.replaced = true;
        const next = frame.cloneNode();
        next.srcdoc = ${reissued};
        frame.replaceWith(next);
      };
      for (const method of ['getBoundingClientRect', 'getClientRects']) {
        const measure = button[method].bind(button);
        button[method] = () => {
          const bounds = measure();
          queueMicrotask(replace);
          return bounds;
        };
      }
    })()`);
    try { await refuse(changed, true); }
    finally { expect(await guest('window.replaced')).toBe(true); }
    await vi.waitFor(async () => expect(await guest("document.querySelector('#sheet').contentDocument.querySelector('output')?.innerText"))
      .toBe('Reissued'));
    expect(await guest("document.querySelector('#sheet').contentDocument.documentElement.outerHTML")).toBe(clean);
    const reference = await vi.waitFor(async () => {
      const frame = await nativeFrame(layout);
      const { x, y } = layout;
      for (const [i, j] of [[x + 3, y + 3], [x, y + 8], [x + cell.width - 1, y + 8],
        [x + 12, y], [x + 12, y + cell.height - 1]]) expect(rgba(frame, i, j)).toEqual(previousColor);
      return frame;
    });
    samePixels(await viewport(), reference);
  }, 30_000);

  it.each(['reload', 'switch', 'switch before lookup', 'reuse before paint', 'reuse after paint'])('leaves no mark in another document when the guest context changes during a screenshot (%s)', async mode => {
    const reuse = mode.startsWith('reuse');
    const reload = mode === 'reload' || reuse;
    const afterPaint = mode === 'reuse after paint';
    const recycled: { id: number; oldId: number; uniqueId: string; oldUniqueId: string; frameId: string }[] = [];
    let forwardedCaptures = 0;
    const layout = layouts[0];
    const initial = await mount(layout);
    await guest(`(() => {
      const frame = document.querySelector('#sheet');
      const retired = document.querySelector('#retired');
      retired.style.left = frame.style.left;
      retired.style.top = frame.style.top;
      window.measurements = 0;
      window.buttonReads = 0;
      const button = frame.contentDocument.querySelector('#current');
      for (const name of ['getBoundingClientRect', 'getClientRects']) {
        const read = frame[name].bind(frame);
        frame[name] = () => { window.measurements++; return read(); };
        const measure = button[name].bind(button);
        button[name] = () => { window.buttonReads++; return measure(); };
      }
      window.writes = { active: [], peer: [] };
      const observe = (doc, key) => {
        const observer = new MutationObserver(records => {
          for (const record of records) {
            for (const node of record.addedNodes) window.writes[key].push('added ' + node.nodeName);
            for (const node of record.removedNodes) window.writes[key].push('removed ' + node.nodeName);
            if (record.type === 'attributes') window.writes[key].push('changed ' + record.attributeName);
          }
        });
        observer.observe(doc.documentElement, { childList: true, attributes: true, subtree: true });
        return observer;
      };
      const watchers = [observe(frame.contentDocument, 'active'), observe(retired.contentDocument, 'peer')];
      window.watchReplacement = () => watchers.push(observe(frame.contentDocument, 'peer'));
      window.stopWatching = () => {
        for (const watcher of watchers) watcher.disconnect();
        for (const name of ['getBoundingClientRect', 'getClientRects']) {
          delete frame[name];
          delete button[name];
        }
        for (const name of ['surfaces', 'stopWatching', 'watchReplacement', 'writes', 'measurements', 'buttonReads'])
          delete window[name];
      };
      window.surfaces = () => [document, frame.contentDocument, retired.contentDocument]
        .map(doc => doc.documentElement.outerHTML);
    })()`);
    onTestFinished(async () => { await guest('window.stopWatching()'); });
    const original = await guest('window.surfaces()') as string[];
    let stage: 'idle' | 'control' | 'changing' = 'idle';
    const checks: { stream: string; method: string; contextId?: number; frameId?: string; response: unknown; measurements: number }[] = [];
    let replies = 0, painted = false, boundary = 0;
    const clean: { dom?: unknown; image?: PNG } = {};
    await withScreenshotTransport(session.workbenchUrl, async ({ method, path, stream, contextId, frameId, result }) => {
      if (stage === 'idle' || !path.endsWith('/' + targetId) ||
          !['Runtime.evaluate', 'Runtime.callFunctionOn'].includes(method)) return;
      const { type, subtype, value } = result.result ?? {};
      const measurements = await guest('window.measurements') as number;
      const check = { stream, method, contextId, frameId, response: { type, subtype, value }, measurements };
      if (stage === 'control') {
        if (painted) return;
        const surfaces = await guest('window.surfaces()') as string[];
        if (surfaces[1] !== original[1]) painted = true;
        else checks.push(check);
        return;
      }
      // Replay only the same successful confirmation exchanges. Match CDP
      // endpoint, realm and actual answer without reading renderer source.
      if (replies < boundary) {
        const matches = isDeepStrictEqual(check, checks[replies++]);
        if (!matches) stage = 'idle';
        expect(matches, 'different guest confirmation at reply ' + replies).toBe(true);
        if (replies !== boundary || afterPaint) return;
      }
      stage = 'idle';
      expect(measurements).toBeGreaterThan(0);
      if (afterPaint) {
        expect(await guest('window.buttonReads')).toBeGreaterThan(0);
        expect(await guest('window.surfaces()[1]')).not.toBe(original[1]);
      } else {
        expect(await guest('window.buttonReads')).toBe(0);
        expect(await guest('window.surfaces()')).toEqual(original);
      }
      const replacement = await guest(`(async () => {
        let frame = document.querySelector('#sheet');
        const before = frame.contentDocument;
        if (${reload}) {
          let copy;
          if (${afterPaint}) {
            // Retain an identical decoration as part of the next invoice. A
            // misdirected cleanup would otherwise be an invisible no-op.
            copy = before.documentElement.cloneNode(true);
            copy.querySelector('output').textContent = 'Reissued';
            copy.querySelector('body').style.background = '#dc195a';
          }
          await new Promise(resolve => {
            frame.onload = () => resolve();
            frame.srcdoc = ${JSON.stringify(sheet(layout, 'Reissued', previousColor))};
          });
          if (copy) {
            // Import the actual nodes. Re-parsing serialized HTML can move an
            // overlay from the document root into the body.
            const next = frame.contentDocument;
            next.replaceChild(next.importNode(copy, true), next.documentElement);
            if (!next.documentElement.isEqualNode(copy) || next.documentElement.outerHTML !== copy.outerHTML)
              throw new Error('The replacement must retain the original decoration');
          }
          window.watchReplacement();
        } else {
          const other = document.querySelector('#retired');
          const peer = other.contentDocument;
          other.style.opacity = '1';
          other.style.pointerEvents = 'auto';
          frame.style.opacity = '0';
          frame.style.pointerEvents = 'none';
          if (!frame.isConnected || !other.isConnected || frame.contentDocument !== before || other.contentDocument !== peer)
            throw new Error('Only the active panel may change');
          frame = other;
        }
        const after = frame.contentDocument;
        return [after !== before, document.elementFromPoint(${layout.left + 15}, ${layout.top + 15}) === frame,
          after.querySelector('output').innerText,
          frame.contentWindow.innerWidth, frame.contentWindow.innerHeight];
      })()`);
      expect(replacement).toEqual([true, true, reload ? 'Reissued' : 'Retired', layout.width, layout.height]);
      if (reuse) {
        await vi.waitFor(() => expect(recycled).toHaveLength(1), { timeout: 3_000 });
        const swap = recycled[0];
        expect(swap.id).toBe(swap.oldId);
        expect(swap.uniqueId).toMatch(/\S/);
        expect(swap.oldUniqueId).toMatch(/\S/);
        expect(swap.uniqueId).not.toBe(swap.oldUniqueId);
        expect(checks.some(check => check.frameId === swap.frameId && check.contextId === swap.oldId)).toBe(true);
      }
      clean.dom = await guest('window.surfaces()');
      clean.image = await vi.waitFor(async () => {
        const image = await native();
        expect(rgba(image, layout.left + layout.border + (afterPaint ? 4 : layout.x + 4),
          layout.top + layout.border + (afterPaint ? 4 : layout.y + 4)))
          .toEqual(previousColor);
        return image;
      }, { timeout: 3_000 });
    }, async adapter => {
      const capture = () => adapter.screenshot({ target: targetId, highlight: selected });
      const resetObservation = () =>
        guest('window.measurements = window.buttonReads = 0; window.writes = { active: [], peer: [] };');
      // Warm the connection before calibrating and reusing it with identical inputs.
      samePixels(PNG.sync.read(await adapter.screenshot({ target: targetId })), initial);
      await resetObservation();
      stage = 'control';
      const marked = PNG.sync.read(await capture());
      stage = 'idle';
      expect([marked.width, marked.height]).toEqual([layout.width, layout.height]);
      for (const x of [layout.x, layout.x + cell.width - 1]) {
        expect(rgba(marked, x, layout.y + 15)).not.toEqual(rgba(initial, x, layout.y + 15));
      }
      expect(painted, 'the control must mark the active child document').toBe(true);
      expect(await guest('window.writes.active.length')).toBeGreaterThan(0);
      expect(await guest('window.writes.peer')).toEqual([]);
      expect(await guest('window.buttonReads')).toBeGreaterThan(0);
      expect(checks.some(check => check.frameId && check.contextId !== undefined),
        'the control must include a confirmed frame execution context before paint').toBe(true);
      // Exercise the prior geometry confirmation as well as the last exchange.
      // Extra evaluations that never touched the frame do not define a boundary.
      const measured = checks.flatMap((check, index) =>
        check.measurements > (checks[index - 1]?.measurements ?? 0) ? [index + 1] : []);
      boundary = mode === 'switch before lookup' ? measured.at(-2) ?? 0 : checks.length;
      expect(boundary, 'measured frame exchanges ' + measured.join(',')).toBeGreaterThan(0);
      expect(await guest('window.surfaces()')).toEqual(original);
      await resetObservation();
      stage = 'changing';
      const result = await capture().then(() => 'returned an image', error => String(error));
      expect(clean.image, 'the document must change while the original request is pending').toBeDefined();
      expect.soft(result).toMatch(changed);
      expect.soft(result).not.toMatch(/超时|timed?\s*out/i);
      expect.soft(forwardedCaptures, 'must not photograph the replacement document for the old request').toBe(0);
      // Observe all three documents before any new request could remove a leaked overlay.
      expect.soft(await guest('window.writes.peer'), 'the other document must never receive even a temporary mark').toEqual([]);
      expect.soft(await guest('window.surfaces()')).toEqual(clean.dom);
      await vi.waitFor(async () => samePixels(await native(), clean.image!), { timeout: 3_000 });
      if (!reload) await guest(`(() => {
        const frame = document.querySelector('#sheet'), other = document.querySelector('#retired');
        frame.style.opacity = '1';
        frame.style.pointerEvents = 'auto';
        other.style.opacity = '0';
        other.style.pointerEvents = 'none';
      })()`);
      // The new invoice owns its decoration. Compare it intact, including any
      // translucent tint over the button where refreshOrder normally samples.
      const updated = afterPaint
        ? crop(clean.image!, layout.left + layout.border, layout.top + layout.border, layout.width, layout.height)
        : await refreshOrder(layout);
      samePixels(PNG.sync.read(await adapter.screenshot({ target: targetId })), updated);
    }, reuse ? {
      recycle: {
        targetId,
        observe(previous, current) {
          recycled.push({ id: current.id, oldId: previous.id, frameId: current.frameId,
            uniqueId: current.uniqueId, oldUniqueId: previous.uniqueId });
        },
      },
      async beforeRequest(command) {
        if (recycled.length && command.path.endsWith('/' + targetId) && command.method === 'Page.captureScreenshot') {
          forwardedCaptures++;
        }
      },
    } : undefined);
  }, 30_000);

  it('rejects guest shell pixels when a click reveals an already loaded full-size business frame in flight', async () => {
    const { x, y } = layouts[0];
    const invoice = sheet(layouts[0], 'Invoice 117', previousColor);
    expect(await guest(`(async () => {
      document.body.innerHTML = '<main><button style="width:190px;height:44px">Open invoice</button><output>Ledger</output></main>';
      const frame = document.createElement('iframe');
      frame.hidden = true;
      frame.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;border:0';
      await new Promise(resolve => {
        frame.onload = () => resolve();
        frame.srcdoc = ${JSON.stringify(invoice)};
        document.body.append(frame);
      });
      const before = frame.contentDocument;
      const button = document.querySelector('button');
      const events = [];
      frame.inspect = () => [events, frame.contentDocument === before, document.elementFromPoint(50, 20) === frame,
        frame.contentWindow.innerWidth, frame.contentWindow.innerHeight];
      button.addEventListener('click', event => {
        events.push(event.isTrusted);
        document.querySelector('main').hidden = true;
        frame.hidden = false;
      });
      return [document.elementFromPoint(50, 20) === button, before.querySelector('output').textContent];
    })()`)).toEqual([true, 'Invoice 117']);
    const original = await vi.waitFor(async () => {
      const image = await native();
      expect(rgba(image, x + 5, y + 5)).toEqual([84, 51, 24, 255]);
      return image;
    });
    const inspect = () => guest("document.querySelector('iframe').inspect()");
    const swapped = [[true], true, true, 780, 310];
    let switching = false;
    const shots: PNG[] = [];
    await withScreenshotTransport(session.workbenchUrl, async command => {
      if (switching && command.path.endsWith('/' + targetId) && command.method === 'Page.captureScreenshot') {
        shots.push(PNG.sync.read(Buffer.from(command.result.data!, 'base64')));
      }
    }, async adapter => {
      const capture = () => adapter.screenshot({ target: targetId });
      samePixels(PNG.sync.read(await capture()), original);
      switching = true;
      const result = await capture().then(() => 'returned an image', error => String(error));
      switching = false;
      expect(await inspect()).toEqual(swapped);
      expect(shots).toHaveLength(1);
      const updated = await native();
      samePixels(shots[0], updated);
      expect.soft(result).toMatch(changed);
      expect.soft(result).not.toMatch(/超时|timed?\s*out/i);
      samePixels(PNG.sync.read(await capture()), updated);
      expect(await inspect()).toEqual(swapped);
    }, {
      async beforeRequest(command) {
        if (!switching || shots.length || !command.path.endsWith('/' + targetId) || command.method !== 'Page.captureScreenshot') return;
        await pressGuest(50, 20);
        await vi.waitFor(async () => {
          expect(await inspect()).toEqual(swapped);
          expect(rgba(await native(), x + 5, y + 5)).toEqual(previousColor);
        }, { timeout: 3_000 });
      },
    });
    expect(await call('page.read_text', { targetId, locator: { css: 'output' } })).toEqual({ text: 'Invoice 117', truncated: false });
  }, 30_000);

  it('keeps ordinary webview and host viewport dimensions and pixels', async () => {
    await guest(`document.body.innerHTML = '<main style="background:#2b7145;height:130px">Order ledger</main>'`);
    const reference = await vi.waitFor(async () => {
      const img = await native();
      expect(rgba(img, 5, 100)).toEqual([43, 113, 69, 255]);
      return img;
    });
    samePixels(await viewport(), reference);
    const hostImage = await viewport(false, host);
    const hostReference = PNG.sync.read(await session.page.screenshot());
    samePixels(hostImage, hostReference);
  }, 30_000);
});
