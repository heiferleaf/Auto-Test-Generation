import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Browser, ConsoleMessage, Locator } from 'playwright';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import type { Script } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport } from './helpers/independent-ui-contract';
import { expectTargetRefusal } from './helpers/target-refusal';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON ?? '';
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const fileRoot = fileURLToPath(new URL('./fixtures/independent-png/', import.meta.url));
const file = 'blue-2x1-stored.png';
const note = '  入库前\n先核对  ';
const empty: Script = { schema: 'electron-auto-test/step/v2', app: { name: '订单签收' }, steps: [] };
const other: Script = { ...empty, steps: [
  { id: 'other-script', type: 'click', source: 'agent', locator: { css: '#unused' } },
] };
const fields = [
  { type: 'fill', label: '签收备注', html: '<textarea name="memo">待核实</textarea>',
    field: 'params.value', input: note, params: { value: note }, before: '待核实', after: note },
  { type: 'select', label: '接收方式', html: '<select name="shipping"><option value="mail">邮寄</option><option value="pickup">自提</option></select>',
    field: 'params.optionText', input: '自提', params: { optionText: '自提' }, before: 'mail', after: 'pickup' },
  { type: 'selectFile', label: '签收凭证', html: '<input type="file" name="receipt">',
    field: 'params.files', input: file, params: { files: [file] }, before: [], after: [file] },
] as const;
const fieldTargets = fields.flatMap(row => (['old', 'new'] as const).map(selected => ({ ...row, selected })));
const buttonChanges = [
  { kind: 'input', change: 'value' }, { kind: 'input', change: 'type' },
  { kind: 'button 装饰子元素', change: '可见标题' }, { kind: 'button 装饰子元素', change: 'type' },
] as const;

