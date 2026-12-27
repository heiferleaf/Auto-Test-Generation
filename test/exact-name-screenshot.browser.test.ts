import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { describe, expect, it, onTestFinished } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const clip = { x: 24, y: 160, width: 500, height: 160 };
const url = 'http://orders.test/';
const scopes = ['主页面', '同源子页'] as const;
type Scope = typeof scopes[number];

function form(scope: Scope, labelled: boolean, stamp: number) {
  const host = scope === '主页面';
  const button = (id: string) => labelled
    ? `<button id="${id}" aria-label="提交 ${id}">提交</button>`
    : `<button id="${id}">提交 ${id}</button>`;
  return `<!doctype html><meta charset="utf-8"><title>${scope}</title>
    <style>
      body { margin:0; background:${host ? '#f6f6ee' : '#def6da'} }
      button { position:absolute; top:52px; width:140px; height:48px; border:0; background:#ebbc83; color:black }
      #A { left:${host ? 40 : 280}px } #B { left:${host ? 280 : 40}px }
    </style>
    <div style="width:15px;height:15px;background:rgb(${stamp},40,${host ? 70 : 120})"></div>
    ${button('A')}${button('B')}<output></output>
    <script>
      for (const type of ['pointerdown', 'click']) {
        document.addEventListener(type, e => document.querySelector('output').append(type + e.target.id), true)
      }
    </script>
    ${host ? `<iframe src="/child" style="position:absolute;border:0;left:${clip.x}px;top:${clip.y}px;width:${clip.width}px;height:${clip.height}px"></iframe>` : ''}`;
}

type Rect = { x: number; y: number; width: number; height: number };
const identityConflict = new Set([
  'LOCATOR_NOT_FOUND', 'LOCATOR_MISMATCH', 'LOCATOR_CONFLICT',
  '定位冲突', '定位线索冲突', '定位器不匹配', '未找到匹配对象', '未找到匹配元素',
]);

function verifyPixels(image: PNG, native: PNG, marked?: Rect) {
  expect([image.width, image.height]).toEqual([native.width, native.height]);
  if (!marked) {
    expect(image.data.equals(native.data), '定位线索冲突时，整张截图应与现场原图一致').toBe(true);
    return;
  }
  const { x, y, width, height } = marked;
  const right = x + width - 1, bottom = y + height - 1;
  const visibleStroke = (px: number, py: number) => {
    const i = 4 * (py * image.width + px);
    // 现场背景不透明，最终合成图直接显示描边。透明或半透明像素不能假定下方仍有现场图。
    return image.data[i + 3] === 255 &&
      image.data.subarray(i, i + 3).some((value, c) => Math.abs(value - native.data[i + c]) > 64);
  };
  // 允许圆角和描边偏移。四条直边必须逐像素连续，颜色不限。
  const offsets = [-2, -1, 0, 1, 2];
  function continuous(length: number, onEdge: (position: number, offset: number) => boolean) {
    return offsets.some(d => {
      for (let p = 6; p < length - 6; p++) if (!onEdge(p, d)) return false;
      return true;
    });
  }
  for (const edge of [x, right]) expect(continuous(height, (p, d) => visibleStroke(edge + d, y + p))).toBe(true);
  for (const edge of [y, bottom]) expect(continuous(width, (p, d) => visibleStroke(x + p, edge + d))).toBe(true);

  // 允许轻微半透明着色，原按钮的文字和底色都必须保留。
  let ink = 0, fill = 0, obscured = 0;
  for (let py = y + 6; py <= bottom - 6; py++) for (let px = x + 6; px <= right - 6; px++) {
    const i = 4 * (py * image.width + px);
    const source = native.data.subarray(i, i + 3);
    if (source.every(value => value < 70)) ink++;
    if (source[0] === 235 && source[1] === 188 && source[2] === 131) fill++;
    if (image.data[i + 3] !== 255 || source.some((value, c) => Math.abs(value - image.data[i + c]) > 64)) obscured++;
  }
  expect(ink).toBeGreaterThan(20);
  expect(fill).toBeGreaterThan(500);
  expect(obscured, '不能覆盖框内文字和底色').toBe(0);
  let outside = 0;
  for (let py = 0; py < image.height; py++) for (let px = 0; px < image.width; px++) {
    if (px >= x - 4 && px <= right + 4 && py >= y - 4 && py <= bottom + 4) continue;
    const i = 4 * (py * image.width + px);
    if (image.data.readUInt32LE(i) !== native.data.readUInt32LE(i)) outside++;
  }
  expect(outside, '不能同时标出相邻按钮、另一个文档或整个区域').toBe(0);
}

