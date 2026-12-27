import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';
import { withScreenshotTransport } from './helpers/screenshot-transport';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const selected = { role: 'button', name: 'Confirm', textExact: true };
const changed = /切换|失效|无法确认|更换|替换|变化|变更|已变|销毁|丢失|不一致|重新观察|stale|changed|replaced|detached|destroyed/i;
const green = [30, 175, 60, 255], red = [220, 25, 90, 255];
const orderA = `<!doctype html><title>Order</title>
  <style>
    body { margin:0; background:rgb(30,175,60) }
    button { position:absolute; left:80px; top:55px; width:110px; height:42px;
      padding:0; border:none; background:#fff9da; color:black }
  </style>
  <output>Order A17</output><button>Confirm</button>`;
const orderB = orderA.replace('A17', 'B42').replace('30,175,60', '220,25,90');
type Guest = HTMLElement & {
  executeJavaScript(source: string): Promise<unknown>;
  capturePage(): Promise<{ toDataURL(): string }>;
};
function rgba(image: PNG, x: number, y: number) {
  const index = 4 * (image.width * y + x);
  return [...image.data.subarray(index, index + 4)];
}
function samePixels(actual: PNG, expected: PNG) {
  expect([actual.width, actual.height]).toEqual([expected.width, expected.height]);
  expect(actual.data.equals(expected.data), 'every pixel must match the native capture').toBe(true);
}

function highlighted(image: PNG, reference: PNG, left = 80, top = 55) {
  expect([image.width, image.height]).toEqual([reference.width, reference.height]);
  const blue = (x: number, y: number) => {
    const [r, g, b] = rgba(image, x, y);
    return b > r + 50 && b > g + 40;
  };
  const offsets = [-2, -1, 0, 1, 2];
  for (const x of [left, left + 109]) expect(offsets.some(dx => blue(x + dx, top + 17))).toBe(true);
  for (const y of [top, top + 41]) expect(offsets.some(dy => blue(left + 60, y + dy))).toBe(true);
  // Preserve the entire heading and background outside the outline and its halo.
  let unrelated = 0;
  for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) {
    if (x >= left - 4 && x <= left + 113 && y >= top - 4 && y <= top + 45) continue;
    const offset = (y * image.width + x) * 4;
    if (image.data.readUInt32LE(offset) !== reference.data.readUInt32LE(offset)) unrelated++;
  }
  expect(unrelated, 'unexpected changes to the surrounding order').toBe(0);
  // A translucent highlight may tint the button. Its actual glyphs and fill
  // must remain distinguishable at their native positions beneath the tint.
  let ink = 0, fill = 0, obscured = 0;
  for (let y = top + 6; y <= top + 35; y++) for (let x = left + 6; x <= left + 103; x++) {
    const source = rgba(reference, x, y);
    const actual = rgba(image, x, y);
    if (source[1] < 45) ink++;
    if (source[1] === 249) fill++;
    if (actual[3] !== 255 || source.some((channel, i) => Math.abs(channel - actual[i]) > 64)) obscured++;
  }
  expect(ink).toBeGreaterThan(20);
  expect(fill).toBeGreaterThan(500);
  expect(obscured, 'button contents lost under the highlight').toBe(0);
}

// Observe even transient child-list and attribute changes in the document.
// Pure CSSOM changes and compositor-only decorations are outside this observer.
function track(doc: Document) {
  const writes: string[] = [];
  const observer = new MutationObserver(records => {
    for (const change of records) {
      for (const node of change.addedNodes) writes.push('added ' + node.nodeName);
      for (const node of change.removedNodes) writes.push('removed ' + node.nodeName);
      if (change.type === 'attributes') writes.push('changed ' + change.attributeName);
    }
  });
  observer.observe(doc, { childList: true, subtree: true, attributes: true });
  Reflect.set(doc, 'stopTracking', () => {
    observer.disconnect();
    return writes;
  });
}

