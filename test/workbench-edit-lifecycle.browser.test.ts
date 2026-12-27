import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { orderStyle, useOrderSession } from './helpers/independent-order-session';
import { launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport, contractReports } from './helpers/independent-ui-contract';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const click = (id: string, name: string): Step => ({
  id, type: 'click', source: 'agent', locator: { role: 'button', name, textExact: true },
});

type Scene = '原稿' | '改稿' | '导入' | '重放';
function checkFrame(url: string, scene: Scene, id: string) {
  expect(url).toMatch(/^data:image\/png;base64,/);
  const png = PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'));
  const pixel = (x: number, y: number) => 4 * (y * png.width + x);
  function blue(x: number, y: number) {
    const i = pixel(x, y);
    const [r, g, b] = png.data.subarray(i, i + 3);
    return b > r + 50 && b > g + 40;
  }
  // 每张动作图只框对应按钮。整页等待若有图，不应框四个按钮中的任何一个。
  for (const x of [40, 300]) for (const y of [60, 125]) {
    const selected = y === 60 ? id === 'delivery' && x === (scene === '原稿' ? 40 : 300)
      : id === (x === 40 ? 'wrap' : 'submit');
    for (const t of [0.25, 0.5, 0.75]) for (const edge of [0, 1]) {
      const offsets = [-2, -1, 0, 1, 2];
      expect(offsets.some(d => blue(x + t * 120, y + edge * 40 + d))).toBe(selected);
      expect(offsets.some(d => blue(x + edge * 120 + d, y + t * 40))).toBe(selected);
    }
    expect(blue(x + 8, y + 8)).toBe(false);
  }
  // 只有调序后的实际回放在点击配送前已包装，补拍时仍然待选。
  for (const x of [10, 14, 18]) for (const y of [10, 18, 25, 37]) {
    expect(png.data.readUInt32BE(pixel(x, y))).toBe(scene === '重放' && id === 'delivery' ? 0x33cc99ff : 0xccccccff);
  }
}

