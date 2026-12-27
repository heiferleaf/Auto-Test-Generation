import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';
import { replyText } from './helpers/read-text-failure';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const host = 'http://127.0.0.1/preview';
const child = 'http://127.0.0.2/card';
const clip = { x: 80, y: 60, width: 320, height: 200 };
const preview = `<!doctype html><style>
  body { margin:0; background:#531124 }
  #panel { position:absolute; left:80px; top:60px; width:320px; height:200px }
  #panel div, iframe { width:100%; height:100% }
  iframe { display:block; border:none }
  #panel #layer { position:absolute; left:50%; top:12px; width:120px; height:32px;
    pointer-events:none; transform:translateX(-50%) }
  #toolbar { background:#d44040; box-shadow:0 0 6px black; opacity:0 }
  #panel #empty { height:0 }
</style>
<div id="panel">
  <div><div><div><iframe src="${child}"></iframe></div></div></div>
  <div id="layer"><div id="toolbar">Tools</div></div>
  <div id="empty"></div>
</div>`;
const card = `<!doctype html><style>
  body { margin:0; background:#fbeb93 }
  button { position:absolute; top:80px; left:48px; width:88px; height:40px;
    appearance:none; background:#1baf4d; border:none }
  button + button { left:184px }
</style><button aria-label="Cancel"></button><button aria-label="Accept"></button>`;

function visibility() {
  const frame = document.querySelector('iframe')!;
  const panel = document.querySelector('#panel')!;
  return new Promise(resolve => {
    const observer = new IntersectionObserver(entries => {
      observer.disconnect();
      resolve(Object.fromEntries(entries.map(entry => {
        const { x, y, width, height } = entry.boundingClientRect;
        return [entry.target === frame ? 'frame' : 'panel', {
          x, y, width, height, ratio: entry.intersectionRatio, visible: Reflect.get(entry, 'isVisible'),
        }];
      })));
    }, { trackVisibility: true, delay: 100 } as IntersectionObserverInit);
    observer.observe(frame);
    observer.observe(panel);
  });
}

// Independent of the host capture and the product's locator. Both controls are solid rectangles.
const plain = new PNG({ width: clip.width, height: clip.height });
for (let y = 0; y < clip.height; y++) for (let x = 0; x < clip.width; x++) {
  const button = y >= 80 && y < 120 && ((x >= 48 && x < 136) || (x >= 184 && x < 272));
  plain.data.writeUInt32BE(button ? 0x1baf4dff : 0xfbeb93ff, (y * clip.width + x) * 4);
}

function expectHighlight(image: PNG) {
  function edge(x: number, y: number, dx: number, dy: number, length: number) {
    // Pick one normal offset for the entire straight segment between the rounded corners.
    expect([-2, -1, 0, 1, 2].some(step => {
      for (let i = 0; i < length; i++) {
        const px = x + dx * i + dy * step;
        const py = y + dy * i + dx * step;
        const offset = (py * image.width + px) * 4;
        const [r, g, b, a] = image.data.subarray(offset, offset + 4);
        if (a !== 255 || b <= r + 50 || b <= g + 40) return false;
      }
      return true;
    }), `continuous Accept edge from ${x},${y}`).toBe(true);
  }
  for (const x of [184, 271]) edge(x, 88, 0, 1, 24);
  for (const y of [80, 119]) edge(192, y, 1, 0, 72);
  let mismatches = 0;
  for (let y = 0; y < clip.height; y++) for (let x = 0; x < clip.width; x++) {
    const inside = x >= 190 && x < 266 && y >= 86 && y < 114;
    const outside = x < 179 || x >= 277 || y < 75 || y >= 125;
    const i = (y * clip.width + x) * 4;
    if (image.data[i + 3] !== 255) mismatches++;
    if (!inside && !outside) continue;
    for (let k = i; k < i + 3; k++) {
      if (Math.abs(image.data[k] - plain.data[k]) > (inside ? 64 : 0)) mismatches++;
    }
  }
  expect(mismatches, 'keep Accept visible under the tint and leave Cancel and the rest untouched').toBe(0);
}