describe.runIf(!!executablePath)('same URL and button across two ordinary order documents', () => {
  const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });

  it.each(['before capture', 'after capture'])('preserves order ownership on reload %s', async timing => {
    const { page } = session;
    const url = 'http://127.0.0.1/order';
    let current = orderA;
    await page.route(url, route => route.fulfill({ contentType: 'text/html', body: current }));
    onTestFinished(() => page.unroute(url));
    await page.goto(url);
    const targets = await session.call<{ type: string; id: string }[]>('app.list_targets');
    const entries = targets.filter(t => t.type === 'page');
    expect(entries).toHaveLength(1);
    const target = entries[0].id;
    const initial = await page.evaluate(() => document.documentElement.outerHTML);
    const native = async () => PNG.sync.read(await page.screenshot());
    const original = await native();
    expect(rgba(original, 5, 140)).toEqual(green);
    const heading = page.locator('output');
    expect(await heading.innerText()).toBe('Order A17');
    let pending = false;
    let replacement: PNG | undefined;
    let clean = '';
    const captures: PNG[] = [];
    async function reload() {
      pending = false;
      // The next order owns a visually identical decoration. Import its exact
      // DOM shape so a late cleanup cannot harmlessly miss a marker by accident.
      const decorated = await page.evaluate(() => {
        const root = document.documentElement.cloneNode(true) as Element;
        root.querySelector('output')!.textContent = 'Order B42';
        root.querySelector('style')!.textContent = root.querySelector('style')!.textContent!.replace('30,175,60', '220,25,90');
        return new XMLSerializer().serializeToString(root);
      });
      expect(await page.evaluate(() => document.documentElement.outerHTML)).not.toBe(initial);
      current = orderB;
      await page.reload();
      expect(page.url()).toBe(url);
      expect(await heading.innerText()).toBe('Order B42');
      clean = await page.evaluate(xml => {
        const copy = new DOMParser().parseFromString(xml, 'application/xhtml+xml').documentElement;
        if (copy.tagName.toLowerCase() !== 'html') throw Error('Could not preserve the decoration');
        document.replaceChild(document.importNode(copy, true), document.documentElement);
        return document.documentElement.outerHTML;
      }, decorated);
      const doc = await page.evaluateHandle(() => document);
      try { await page.evaluate(track, doc); } finally { await doc.dispose(); }
      replacement = await native();
      expect(rgba(replacement, 5, 140)).toEqual(red);
    }
    await withScreenshotTransport(session.workbenchUrl, async command => {
      if (command.method !== 'Page.captureScreenshot' || (!pending && !replacement)) return;
      captures.push(PNG.sync.read(Buffer.from(command.result.data!, 'base64')));
      if (pending && timing === 'after capture') await reload();
    }, async adapter => {
      const shot = () => adapter.screenshot({ target, highlight: selected });
      const marked = PNG.sync.read(await shot());
      highlighted(marked, original);
      expect(await page.evaluate(() => document.documentElement.outerHTML)).toBe(initial);
      samePixels(await native(), original);
      pending = true;
      const result = await shot().then(bytes => PNG.sync.read(bytes), error => String(error));
      expect(replacement, 'reload must finish during the original request').toBeDefined();
      expect(captures.length).toBeGreaterThan(0);
      samePixels(captures[0], timing === 'before capture' ? replacement! : marked);
      expect.soft(await page.evaluate(() => Reflect.get(document, 'stopTracking')())).toEqual([]);
      expect.soft(await page.evaluate(() => document.documentElement.outerHTML)).toBe(clean);
      if (typeof result === 'string') {
        expect(result).toMatch(changed);
        expect(result).not.toMatch(/超时|timed?\s*out/i);
      } else {
        // Only an already completed capture of A17 can be evidence of A17.
        expect(timing, 'the requested image actually contains B42').toBe('after capture');
        samePixels(result, marked);
      }
      samePixels(await native(), replacement!);
    }, {
      async beforeRequest({ method }) {
        if (pending && timing === 'before capture' && method === 'Page.captureScreenshot') await reload();
      },
    });
  }, 30_000);
});