describe.runIf(!!executablePath)('UC-07/08 在工作台改稿、导出并重新载入', () => {
  const session = useOrderSession({ executablePath: executablePath!, fixture });

  it('改配送方式，先包装再配送，插入提交前检查，重放只生成一张新订单', async () => {
    const target = session.page;
    // 每次提交清空本单选项，保留所有历史回执。重复派发或顺序错误都会留痕。
    await target.setContent(`<!doctype html><title>订单</title>${orderStyle}
      <button id="old">普通配送</button><button id="live">加急配送</button>
      <button style="top:125px">礼盒包装</button><button style="top:125px;left:300px">提交订单</button>
      <output style="position:absolute;left:8px;top:8px;height:32px;border-left:12px solid #ccc">待选</output>
      <ol style="position:absolute;top:190px"></ol>
      <script>
        const selections = [], summary = document.querySelector('output');
        for (const button of document.querySelectorAll('button')) button.onclick = () => {
          if (button.textContent === '提交订单') {
            const receipt = document.createElement('li');
            receipt.textContent = '订单：' + selections.splice(0).join('、');
            document.querySelector('ol').append(receipt);
          } else selections.push(button.textContent);
          summary.textContent = selections.length ? '已选：' + selections.join('、') : '待选';
          if (summary.hasAttribute('data-outage') && selections.length === 2)
            summary.textContent = '待核验：' + selections.join('、');
          summary.style.borderColor = selections.length === 1 && selections[0] === '礼盒包装' ? '#3c9' : '#ccc';
        };
      </script>`);
    const checkOrders = async (...orders: string[]) => {
      expect(await target.locator('li:visible').allInnerTexts()).toEqual(orders);
      expect(await target.locator('output:visible').innerText()).toBe('待选');
    };
    const original: Script = {
      schema: 'electron-auto-test/step/v2', app: { name: '订单' },
      steps: [click('delivery', '普通配送'), click('wrap', '礼盒包装'), click('submit', '提交订单')],
    };
    const browser = await launchContractBrowser();
    onTestFinished(() => browser.close());
    const ui = await browser.newPage({ viewport: { width: 1500, height: 1000 }, reducedMotion: 'reduce' });
    ui.setDefaultTimeout(6000);
    const action = (name: string) => ui.locator(`[data-action="${name}"]`).click();
    const card = (id: string) => ui.locator(`[data-cfg-node="${id}"]`);
    const field = (path: string) => ui.locator(`[data-edit-field="${path}"]`);
    const states = () => ui.locator('[data-cfg-node]:visible').evaluateAll(nodes => nodes
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
      .map(node => [node.getAttribute('data-cfg-node'), node.getAttribute('data-cfg-status')]));
    async function run(steps: Step[]) {
      expect(await states()).toEqual(steps.map(({ id }) => [id, 'pending']));
      await action('run-all');
      await ui.locator('[data-cfg-node="submit"][data-cfg-status="pass"]').waitFor({ timeout: 15_000 });
      expect(await states()).toEqual(steps.map(({ id }) => [id, 'pass']));
    }
    async function checkPicture(script: Script, scene: Scene) {
      const url = script.shots?.delivery;
      const draft = scene === '改稿' || scene === '导入';
      const shots = script.shots ?? {};
      for (const [id, source] of Object.entries(shots)) {
        expect(script.steps.some(step => step.id === id), `${scene}不应包含无关配图 ${id}`).toBe(true);
        checkFrame(source, scene, id);
      }
      if (!draft) expect(Object.keys(shots)).toEqual(expect.arrayContaining(['delivery', 'wrap', 'submit']));
      // 新插入的检查可能把前一节点移到画布外，通过实际滚轮平移回可见区域。
      const canvas = ui.locator('.ui-shell-cfg-canvas');
      const view = (await canvas.boundingBox())!;
      const box = (await card('delivery').boundingBox())!;
      if (box.y < view.y || box.y + box.height > view.y + view.height) {
        await canvas.hover({ position: { x: 12, y: 30 } });
        const edge = box.y < view.y ? view.y + box.height : view.y + view.height - 2 * box.height;
        await ui.mouse.wheel(0, box.y - edge);
        await ui.waitForFunction(() => {
          const node = document.querySelector('[data-cfg-node="delivery"]')!;
          const r = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
        });
      }
      await card('delivery').click();
      const caption = await ui.locator('.ui-shell-stage-wrap').innerText();
      const runPicture = /(?:本[轮次]|这[轮次]|当前)(?:执行|运行|回放).{0,6}(?:配图|截图|画面|拍摄)|(?:配图|截图|画面).{0,6}(?:本[轮次]|这[轮次])(?:执行|运行|回放)/;
      const previous = /(?:上一次|上[轮次]|前[轮次]|之前|此前|历史|昨天|昨日|第\d+[轮次])(?:的)?(?:执行|运行|回放|拍摄|截取)/;
      if (draft) {
        expect.soft(caption, scene).not.toMatch(/已通过|执行成功|运行成功|回放成功/);
        expect.soft(caption, scene).not.toMatch(runPicture);
        expect.soft(caption, scene).not.toMatch(previous);
      }
      if (url === undefined && draft) {
        expect(await ui.locator('[data-stage] img:visible').count()).toBe(0);
        expect(caption).toMatch(/(?:暂无|尚无|没有|缺少|未获取|未取得).{0,6}(?:截图|配图)/);
        return;
      }
      const image = ui.locator('[data-stage][data-preview-step="delivery"] img:visible');
      expect(await image.evaluate(async (el: HTMLImageElement, source) => {
        await el.decode();
        return el.currentSrc === source && el.checkVisibility({ checkOpacity: true });
      }, url)).toBe(true);
      const current = /(?:当前|此时|编辑后|修改后|刚刚|本次).{0,6}(?:补拍|补图|取图|截图|拍摄|观察|画面)|补拍.{0,6}当前/;
      const imported = /导入|文件(?:配图|截图)|随稿|随文件/;
      if (draft) {
        expect.soft(caption, scene).toMatch(scene === '改稿' ? current : imported);
        expect.soft(caption, scene).not.toMatch(scene === '改稿' ? imported : current);
      } else {
        expect.soft(caption, scene).toMatch(runPicture);
        for (const label of [previous, imported, /补拍|补图|来源不明|来源未确认|尚未执行|失败现场/]) expect.soft(caption).not.toMatch(label);
      }
    }

    await ui.goto(session.workbenchUrl);
    await ui.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
    await browserImport(ui, original);
    await checkOrders();
    await run(original.steps);
    const first = '订单：普通配送、礼盒包装';
    await checkOrders(first);
    await checkPicture(await browserExport(ui), '原稿');

    await action('edit');
    await field('locator.name').fill('加急配送');
    await ui.locator('[data-inspector-close]').click();
    expect((await browserExport(ui)).steps).toEqual(original.steps);
    await card('delivery').click();
    await action('edit');
    expect(await field('locator.name').inputValue()).toBe('普通配送');
    await field('locator.name').fill('加急配送');
    await action('save-edit');
    expect(await states()).toEqual(original.steps.map(({ id }) => [id, 'pending']));
    await ui.keyboard.press('Escape');

    await card('wrap').dragTo(card('delivery'), { targetPosition: { x: 50, y: 4 } });
    expect((await states()).map(([id]) => id)).toEqual(['wrap', 'delivery', 'submit']);
    await card('delivery').click();
    await action('insert');
    await ui.locator('[data-insert-type="waitUntil"]').click();
    const condition = '已选：礼盒包装、加急配送';
    await field('assertion.kind').selectOption('textContains');
    await field('assertion.value').fill(condition);
    await field('params.timeoutMs').fill('1700');
    await action('save-edit');
    await ui.keyboard.press('Escape');

    const file = join(contractReports, 'edited-order.json');
    const [download] = await Promise.all([ui.waitForEvent('download'), action('export')]);
    await download.saveAs(file);
    const edited: Script = JSON.parse(await readFile(file, 'utf8'));
    const inserted = edited.steps[2];
    expect(inserted.id).toMatch(/\S/);
    expect(edited.steps).toMatchObject([
      original.steps[1], click('delivery', '加急配送'),
      { type: 'waitUntil', params: { timeoutMs: 1700, assertion: { kind: 'textContains', value: condition } } },
      original.steps[2],
    ]);
    await checkPicture(edited, '改稿');

    // 先切走，避免导入失败后在仍留存的编辑稿上误跑通过。
    await browserImport(ui, { ...original, steps: [click('other', '普通配送')] });
    const [chooser] = await Promise.all([ui.waitForEvent('filechooser'), action('import')]);
    await chooser.setFiles(file);
    await card(inserted.id).waitFor();
    const restored: Script = await browserExport(ui);
    expect(restored.steps).toEqual(edited.steps);
    expect(restored.shots).toEqual(edited.shots);
    await checkPicture(restored, '导入');
    await checkOrders(first);
    await run(edited.steps);
    const second = '订单：礼盒包装、加急配送';
    await checkOrders(first, second);
    const result: Script = await browserExport(ui);
    expect(result.steps).toEqual(edited.steps);
    await checkPicture(result, '重放');

    // 同一份重导稿再跑一次，软件不给出核验结果时，等待必须拦住第三次提交。
    await target.locator('output').evaluate(el => el.setAttribute('data-outage', ''));
    await action('run-all');
    await ui.locator(`[data-cfg-node="${inserted.id}"][data-cfg-status="fail"]`).waitFor({ timeout: 15_000 });
    expect(await states()).toEqual([['wrap', 'pass'], ['delivery', 'pass'], [inserted.id, 'fail'], ['submit', 'pending']]);
    expect(await target.locator('output:visible').innerText()).toBe('待核验：礼盒包装、加急配送');
    expect(await target.locator('li:visible').allInnerTexts()).toEqual([first, second]);
  }, 60_000);
});
