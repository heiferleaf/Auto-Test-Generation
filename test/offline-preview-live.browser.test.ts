import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import { orderStyle, outlinedOrders, useOrderSession } from './helpers/independent-order-session';
import { temporaryReports } from './helpers/temporary-reports';

const electron = process.env.ATG_RENDERED_TEXT_ELECTRON ?? process.env.INDEPENDENT_ORDER_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const chrome = [process.env.INDEPENDENT_CHROME_EXE, process.env.ATG_CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(path => path && existsSync(path));
const submit = (id: string, css: string) => ({
  id, type: 'click', source: 'agent', locator: { css, role: 'button', name: '确认订单', textExact: true },
});
const script = {
  schema: 'electron-auto-test/step/v2', app: { name: '订单' },
  steps: [{
    id: 'batch', type: 'wait', source: 'agent', control: { kind: 'sequence', name: '两笔订单' },
    children: [submit('right', '#live'), submit('left', '#old')],
  }],
};

async function expectPicture(page: Page, id: string, saved: string) {
  const node = page.locator('[data-cfg-node="' + id + '"]');
  await node.click();
  expect(await node.getAttribute('data-cfg-selected')).toBe('true');
  const image = page.locator('[data-stage] img');
  await image.waitFor({ state: 'visible' });
  const shown = await image.evaluate(async el => {
    const img = el as HTMLImageElement;
    await img.decode();
    const rect = img.getBoundingClientRect();
    return {
      src: img.currentSrc, size: [img.naturalWidth, img.naturalHeight],
      visible: img.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
      x: Math.floor(rect.left + rect.width / 2), y: Math.floor(rect.top + rect.height / 2),
    };
  });
  expect(shown.src).toBe(saved);
  expect(shown.size).toEqual([640, 360]);
  expect(shown.visible).toBe(true);
  expect(await page.locator('[data-stage] [data-highlight]').count()).toBe(0);
  // Check the composited viewport too. A decoded image can be clipped or hidden behind another panel.
  const screen = PNG.sync.read(await page.screenshot({ animations: 'disabled' }));
  expect(shown.x >= 0 && shown.x < screen.width && shown.y >= 0 && shown.y < screen.height).toBe(true);
  const offset = 4 * (shown.y * screen.width + shown.x);
  expect([...screen.data.subarray(offset, offset + 4)]).toEqual([36, 177, 124, 255]);
}

async function expectReadOnly(page: Page) {
  const actions = await page.locator('[data-action]').evaluateAll(nodes => nodes.map(el => el.getAttribute('data-action')));
  expect(actions.filter(action => /run|^try|trial|record|pick|connect|capture|screenshot|edit|insert|remove/.test(action!))).toEqual([]);
  expect(await page.locator('[data-edit-field], [data-target-select], [contenteditable="true"]').count()).toBe(0);
}

describe.runIf(!!electron || process.env.GENERIC_OBSERVATION_LIVE === '1')('UC-07 从实际执行到离线查看', () => {
  const directory = temporaryReports();
  const session = useOrderSession(electron ? { executablePath: electron, fixture } : undefined);
  const { call } = session;

  it('断开后独立浏览器按步骤显示已保存的两张配图，选组清图，刷新仍读同稿', async () => {
    await session.page.setContent(`<!doctype html><title>订单</title>${orderStyle}
      <style>body { background:#24b17c } button { border:0; background:white; outline:none }</style>
      <button id="old">确认订单</button><button id="live">确认订单</button>
      <output>待处理</output>
      <script>document.addEventListener('click', e => {
        document.querySelector('output').append(' ' + e.target.id + '/' + e.isTrusted)
      })</script>`);
    const targets = await call<{ id: string; title: string }[]>('app.list_targets');
    const orders = targets.filter(t => t.title === '订单');
    expect(orders).toHaveLength(1);
    const read = { targetId: orders[0].id, locator: { css: 'output' } };
    const receipt = () => call('page.read_text', read);
    expect(await receipt()).toEqual({ text: '待处理', truncated: false });
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const run = await call<{ runId: string }>('actions.execute_steps', { script, includeProgress: true });
    expect(run).toMatchObject({ ok: true, runId: expect.stringMatching(/\S/), progress: { right: 'pass', left: 'pass' } });
    const result = '待处理 live/true old/true';
    expect(await receipt()).toEqual({ text: result, truncated: false });
    const path = join(directory, '两笔订单 配图.json');
    expect(await call('script.export', { runId: run.runId, path })).toEqual({
      runId: run.runId, path, capturedStepIds: ['right', 'left'],
      missingStepIds: [], notRunStepIds: [], noTargetStepIds: [],
    });
    const file = JSON.parse(await readFile(path, 'utf8'));
    const { shots, ...saved } = file;
    expect(saved).toStrictEqual(script);
    expect(Object.keys(shots).sort()).toEqual(['left', 'right']);
    expect(outlinedOrders(shots.right.split(',')[1])).toEqual(['live']);
    expect(outlinedOrders(shots.left.split(',')[1])).toEqual(['old']);
    await call('app.disconnect');
    const expectDisconnected = async () => {
      // The original fixture is still observable independently. The same MCP read must now fail.
      expect(await session.page.locator('output').innerText()).toBe(result);
      expect((await session.client.callTool({ name: 'page.read_text', arguments: read })).isError).toBe(true);
    };
    await expectDisconnected();
    expect(await call('script.import', { path })).toStrictEqual(file);
    const { url } = await call<{ url: string }>('script.preview', { path });
    const address = new URL(url);
    expect(address.protocol).toBe('http:');
    expect(['localhost', '127.0.0.1', '[::1]']).toContain(address.hostname);
    expect(address.port).toBe(new URL(session.workbenchUrl).port);
    expect(address.hash).toMatch(/^#[a-zA-Z0-9_-]+$/);
    const data = new URL('/preview/' + address.hash.slice(1), address).href;

    // This browser is outside the target's CDP session and uses the actual served HTML, JS and CSS.
    const browser = await chromium.launch({ executablePath: chrome, headless: true });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
      page.setDefaultTimeout(5000);
      const sockets: string[] = [], requests: string[] = [], errors: string[] = [];
      page.on('websocket', ws => sockets.push(ws.url()));
      page.on('pageerror', error => errors.push(error.message));
      page.on('request', request => {
        if (['fetch', 'xhr'].includes(request.resourceType()) && /^https?:/.test(request.url())) {
          requests.push(request.method() + ' ' + request.url());
        }
      });
      for (const refresh of [false, true]) {
        const [snapshot] = await Promise.all([page.waitForResponse(data), refresh ? page.reload() : page.goto(url)]);
        expect(snapshot.status()).toBe(200);
        expect(await snapshot.json()).toStrictEqual(file);
        expect(page.url()).toBe(url);
        await expectPicture(page, 'right', shots.right);
        await expectReadOnly(page);
        await expectPicture(page, 'left', shots.left);
        const group = page.locator('[data-cfg-node="batch"]');
        await group.getByText('两笔订单').click();
        expect(await group.getAttribute('data-cfg-selected')).toBe('true');
        const stage = page.locator('[data-stage]');
        expect(await stage.locator('img, [data-highlight]').count()).toBe(0);
        expect(await stage.innerText()).toMatch(/不适用|无需|没有.*(对象|元素)|无.*(对象|元素)/);
        await expectReadOnly(page);
      }
      expect(requests).toEqual(['GET ' + data, 'GET ' + data]);
      expect(sockets).toEqual([]);
      expect(errors).toEqual([]);
      await expectDisconnected();
    } finally { await browser.close(); }
  }, 45_000);
});