describe.runIf(!!executablePath && process.env.GENERIC_OBSERVATION_LIVE === '1')('公开 page.screenshot 核对 CSS 和精确名称、部分名称及角色', () => {
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const conditions = [
    { label: '精确名称为「提交 B」', query: { name: '提交 B', textExact: true }, consistent: true },
    { label: '精确名称为「提交 A」', query: { name: '提交 A', textExact: true }, consistent: false },
    { label: '精确名称为「提交」', query: { name: '提交', textExact: true }, consistent: false },
    { label: '部分名称为「交 B」', query: { name: '交 B', textExact: false }, consistent: true },
    { label: '部分名称为「交 A」', query: { name: '交 A', textExact: false }, consistent: false },
    { label: '角色为按钮', query: { role: 'button' }, consistent: true },
    { label: '角色为链接', query: { role: 'link' }, consistent: false },
  ];
  const cases = scopes.flatMap(scope => [false, true].flatMap(labelled =>
    conditions.map(condition => ({ scope, labelled, ...condition })),
  )).map((sample, index) => ({ ...sample, stamp: 40 + index * 7 }));

  it.each(cases)('$scope，aria-label=$labelled，CSS 仅命中提交 B，$label', async ({ scope, labelled, query, consistent, stamp }) => {
    const { page, client, call } = session;
    const child = scope === '同源子页';
    await page.route(url + '**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: form(route.request().url() === url + 'child' ? '同源子页' : '主页面', labelled, stamp),
    }));
    onTestFinished(() => page.unroute(url + '**'));
    await page.goto(url);
    const root = child ? page.frameLocator('iframe') : page;
    const css = '#B';
    expect(await root.locator(css).count()).toBe(1);
    expect(await root.getByRole('button', { name: '提交 B', exact: true }).getAttribute('id')).toBe('B');
    expect(await root.getByRole('button', { name: '提交 A', exact: true }).getAttribute('id')).toBe('A');
    const bounds = await root.locator(css).evaluate(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x, y, width, height };
    });
    expect(bounds).toEqual({ x: child ? 40 : 280, y: 52, width: 140, height: 48 });
    const targets = await call<{ id: string; title: string }[]>('app.list_targets');
    const matches = targets.filter(t => t.title === scope);
    expect(matches).toHaveLength(1);
    const capturePage = async () => PNG.sync.read(await page.screenshot({ fullPage: true }));
    const whole = await capturePage();
    const before = child ? PNG.sync.read(await page.screenshot({ clip })) : whole;
    const mark = 4 * (6 * before.width + 6);
    expect([...before.data.subarray(mark, mark + 4)]).toEqual([stamp, 40, child ? 120 : 70, 255]);
    const args = { targetId: matches[0].id, highlight: { css, ...query } };
    const result = await client.callTool({ name: 'page.screenshot', arguments: args });
    const after = await capturePage();
    expect([after.width, after.height]).toEqual([whole.width, whole.height]);
    expect(after.data.equals(whole.data), '取图后主页面、子页都不能遗留高亮').toBe(true);
    for (const frame of page.frames()) expect(await frame.locator('output').innerText()).toBe('');
    const text = (result.content as { type: string; text?: string }[]).find(block => block.type === 'text')?.text;
    expect(text).toBeTruthy();
    if (result.isError) {
      // 仅接受单条、完整的定位拒绝。混合超时、否定句或其他故障时，即使包含定位错误码也不算通过。
      expect(consistent, text).toBe(false);
      expect(result.content).toHaveLength(1);
      const reason = text!.trim();
      const specific = query.role ? ['角色不匹配', '角色不一致'] : ['名称不匹配', '名称不一致'];
      expect(identityConflict.has(reason) || specific.includes(reason), reason).toBe(true);
      expect(JSON.stringify(result)).not.toMatch(/pngBase64|image\/png|iVBORw0KGgo/);
    } else {
      const { pngBase64 } = JSON.parse(text!) as { pngBase64: string };
      verifyPixels(PNG.sync.read(Buffer.from(pngBase64, 'base64')), before, consistent ? bounds : undefined);
    }
  }, 30_000);
});