describe.runIf(!!executablePath)('one order in a native webview', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const guest = (source: string) => session.page.locator('webview').evaluate((el, code) =>
    (el as Guest).executeJavaScript(code), source);

  function childViewport(page: PNG) {
    const image = new PNG({ width: 300, height: 170 });
    PNG.bitblt(page, image, 40, 20, image.width, image.height, 0, 0);
    return image;
  }

  async function nativeGuest() {
    const data = await session.page.locator('webview').evaluate(async el =>
      (await (el as Guest).capturePage()).toDataURL());
    return PNG.sync.read(Buffer.from(data.split(',')[1], 'base64'));
  }

  async function native() {
    return childViewport(await nativeGuest());
  }

  async function guestTarget() {
    await session.page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    const targets = await session.call<{ type: string; id: string }[]>('app.list_targets');
    const entries = targets.filter(t => t.type === 'webview');
    expect(entries).toHaveLength(1);
    return entries[0].id;
  }

  async function mountOrder() {
    const target = await guestTarget();
    await guest(`new Promise(resolve => {
      const panel = document.createElement('iframe');
      panel.style.cssText = 'position:absolute;left:40px;top:20px;border:0;width:300px;height:170px';
      panel.onload = () => resolve();
      panel.srcdoc = ${JSON.stringify(orderA)};
      document.body.replaceChildren(panel);
    })`);
    const original = await vi.waitFor(async () => {
      const image = await native();
      expect(rgba(image, 5, 140)).toEqual(green);
      return image;
    }, { timeout: 3000 });
    const label = () => guest("document.querySelector('iframe').contentDocument.querySelector('output').innerText");
    expect(await label()).toBe('Order A17');
    const dom = () => guest("document.querySelector('iframe').contentDocument.documentElement.outerHTML");
    const initial = await dom();
    return { target, original, label, dom, initial };
  }

  it.each([{ x: 165, y: 0 }, { x: 0, y: 92 }])(
    'rejects a top-level guest scroll by ($x, $y) during capture and recovers at the new position',
    async ({ x, y }) => {
      const target = await guestTarget();
      // Separate the two button positions completely. The red order label moves
      // with the page and witnesses which viewport the renderer actually captured.
      const sheet = orderA + `<style>
        body { width: 1200px; height: 600px }
        ::-webkit-scrollbar { display:none }
        button { left:${80 + x}px; top:${55 + y}px }
        output { position:absolute; left:${320 + x}px; top:${155 + y}px;
          padding:12px; background:rgb(220,25,90) }
      </style>`;
      onTestFinished(async () => {
        await guest('document.body.replaceChildren(); scrollTo(0, 0); delete window.orderView');
      });
      await guest(`(() => {
        document.body.innerHTML = ${JSON.stringify(sheet)};
        const doc = document, root = doc.documentElement, button = doc.querySelector('button');
        const url = location.href, width = innerWidth, height = innerHeight;
        window.orderView = () => {
          const rect = button.getBoundingClientRect();
          return [document === doc && document.documentElement === root && document.querySelector('button') === button,
            location.href === url, innerWidth === width && innerHeight === height, frames.length,
            scrollX, scrollY, rect.left, rect.top];
        };
      })()`);
      const dom = () => guest('document.documentElement.outerHTML');
      const initial = await dom();
      async function checkView(dx: number, dy: number) {
        expect(await guest('window.orderView()')).toEqual([true, true, true, 0, dx, dy, 80 + x - dx, 55 + y - dy]);
      }
      async function scroll(dx: number, dy: number) {
        await guest(`scrollTo(${dx}, ${dy})`);
        await checkView(dx, dy);
        return vi.waitFor(async () => {
          const image = await nativeGuest();
          expect(rgba(image, 325 + x - dx, 160 + y - dy)).toEqual(red);
          expect(rgba(image, 325 + dx, 160 + dy)).toEqual(green);
          return image;
        }, { timeout: 3000 });
      }
      const moved = await scroll(x, y);
      const original = await scroll(0, 0);
      let pending = false;
      let intercepted: { id: number; stream: string } | undefined;
      let received: PNG | undefined;
      await withScreenshotTransport(session.workbenchUrl, async command => {
        if (command.stream !== intercepted?.stream || command.id !== intercepted.id) return;
        received = PNG.sync.read(Buffer.from(command.result.data!, 'base64'));
      }, async adapter => {
        const shot = () => adapter.screenshot({ target, highlight: selected });
        highlighted(PNG.sync.read(await shot()), original, 80 + x, 55 + y);
        expect(await dom()).toBe(initial);
        pending = true;
        const result = await shot().finally(() => { pending = false; })
          .then(() => 'unexpected image', error => String(error));
        expect(received, 'the renderer must capture the scrolled guest during this request').toBeDefined();
        expect(rgba(received!, 325, 160)).toEqual(red);
        expect(rgba(received!, 325 + x, 160 + y)).toEqual(green);
        expect.soft(result).toMatch(changed);
        expect.soft(result).not.toMatch(/超时|timed?\s*out/i);
        await checkView(x, y);
        expect(await dom()).toBe(initial);
        await vi.waitFor(async () => samePixels(await nativeGuest(), moved), { timeout: 3000 });
        highlighted(PNG.sync.read(await shot()), moved);
        await checkView(x, y);
        expect(await dom()).toBe(initial);
        await vi.waitFor(async () => samePixels(await nativeGuest(), moved), { timeout: 3000 });
      }, {
        async beforeRequest({ path, method, stream, id }) {
          if (!pending || intercepted || !path.endsWith('/' + target) || method !== 'Page.captureScreenshot') return;
          intercepted = { stream, id };
          await checkView(0, 0);
          await vi.waitFor(async () => highlighted(await nativeGuest(), original, 80 + x, 55 + y), { timeout: 3000 });
          await scroll(x, y);
          expect(pending, 'the guest must scroll before the request settles').toBe(true);
        },
      });
    }, 30_000);

  it.each(['replaceChild', 'open/write/close'])('rejects a new order in the same child realm after %s', async mode => {
    const { target, original, label, dom, initial } = await mountOrder();
    let pending = false;
    let intercepted: { id: number; stream: string } | undefined;
    let marked: PNG, received: PNG | undefined, replacement: PNG | undefined, clean: unknown;
    await withScreenshotTransport(session.workbenchUrl, async command => {
      if (command.method !== 'Page.captureScreenshot' || !intercepted ||
          command.stream !== intercepted.stream || command.id !== intercepted.id) return;
      const image = PNG.sync.read(Buffer.from(command.result.data!, 'base64'));
      received = image.width === 300 && image.height === 170 ? image : childViewport(image);
    }, async adapter => {
      const shot = () => adapter.screenshot({ target, highlight: selected });
      marked = PNG.sync.read(await shot());
      highlighted(marked, original);
      expect(await dom()).toBe(initial);
      pending = true;
      const result = await shot().finally(() => { pending = false; })
        .then(bytes => 'image ' + rgba(PNG.sync.read(bytes), 5, 140), error => String(error));
      expect(replacement, 'B42 must replace the already decorated A17 before capture').toBeDefined();
      expect(received, 'the intercepted renderer must actually return the B42 pixels').toBeDefined();
      samePixels(received!, replacement!);
      expect.soft(result).toMatch(changed);
      expect.soft(result).not.toMatch(/超时|timed?\s*out/i);
      expect.soft(await guest("document.querySelector('iframe').contentDocument.stopTracking()")).toEqual([]);
      expect.soft(await dom()).toBe(clean);
      samePixels(await native(), replacement!);
      samePixels(PNG.sync.read(await adapter.screenshot({ target })), replacement!);
    }, {
      async beforeRequest({ path, method, stream, id }) {
        if (!pending || intercepted || !path.endsWith('/' + target) || method !== 'Page.captureScreenshot') return;
        intercepted = { stream, id };
        expect(await label()).toBe('Order A17');
        expect(await dom()).not.toBe(initial);
        await vi.waitFor(async () => highlighted(await native(), original), { timeout: 3000 });
        const evidence = await guest(`(() => {
          const frame = document.querySelector('iframe');
          const doc = frame.contentDocument, win = frame.contentWindow;
          // A WindowProxy can survive a navigation. A realm's intrinsic Object
          // and the actual Document give us two independent continuity checks.
          const intrinsic = win.Object, previous = doc.documentElement;
          const copy = previous.cloneNode(true);
          copy.querySelector('output').textContent = 'Order B42';
          const style = copy.querySelector('style');
          style.textContent = style.textContent.replace('30,175,60', '220,25,90');
          if (${JSON.stringify(mode)} === 'replaceChild') {
            doc.replaceChild(copy, previous);
          } else {
            // The HTML parser moves decorations after </body> into the body.
            // Restore those siblings explicitly, without replacing the parsed root.
            const source = copy.cloneNode(true);
            const extra = [...source.children].filter(node => !node.matches('head,body'));
            for (const node of extra) node.remove();
            win.Function('html', 'document.open(); document.write(html); document.close();')(
              '<!doctype html>' + source.outerHTML);
            doc.documentElement.append(...extra);
          }
          (${track.toString()})(doc);
          return [frame.contentWindow.Object === intrinsic, frame.contentDocument === doc,
            !previous.isConnected && doc.documentElement !== previous, doc.documentElement.isEqualNode(copy),
            win.innerWidth, win.innerHeight, doc.querySelector('button').innerText];
        })()`);
        expect(evidence).toEqual([true, true, true, true, 300, 170, 'Confirm']);
        expect(await label()).toBe('Order B42');
        clean = await dom();
        replacement = await vi.waitFor(async () => {
          const image = await native();
          expect(rgba(image, 5, 140)).toEqual(red);
          return image;
        }, { timeout: 3000 });
        // The replacement owns a copy of the decoration, including its button
        // fill and label. A cleanup aimed at the new root would visibly erase it.
        for (let y = 55; y <= 96; y++) {
          const start = 4 * (y * replacement.width + 80);
          const end = start + 4 * 110;
          expect(replacement.data.subarray(start, end).equals(marked.data.subarray(start, end))).toBe(true);
        }
        expect(pending, 'B42 must become visible before the original request settles').toBe(true);
      },
    });
  }, 30_000);

  it.each(['request', 'reply'])('rejects realm reuse while the first child %s is in transit', async timing => {
    const { target, original, label, dom, initial } = await mountOrder();
    const swaps: { frame: string; before: number; after: number; previous: string; current: string }[] = [];
    let stage: 'idle' | 'calibrate' | 'pending' = 'idle';
    let firstExchange: { frame: string; id: number; stream: string; method: string } | undefined;
    let requestId: number | undefined;
    let screenshotPending = false;
    let replacement: PNG | undefined, clean: unknown;
    let captures = 0;
    async function replace() {
      stage = 'idle';
      expect(requestId).toBeDefined();
      expect(screenshotPending, 'the adapter must already have requested the screenshot').toBe(true);
      expect(await dom(), 'A17 must still be unmarked at the intercepted exchange').toBe(initial);
      expect(await guest(`(async () => {
        const frame = document.querySelector('iframe');
        const old = frame.contentDocument;
        await new Promise(resolve => {
          frame.onload = () => resolve();
          frame.srcdoc = ${JSON.stringify(orderB)};
        });
        (${track.toString()})(frame.contentDocument);
        return old !== frame.contentDocument;
      })()`)).toBe(true);
      expect(await label()).toBe('Order B42');
      await vi.waitFor(() => expect(swaps).toHaveLength(1), { timeout: 3000 });
      expect(swaps[0]).toMatchObject({ frame: firstExchange!.frame, before: firstExchange!.id, after: firstExchange!.id });
      expect(swaps[0].current).toMatch(/\S/);
      expect(swaps[0].previous).toMatch(/\S/);
      expect(swaps[0].current).not.toBe(swaps[0].previous);
      clean = await dom();
      replacement = await vi.waitFor(async () => {
        const image = await native();
        expect(rgba(image, 5, 140)).toEqual(red);
        return image;
      }, { timeout: 3000 });
      expect(screenshotPending, 'B42 must be visible before the A17 request settles').toBe(true);
    }
    type Request = Parameters<Parameters<typeof withScreenshotTransport>[1]>[0];
    function matchesFirstExchange(command: Omit<Request, 'result'>) {
      return command.path.endsWith('/' + target) && command.frameId === firstExchange?.frame &&
        command.contextId === firstExchange?.id && command.stream === firstExchange?.stream && command.method === firstExchange?.method;
    }
    await withScreenshotTransport(session.workbenchUrl, async command => {
      const { method, path, stream, contextId, frameId } = command;
      if (!path.endsWith('/' + target)) return;
      // Calibrate a reproducible point in the CDP exchange on an unmarked A17.
      // This establishes transport timing only. It cannot identify the instant
      // at which the adapter internally binds a document.
      if (stage === 'calibrate' && !firstExchange && frameId && frameId !== target && contextId !== undefined) {
        expect(await dom()).toBe(initial);
        firstExchange = { frame: frameId, id: contextId, stream, method };
      }
      if (stage === 'pending' && timing === 'reply' && command.id === requestId && matchesFirstExchange(command)) await replace();
    }, async adapter => {
      const shot = () => adapter.screenshot({ target, highlight: selected });
      samePixels(PNG.sync.read(await adapter.screenshot({ target })), original);
      stage = 'calibrate';
      const marked = PNG.sync.read(await shot());
      stage = 'idle';
      highlighted(marked, original);
      expect(firstExchange).toBeDefined();
      expect(await dom()).toBe(initial);
      stage = 'pending';
      screenshotPending = true;
      const result = await shot().finally(() => { screenshotPending = false; })
        .then(bytes => 'image ' + rgba(PNG.sync.read(bytes), 5, 140), error => String(error));
      expect(replacement, 'realm reuse must occur during the A17 screenshot request').toBeDefined();
      expect.soft(result).toMatch(changed);
      expect.soft(result).not.toMatch(/超时|timed?\s*out/i);
      expect.soft(captures, 'must not capture B42 for A17').toBe(0);
      expect.soft(await guest("document.querySelector('iframe').contentDocument.stopTracking()")).toEqual([]);
      expect.soft(await dom()).toBe(clean);
      samePixels(await native(), replacement!);
      samePixels(PNG.sync.read(await adapter.screenshot({ target })), replacement!);
    }, {
      recycle: {
        targetId: target,
        observe(previous, current) {
          swaps.push({ frame: current.frameId, before: previous.id, after: current.id,
            previous: previous.uniqueId, current: current.uniqueId });
        },
      },
      async beforeRequest(command) {
        if (stage === 'pending' && requestId === undefined && matchesFirstExchange(command)) {
          requestId = command.id;
          if (timing === 'request') await replace();
        }
        if (replacement && command.path.endsWith('/' + target) && command.method === 'Page.captureScreenshot') captures++;
      },
    });
  }, 30_000);
});