describe.runIf(!!executablePath)('a transparent toolbar over a cross-site card', () => {
  const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  let targetId: string;

  let serving: Promise<void> | undefined;
  async function serve() {
    const { page } = session;
    await page.context().setOffline(true);
    await page.context().route('**/*', route => {
      const url = route.request().url();
      if (url !== host && url !== child) return route.abort();
      return route.fulfill({ contentType: 'text/html', body: url === host ? preview : card });
    });
  }

  async function pixels() {
    return PNG.sync.read(await session.page.screenshot({ clip })).data;
  }

  beforeEach(async () => {
    await (serving ??= serve());
    const { page } = session;
    await page.goto(host);
    const cdp = await page.context().newCDPSession(page);
    try {
      const { targetInfos } = await cdp.send('Target.getTargets');
      expect(targetInfos.filter(t => t.type === 'iframe' && t.url === child)).toHaveLength(1);
    } finally { await cdp.detach(); }
    const targets = await session.call<{ id: string; type: string }[]>('app.list_targets');
    const children = targets.filter(t => t.type === 'webview');
    expect(children).toHaveLength(1);
    targetId = children[0].id;
    await vi.waitFor(async () => expect((await pixels()).equals(plain.data)).toBe(true), { timeout: 3_000 });
  }, 30_000);

  async function expectStablePixels(expected: Buffer, label: string, timeout: number) {
    await vi.waitFor(async () => {
      expect((await pixels()).equals(expected), label).toBe(true);
      await session.page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
      expect((await pixels()).equals(expected), label).toBe(true);
    }, { timeout });
  }

  async function capture(marked: boolean, expectedHost?: Buffer) {
    expect(await session.page.evaluate(visibility)).toEqual({
      frame: { ...clip, ratio: 1, visible: false },
      panel: { ...clip, ratio: 1, visible: true },
    });
    const finish = await session.page.evaluateHandle(() => {
      const changes: string[] = [];
      const observer = new MutationObserver(records => changes.push(...records.map(record => record.type)));
      observer.observe(document, { attributes: true, characterData: true, childList: true, subtree: true });
      return () => { observer.disconnect(); return changes; };
    });
    try {
      if (expectedHost) await expectStablePixels(expectedHost, 'exact host overlay before capture', 3_000);
      const highlight = { role: 'button', name: 'Accept', textExact: true };
      return await session.client.callTool({
        name: 'page.screenshot', arguments: { targetId, ...(marked && { highlight }) },
      });
    } finally {
      try { expect(await finish.evaluate(stop => stop()), 'host mutations during capture').toEqual([]); }
      finally { await finish.dispose(); }
    }
  }

  it.each([false, true])('captures only the card with highlight=%s', async marked => {
    const reply = await capture(marked);
    const text = replyText(reply);
    expect(reply.isError, text).toBeFalsy();
    const image = PNG.sync.read(Buffer.from(JSON.parse(text).pngBase64, 'base64'));
    expect([image.width, image.height]).toEqual([clip.width, clip.height]);
    if (marked) expectHighlight(image);
    else expect(image.data.equals(plain.data)).toBe(true);
    await vi.waitFor(async () => expect((await pixels()).equals(plain.data), 'original pixels restored').toBe(true));
  }, 30_000);

  async function rejectPainted(marked: boolean, expectedHost?: Buffer) {
    const painted = expectedHost ?? await pixels();
    const index = painted.findIndex((value, i) => value !== plain.data[i]);
    expect(index, 'the host must actually paint over the card').toBeGreaterThanOrEqual(0);
    const point = { x: clip.x + (index >> 2) % clip.width, y: clip.y + Math.floor(index / (clip.width * 4)) };
    expect(await session.page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, point)).toBe('IFRAME');
    const reply = await capture(marked, expectedHost);
    // The host compositor can still show the child highlight for one frame after cleanup.
    if (marked) await expectStablePixels(painted, 'host pixels preserved', 1_000);
    else expect((await pixels()).equals(painted), 'host pixels preserved').toBe(true);
    if (!reply.isError) {
      const image = PNG.sync.read(Buffer.from(JSON.parse(replyText(reply)).pngBase64, 'base64'));
      throw new Error(`Expected rejection, received ${image.width}×${image.height} PNG, matches obstructed host: ${image.data.equals(painted)}`);
    }
    expect(reply.isError).toBe(true);
    const reason = replyText(reply);
    const uncertain = /(?:无法|不能|未能)(?:确认|核实|核对|验证|证明)/;
    const visible = /可见|透明度|绘制|浮层|合成/;
    expect(/遮挡|隐藏|覆盖|不可见|blocked|covered|occluded|hidden|visibility (?:unverified|unknown)|cannot verify visibility/i.test(reason)
      || (uncertain.test(reason) && visible.test(reason)), reason).toBe(true);
    expect(JSON.stringify(reply)).not.toMatch(/pngBase64|iVBORw0KGgo|image\/png/);
  }

  it.each([
    ['partial overlay', '#layer { background:#a00 }'],
    ['shadow alone', '#layer { box-shadow:0 8px 0 #a00 }'],
    ['one pseudo-element pixel', '#layer::after { content:""; position:absolute; inset:0; width:1px; height:1px; background:red }'],
    ['translucent toolbar', '#toolbar { opacity:.3 }'],
  ])('rejects click-through pixels from %s', async (_, content) => {
    await session.page.addStyleTag({ content });
    await rejectPainted(false);
  }, 30_000);

  it.each([
    ['non-breaking spaces', '\u00a0', 'normal'],
    ['preserved ordinary spaces', ' ', 'pre'],
  ])('rejects a visible strike through %s', async (_, space, whiteSpace) => {
    await session.page.evaluate(({ space, whiteSpace }) => {
      const layer = document.querySelector<HTMLElement>('#layer')!;
      layer.style.cssText = 'left:228px; top:84px; width:80px; font:16px/32px monospace; text-decoration:line-through solid red 5px';
      layer.style.whiteSpace = whiteSpace;
      layer.replaceChildren(space.repeat(6));
    }, { space, whiteSpace });
    // The exact baseline depends on the font. Require a solid red run inside Accept.
    const red = Buffer.alloc(24 * 4, Buffer.from([255, 0, 0, 255]));
    const painted = await vi.waitFor(async () => {
      const data = await pixels();
      for (let y = 84; y < 116; y++) {
        const offset = (y * clip.width + 190) * 4;
        if (data.subarray(offset, offset + red.length).equals(red)) return data;
      }
      throw new Error('Missing red strike through the whitespace over Accept');
    }, { timeout: 3_000 });
    await rejectPainted(false, painted);
  }, 30_000);

  it.each(['closed shadow root', 'CSS replacement image'])('rejects pixels over Accept from a %s', async kind => {
    await session.page.addStyleTag({ content: '#panel #layer { left:228px; top:90px; width:60px; height:20px }' });
    if (kind === 'closed shadow root') {
      await session.page.evaluate(() => {
        const root = document.querySelector('#layer')!.attachShadow({ mode: 'closed' });
        const mark = document.createElement('div');
        mark.style.cssText = 'position:absolute; inset:0; background:#a00';
        // Keep the original, invisible toolbar in layout so only the shadow paint changes.
        root.append(document.createElement('slot'), mark);
      });
    } else {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="60" height="20"><rect width="60" height="20" fill="#a00"/></svg>';
      await session.page.addStyleTag({ content: `#layer { content:url("data:image/svg+xml,${encodeURIComponent(svg)}") }` });
    }
    const expected = Buffer.from(plain.data);
    for (let y = 90; y < 110; y++) for (let x = 198; x < 258; x++) {
      expected.writeUInt32BE(0xaa0000ff, (y * clip.width + x) * 4);
    }
    await rejectPainted(false, expected);
  }, 30_000);

  it('rejects a highlighted capture when a transparent canvas paints a small mark', async () => {
    await session.page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 120;
      canvas.height = 32;
      canvas.style.cssText = 'position:absolute; inset:0';
      document.querySelector('#layer')!.append(canvas);
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      const context = canvas.getContext('2d', { willReadFrequently: true })!;
      context.fillStyle = '#000';
      context.fillRect(18, 7, 3, 2);
    });
    // The centered toolbar starts at (100, 12) in the card's coordinate system.
    const expected = Buffer.from(plain.data);
    for (let y = 19; y < 21; y++) for (let x = 118; x < 121; x++) {
      expected.writeUInt32BE(0x000000ff, (y * clip.width + x) * 4);
    }
    await rejectPainted(true, expected);
  }, 30_000);
});