describe.runIf(!!executablePath || !!process.env.INDEPENDENT_CHROME_EXE)('UC-08A 工作台点选动作对象并重新导入执行', () => {
  const session = useOrderSession({ executablePath, fixture, fileRoot });
  let browser: Browser;
  beforeAll(async () => { browser = await launchContractBrowser(); });
  afterAll(async () => { await browser?.close(); });

  async function openStudio(content: string) {
    const target = session.page;
    const events: string[] = [];
    const record = (message: ConsoleMessage) => {
      if (message.text().startsWith('order:')) events.push(message.text().slice(6));
    };
    // 即使误点了附件也不打开系统对话框。页面重载不会清掉已发生的操作。
    const chooser = () => { events.push('filechooser'); };
    target.on('console', record);
    target.on('filechooser', chooser);
    onTestFinished(() => { target.off('console', record); target.off('filechooser', chooser); });
    await target.setContent('<!doctype html><title>订单签收</title>' + content);
    const ui = await browser.newPage({ viewport: { width: 1600, height: 1250 }, reducedMotion: 'reduce' });
    onTestFinished(() => ui.close());
    ui.setDefaultTimeout(6000);
    await ui.goto(session.workbenchUrl);
    await ui.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
    const action = (name: string) => ui.locator(`[data-action="${name}"]`).click();
    const field = (name: string) => ui.locator(`[data-edit-field="${name}"]`);
    const editor = ui.locator('[data-edit-area]');
    const banner = ui.locator('[data-pick-mode]');
    const cards = ui.locator('[data-cfg-node]:visible');
    // 新标签页会恢复同一会话的脚本。先导入可见的单步稿，等它被空稿替换后才开始点选。
    await browserImport(ui, other);
    const [filePicker] = await Promise.all([ui.waitForEvent('filechooser'), action('import')]);
    await filePicker.setFiles({ name: 'empty.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(empty)) });
    await cards.first().waitFor({ state: 'hidden' });
    expect((await browserExport(ui)).steps).toEqual([]);
    async function insert(type: 'click' | typeof fields[number]['type']) {
      await action('insert');
      await ui.locator(`[data-insert-type="${type}"]`).click();
      await editor.waitFor();
    }
    async function beginPick() {
      await ui.locator('[data-pick-field="action-locator"]').click();
      await banner.filter({ hasText: /真实软件|靶机|目标软件/ }).filter({ hasNotText: /准备|安装|初始化|启动中/ }).waitFor();
    }
    async function pickAndSave(control: Locator) {
      await beginPick();
      await control.click({ timeout: 5000 });
      await banner.waitFor({ state: 'detached' });
      expect(events).toEqual([]);
      await action('save-edit');
      await ui.keyboard.press('Escape');
      expect(await cards.count()).toBe(1);
      const saved: Script = await browserExport(ui);
      expect(saved.steps).toHaveLength(1);
      expect(saved.steps[0].locator).toBeTruthy();
      expect(events).toEqual([]);
      return saved;
    }
    async function replay(saved: Script) {
      // 换稿时也清掉上次结果，避免误把旧稿或上轮状态当成本次运行。
      await browserImport(ui, other);
      await browserImport(ui, saved);
      expect((await browserExport(ui)).steps).toEqual(saved.steps);
      expect(await cards.getAttribute('data-cfg-status')).toBe('pending');
      expect(events).toEqual([]);
      await action('run-all');
      await ui.locator('[data-cfg-node]:is([data-cfg-status="pass"], [data-cfg-status="fail"])').waitFor({ timeout: 20_000 });
      return cards.getAttribute('data-cfg-status');
    }
    return { target, ui, editor, banner, cards, events, insert, field, beginPick, pickAndSave, replay };
  }

  it.each(fieldTargets)('$type 在表单字段名与标签不同时只写入所选订单 $selected 一次', async row => {
    const order = (id: string) => `<form id="${id}"><label>${row.label}${row.html}</label></form>`;
    const { target, events, insert, field, pickAndSave, replay } = await openStudio(order('old') + order('new'));
    const controls = target.locator('textarea, select, input');
    // 订单在 input 时接收草稿，在 change 时确认选择。保留当时的 File，避免事后替换同名文件掩盖错误。
    const attachments = await target.evaluateHandle(() => {
      const captured: File[][] = [];
      const fields = document.querySelectorAll<HTMLTextAreaElement | HTMLSelectElement | HTMLInputElement>('textarea, select, input');
      for (const el of Array.from(fields)) {
        const report = (event: Event) => {
          const files = el instanceof HTMLInputElement ? Array.from(el.files!) : undefined;
          if (files) captured.push(files);
          const value = files ? files.map(f => f.name) : el instanceof HTMLSelectElement
            ? [el.value, el.selectedOptions[0]?.text] : el.value;
          console.log('order:' + JSON.stringify([el.closest('form')!.id, event.type, value]));
        };
        el.addEventListener('click', report);
        el.addEventListener('input', report);
        if (!(el instanceof HTMLTextAreaElement)) el.addEventListener('change', report);
      }
      return captured;
    });
    onTestFinished(() => attachments.dispose());
    const values = () => controls.evaluateAll(nodes => nodes.map(el => el instanceof HTMLInputElement
      ? Array.from(el.files!, f => f.name) : (el as HTMLSelectElement | HTMLTextAreaElement).value));
    const initial = [row.before, row.before];
    expect(await values()).toEqual(initial);
    await insert(row.type);
    await field(row.field).fill(row.input);
    const { selected } = row;
    const control = target.locator('#' + selected).getByLabel(row.label);
    const saved = await pickAndSave(control);
    expect(saved.steps).toMatchObject([{ type: row.type, params: row.params }]);
    expect(await values()).toEqual(initial);
    const status = await replay(saved);
    expect(await values()).toEqual(selected === 'old' ? [row.after, row.before] : [row.before, row.after]);
    const value = row.type === 'select' ? [row.after, row.input] : row.after;
    const notifications = row.type === 'fill' ? ['input'] : ['input', 'change'];
    expect(events).toEqual(notifications.map(type => JSON.stringify([selected, type, value])));
    if (row.type === 'selectFile') {
      const expected = Array.from(await readFile(join(fileRoot, file)));
      const notified = await attachments.evaluate(captured => {
        const read = async (f: File) => Array.from(new Uint8Array(await f.arrayBuffer()));
        return Promise.all(captured.map(files => Promise.all(files.map(read))));
      });
      expect(notified).toEqual([[expected], [expected]]);
      const bytes = await control.evaluate(async (el: HTMLInputElement) =>
        Array.from(new Uint8Array(await el.files![0].arrayBuffer())));
      expect(bytes).toEqual(expected);
    }
    expect(status).toBe('pass');
  }, 40_000);

  it('备注的 aria-label 含首尾空格，点选后仍按原文写入多行备注一次', async () => {
    const { target, events, insert, field, pickAndSave, replay } = await openStudio('<textarea aria-label=" 备注 "></textarea>');
    const memo = target.locator('textarea');
    await memo.evaluate((el: HTMLTextAreaElement) => {
      for (const type of ['click', 'input']) {
        el.addEventListener(type, () => console.log('order:' + JSON.stringify([type, el.value])));
      }
    });
    await insert('fill');
    await field('params.value').fill(note);
    const saved = await pickAndSave(memo);
    expect(saved.steps).toMatchObject([{ type: 'fill', params: { value: note } }]);
    expect(await memo.inputValue()).toBe('');
    const status = await replay(saved);
    expect(await memo.inputValue()).toBe(note);
    expect(events).toEqual([JSON.stringify(['input', note])]);
    expect(status).toBe('pass');
  }, 40_000);

  it.each(buttonChanges)('原生按钮点选 $kind 后仅改变 $change，原稿不能再按下或提交', async ({ kind, change }) => {
    const markup = kind === 'input'
      ? '<input type="button" id="op" aria-label="订单操作" value="确认签收">'
      : '<button type="button" id="op" aria-label="订单操作"><span aria-hidden="true">…</span>确认签收</button>';
    const { target, events, insert, pickAndSave, replay } = await openStudio('<form>' + markup + '<output>待处理</output></form>');
    const button = target.locator('#op');
    await button.evaluate((el: HTMLInputElement | HTMLButtonElement) => {
      const caption = () => el instanceof HTMLInputElement ? el.value : el.lastChild!.textContent!;
      for (const type of ['pointerdown', 'mousedown', 'click']) {
        el.addEventListener(type, () => console.log('order:' + [type, el.type, caption()].join('/')));
      }
      el.addEventListener('click', () => { document.querySelector('output')!.value = caption(); });
      document.forms[0].onsubmit = event => { event.preventDefault(); console.log('order:submit'); };
    });
    await insert('click');
    const saved = await pickAndSave(kind === 'input' ? button : button.locator('span'));
    expect(saved.steps[0].type).toBe('click');
    const receipt = target.locator('output');
    expect(await receipt.innerText()).toBe('待处理');
    expect(await replay(saved)).toBe('pass');
    expect(await receipt.innerText()).toBe('确认签收');
    expect(events).toEqual(['pointerdown', 'mousedown', 'click'].map(type => type + '/button/确认签收'));
    events.length = 0;
    await button.evaluate((el, key) => {
      if (key === 'type') el.setAttribute('type', 'submit');
      else if (el instanceof HTMLInputElement) el.value = '取消订单';
      else el.lastChild!.textContent = '取消订单';
    }, change);
    expect(await button.getAttribute('type')).toBe(change === 'type' ? 'submit' : 'button');
    expect(await button.getAttribute('aria-label')).toBe('订单操作');
    const title = change === 'type' ? '确认签收' : '取消订单';
    if (kind === 'input') expect(await button.inputValue()).toBe(title);
    else expect(await button.innerText()).toBe('…' + title);
    const status = await replay(saved);
    expect(events).toEqual([]);
    expect(await receipt.innerText()).toBe('确认签收');
    expect(status).toBe('fail');
  }, 60_000);

  async function mountCards(hosts: Locator) {
    await hosts.evaluateAll(nodes => nodes.forEach((host, index) => {
      const orderId = host.id || String(index);
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<button id="sign">签收</button><output>待处理</output>';
      const button = root.querySelector('button')!;
      for (const type of ['pointerdown', 'mousedown', 'click']) {
        button.addEventListener(type, () => console.log('order:' + [orderId, type, button.textContent].join('/')));
      }
      button.onclick = () => { root.querySelector('output')!.value = '已签收'; };
    }));
  }

  it('相邻开放组件内的同名按钮只点第二个，第二个组件移除后不能改点第一个', async () => {
    const { target, events, insert, pickAndSave, replay } = await openStudio(
      '<order-card></order-card><order-card></order-card>');
    const hosts = target.locator('order-card');
    await mountCards(hosts);
    const receipts = () => hosts.locator('output').allInnerTexts();
    await insert('click');
    const saved = await pickAndSave(hosts.nth(1).getByRole('button', { name: '签收' }));
    expect(saved.steps[0].type).toBe('click');
    expect(await receipts()).toEqual(['待处理', '待处理']);
    const first = await replay(saved);
    expect(await receipts()).toEqual(['待处理', '已签收']);
    expect(events).toEqual(['pointerdown', 'mousedown', 'click'].map(type => '1/' + type + '/签收'));
    expect(first).toBe('pass');
    events.length = 0;
    await hosts.nth(1).evaluate(el => el.remove());
    expect(await hosts.locator('button').count()).toBe(1);
    const second = await replay(saved);
    expect(events).toEqual([]);
    expect(await receipts()).toEqual(['待处理']);
    expect(second).toBe('fail');
  }, 60_000);

  it('点选第二张开放卡片的无名图标按钮，宿主或按钮消失、用途改变时拒绝，恢复后仍只点第二张', async () => {
    const { target, ui, cards, events, insert, pickAndSave, replay } = await openStudio(
      '<order-card id="order-027"></order-card><order-card id="order-028"></order-card>');
    const hosts = target.locator('order-card');
    await hosts.evaluateAll(nodes => nodes.forEach(host => {
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<form><button type="button" data-testid="sign">' +
        '<svg aria-hidden="true" width="20" height="20"><circle cx="10" cy="10" r="9"/></svg>' +
        '</button><output>0</output></form>';
      const button = root.querySelector('button')!;
      const report = (event: Event) => {
        if (event.type === 'submit') event.preventDefault();
        console.log('order:' + host.id + '/' + event.type);
      };
      for (const type of ['pointerdown', 'mousedown', 'click', 'submit']) {
        button.addEventListener(type, report, true);
        // 单独留下的图标和表单也须观察，按钮自身的事件只计一次。
        root.addEventListener(type, event => { if (!event.composedPath().includes(button)) report(event); }, true);
      }
      const count = root.querySelector('output')!;
      button.onclick = () => { count.value = String(Number(count.value) + 1); };
    }));
    const second = target.locator('#order-028');
    const original = await second.evaluateHandle(host => {
      const button = host.shadowRoot!.querySelector('button')!;
      return { host, button, icon: button.querySelector('svg')! };
    });
    onTestFinished(() => original.dispose());
    const counts = () => hosts.locator('output').allInnerTexts();
    const clicks = ['pointerdown', 'mousedown', 'click'].map(type => 'order-028/' + type);
    expect(await hosts.getByRole('button', { name: '', exact: true }).count()).toBe(2);
    await insert('click');
    const saved = await pickAndSave(second.locator('svg circle'));
    expect(saved.steps[0].type).toBe('click');
    expect(await counts()).toEqual(['0', '0']);
    async function expectClick(total: number) {
      expect(await replay(saved)).toBe('pass');
      expect(events).toEqual(clicks);
      expect(await counts()).toEqual(['0', String(total)]);
      events.length = 0;
    }
    await expectClick(1);

    async function expectRefusal(expectedCounts: string[]) {
      const status = await replay(saved);
      expect(events).toEqual([]);
      expect(await counts()).toEqual(expectedCounts);
      expect(status).toBe('fail');
      const notice = ui.locator('[data-run-notice]');
      await notice.waitFor();
      expectTargetRefusal({
        ok: status === 'pass', failedStepId: await cards.getAttribute('data-cfg-node') ?? undefined,
        error: await notice.innerText(),
      }, saved.steps[0].id);
    }
    await original.evaluate(({ host }) => host.remove());
    expect(await second.count()).toBe(0);
    await expectRefusal(['0']);

    // 图标仍然存在，不能把它单独当作可执行对象。
    await original.evaluate(({ host, button, icon }) => {
      document.body.append(host);
      button.replaceWith(icon);
    });
    expect(await second.locator('button').count()).toBe(0);
    expect(await second.locator('svg circle').isVisible()).toBe(true);
    await expectRefusal(['0', '1']);

    await original.evaluate(({ button, icon }) => {
      icon.replaceWith(button);
      button.append(icon);
      button.type = 'submit';
    });
    expect(await second.locator('button').getAttribute('type')).toBe('submit');
    await expectRefusal(['0', '1']);

    await original.evaluate(({ button }) => { button.type = 'button'; });
    await expectClick(2);
    // 只换装饰图标。原按钮仍可用，脚本不应依赖点选时的 SVG 节点。
    await original.evaluate(({ icon }) => {
      icon.outerHTML = '<span aria-hidden="true" style="display:inline-block;width:20px;height:20px;background:green"></span>';
    });
    expect(await second.locator('svg').count()).toBe(0);
    expect(await second.getByRole('button', { name: '', exact: true }).count()).toBe(1);
    await expectClick(3);
  }, 90_000);

  it('订单 028 的开放组件被订单 029 原位替换，同名签收按钮不能接收旧稿的点击', async () => {
    const { target, events, insert, pickAndSave, replay } = await openStudio(
      '<order-card id="order-027"></order-card><order-card id="order-028"></order-card>');
    const hosts = target.locator('order-card');
    await mountCards(hosts);
    const sign = (id: string) => target.locator('#' + id).getByRole('button', { name: '签收', exact: true });
    const receipts = () => hosts.locator('output').allInnerTexts();
    await insert('click');
    const saved = await pickAndSave(sign('order-028'));
    expect(saved.steps[0].type).toBe('click');
    expect(await receipts()).toEqual(['待处理', '待处理']);
    expect(await replay(saved)).toBe('pass');
    expect(await receipts()).toEqual(['待处理', '已签收']);
    expect(events).toEqual(['pointerdown', 'mousedown', 'click'].map(type => 'order-028/' + type + '/签收'));
    events.length = 0;

    const previous = await sign('order-028').boundingBox();
    expect(previous).not.toBeNull();
    await target.locator('#order-028').evaluate(el => {
      const next = document.createElement('order-card');
      next.id = 'order-029';
      el.replaceWith(next);
    });
    await mountCards(target.locator('#order-029'));
    expect(await sign('order-029').boundingBox()).toEqual(previous);
    expect(await receipts()).toEqual(['待处理', '待处理']);
    const status = await replay(saved);
    expect(events).toEqual([]);
    expect(await receipts()).toEqual(['待处理', '待处理']);
    expect(status).toBe('fail');
  }, 60_000);

  it('第一次打开新增动作详情后直接按 Esc 不留占位', async () => {
    const { ui, insert, editor, cards } = await openStudio('<button>签收</button>');
    await insert('click');
    await ui.keyboard.press('Escape');
    await editor.waitFor({ state: 'hidden' });
    expect(await cards.count()).toBe(0);
    expect((await browserExport(ui)).steps).toEqual([]);
    await insert('fill');
    expect(await editor.isVisible()).toBe(true);
  }, 20_000);

  it('点选就绪后连续按 Esc，先退出点选，再放弃尚未保存的备注', async () => {
    const { ui, target, insert, field, beginPick, banner, editor, cards, events } =
      await openStudio('<textarea aria-label="备注">原备注</textarea>');
    const input = target.getByLabel('备注');
    await input.evaluate(el => el.addEventListener('input', () => console.log('order:input')));
    await insert('fill');
    await field('params.value').fill(note);
    await beginPick();
    await ui.keyboard.press('Escape');
    await banner.waitFor({ state: 'detached' });
    expect(await field('params.value').inputValue()).toBe(note);
    await ui.keyboard.press('Escape');
    await editor.waitFor({ state: 'hidden' });
    expect(await cards.count()).toBe(0);
    expect((await browserExport(ui)).steps).toEqual([]);
    await insert('fill');
    expect(await field('params.value').inputValue()).toBe('');
    expect(await input.inputValue()).toBe('原备注');
    expect(events).toEqual([]);
  }, 20_000);

  it('点选就绪后直接按 Esc 保留未保存的备注，可以重选并仅执行一次', async () => {
    const { target, ui, editor, cards, banner, events, insert, field, beginPick, pickAndSave, replay } =
      await openStudio('<textarea aria-label="备注"></textarea>');
    const input = target.getByLabel('备注');
    await input.evaluate((el: HTMLTextAreaElement) =>
      el.addEventListener('input', () => console.log('order:input/' + JSON.stringify(el.value))));
    await insert('fill');
    await field('params.value').fill(note);
    await beginPick();
    await ui.keyboard.press('Escape');
    await banner.waitFor({ state: 'detached' });
    expect(await editor.isVisible()).toBe(true);
    expect(await field('params.value').inputValue()).toBe(note);
    expect(await cards.count()).toBe(0);
    const saved = await pickAndSave(input);
    expect(saved.steps).toMatchObject([{ type: 'fill', params: { value: note } }]);
    expect(await input.inputValue()).toBe('');
    expect(await replay(saved)).toBe('pass');
    expect(await input.inputValue()).toBe(note);
    expect(events).toEqual(['input/' + JSON.stringify(note)]);
  }, 40_000);
});
