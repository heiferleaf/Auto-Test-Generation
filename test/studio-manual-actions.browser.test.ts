import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport, contractReports } from './helpers/independent-ui-contract';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON ?? '';
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const fileRoot = fileURLToPath(new URL('./fixtures/independent-png/', import.meta.url));
const files = ['red-2x1-stored.png', 'blue-2x1-stored.png'];
const note = '  留在门口\n请按铃  ';
const actions = ['fill', 'select', 'hover', 'selectFile', 'click'] as const;
const colors = ['#dddddd', '#ffaa33', '#88cc44', '#ef9977', '#33cc99', '#aa8855'];

// 两份可操作的同名订单。每次业务变更都改变页顶色条，便于辨认执行时刻和补拍图。
function order(id: string) {
  return `<form id="${id}">
    <textarea aria-label="配送备注"></textarea>
    <select aria-label="配送方式"><option value="standard">普通</option>
      <option value="fast">加急</option><option value="other">fast</option></select>
    <button type="button" class="fee">查看费用</button>
    <input type="file" multiple aria-label="附件">
    <button type="submit" data-testid="${id}-confirm">确认订单</button>
    <output>待处理</output>
  </form>`;
}

const pageContent = `<!doctype html><title>配送订单</title>
  <style>
    aside {position:absolute;top:4px;left:40px;width:520px;height:20px;background:${colors[0]}}
    form {position:absolute;left:40px;top:40px;display:grid;gap:14px}
    #current {left:340px}
    form > * {margin:0;width:220px;height:40px;box-sizing:border-box;resize:none;appearance:none;
      border:1px solid #666;outline:none;background:#eee;color:black;border-radius:0}
    input::file-selector-button {display:none}
  </style>
  <aside></aside>${order('other')}${order('current')}
  <script>
    const colors = ${JSON.stringify(colors)};
    let changes = 0;
    for (const form of document.forms) {
      const [note, method, fee, files, confirm, receipt] = form.children;
      const report = (type, value) => console.log('order:' + JSON.stringify([form.id, type, value]));
      function update(type, value) {
        report(type, value);
        document.querySelector('aside').style.background = colors[++changes] || 'red';
      }
      note.oninput = () => update('note', note.value);
      method.onchange = () => update('method', method.value);
      fee.onmouseenter = () => { receipt.value = '费用 12'; update('fee', receipt.value); };
      fee.onclick = () => report('unexpected-click', fee.textContent);
      files.onchange = () => update('attachments', Array.from(files.files, f => f.name));
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'])
        confirm.addEventListener(type, () => report(type, confirm.textContent));
      form.onsubmit = event => {
        event.preventDefault();
        update('submit', [note.value, method.value, receipt.value, Array.from(files.files, f => f.name)]);
        receipt.value = '已提交';
      };
    }
  </script>`;

function readShot(url: string) {
  expect(url).toMatch(/^data:image\/png;base64,/);
  const png = PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'));
  expect([png.width, png.height]).toEqual([640, 360]);
  const rgb = (x: number, y: number) => png.data.readUInt32BE(4 * (y * png.width + x)) >>> 8;
  function blue(x: number, y: number) {
    const color = rgb(x, y);
    const b = color & 255;
    return b > (color >>> 16) + 50 && b > ((color >>> 8) & 255) + 40;
  }
  function checkOutline(x: number, y: number, selected: boolean) {
    for (const t of [0.25, 0.5, 0.75]) for (const edge of [0, 1]) {
      expect([-2, -1, 0, 1, 2].some(d => blue(x + t * 220, y + edge * 40 + d))).toBe(selected);
      expect([-2, -1, 0, 1, 2].some(d => blue(x + edge * 220 + d, y + t * 40))).toBe(selected);
    }
    expect(blue(x + 14, y + 14)).toBe(false);
  }
  return { rgb, checkOutline };
}

function checkShot(url: string, index: number) {
  const { rgb, checkOutline } = readShot(url);
  expect(rgb(60, 12), `${actions[index]} 派发前的实际进度`).toBe(parseInt(colors[index].slice(1), 16));
  for (const x of [40, 340]) for (const row of actions.keys()) {
    checkOutline(x, 40 + row * 54, x === 340 && row === index);
  }
}

// ATG_RENDERED_TEXT_ELECTRON 指向离屏 Electron，或仅提供 INDEPENDENT_CHROME_EXE 运行无头目标。
describe.runIf(!!executablePath || !!process.env.INDEPENDENT_CHROME_EXE)('UC-08A 工作台手工编排并执行订单', () => {
  const session = useOrderSession({ executablePath, fixture, fileRoot });

  async function openStudio() {
    const browser = await launchContractBrowser();
    onTestFinished(() => browser.close());
    const ui = await browser.newPage({ viewport: { width: 1600, height: 1250 }, reducedMotion: 'reduce' });
    ui.setDefaultTimeout(6000);
    const action = (name: string) => ui.locator(`[data-action="${name}"]`).click();
    const field = (name: string) => ui.locator(`[data-edit-field="${name}"]`);
    const card = (id: string) => ui.locator(`[data-cfg-node="${id}"]`);
    async function pick(testId: string) {
      const button = ui.locator('[data-pick-field="action-locator"]');
      expect(await button.isVisible(), '动作的定位对象可在真实软件中点选').toBe(true);
      await button.click();
      const banner = ui.locator('[data-pick-mode]');
      await banner.filter({ hasText: /真实软件|靶机|目标软件/ }).filter({ hasNotText: /准备|安装|初始化|启动中/ }).waitFor();
      await session.page.getByTestId(testId).click({ timeout: 5000 });
      await banner.waitFor({ state: 'detached' });
    }
    await ui.goto(session.workbenchUrl);
    await ui.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
    return { ui, action, field, card, pick };
  }

  it('从空稿插入五类动作，修改配送方式，点选同名提交按钮，重新导入后仅送出指定的一单', async () => {
    const target = session.page;
    const events: unknown[] = [];
    // 页面重载也不能抹掉曾经发生的提交或错误操作。
    const record = (message: { text(): string }) => {
      if (message.text().startsWith('order:')) events.push(JSON.parse(message.text().slice(6)));
    };
    target.on('console', record);
    onTestFinished(() => { target.off('console', record); });
    await target.setContent(pageContent);
    const readOrders = () => target.locator('form').evaluateAll(forms => forms.map(form => ({
      id: form.id, note: form.querySelector('textarea')!.value, method: form.querySelector('select')!.value,
      files: Array.from(form.querySelector('input')!.files!, file => file.name),
      receipt: form.querySelector('output')!.value,
    })));
    const initial = (id: string) => ({ id, note: '', method: 'standard', files: [], receipt: '待处理' });
    async function untouched() {
      expect(await readOrders()).toEqual([initial('other'), initial('current')]);
      expect(events).toEqual([]);
    }
    await untouched();
    const { ui, action, field, card, pick } = await openStudio();
    const flow = () => ui.locator('[data-cfg-node]:visible').evaluateAll(nodes => nodes
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)
      .map(node => [node.getAttribute('data-cfg-node'), node.getAttribute('data-cfg-status')]));
    const ids: string[] = [];
    async function insert(type: typeof actions[number], css?: string) {
      await action('insert');
      await ui.locator('[data-insert-type="wait"]').waitFor();
      const options = await ui.locator('[data-insert-type]:visible').evaluateAll(nodes =>
        nodes.map(node => node.getAttribute('data-insert-type')));
      expect(options, `空稿和已有稿均应能插入 ${type}`).toContain(type);
      await ui.locator(`[data-insert-type="${type}"]`).click();
      await ui.locator('[data-edit-area]').waitFor();
      expect(await flow()).toEqual(ids.map(id => [id, 'pending']));
      if (css) {
        const selector = field('locator.css');
        for (const panel of await selector.locator('xpath=ancestor::details[not(@open)]').all()) {
          await panel.locator(':scope > summary').click();
        }
        await selector.fill(css);
      }
    }
    async function save() {
      await action('save-edit');
      await ui.keyboard.press('Escape');
      const nodes = await flow();
      expect(nodes).toHaveLength(ids.length + 1);
      const id = nodes[ids.length][0]!;
      expect(id).toMatch(/\S/);
      expect(ids).not.toContain(id);
      ids.push(id);
      expect(nodes).toEqual(ids.map(key => [key, 'pending']));
    }

    expect(await flow()).toEqual([]);
    await insert('fill', '#current textarea');
    await field('params.value').fill(note);
    await save();
    await insert('select', '#current select');
    await field('params.optionText').fill('普通');
    await save();
    await card(ids[1]).click();
    await action('edit');
    expect(await field('params.optionText').inputValue()).toBe('普通');
    await field('select.mode').selectOption('value');
    await field('params.value').fill('fast');
    await action('save-edit');
    await ui.keyboard.press('Escape');
    expect(await flow()).toEqual(ids.map(id => [id, 'pending']));
    await insert('hover', '#current .fee');
    await save();
    await insert('selectFile', '#current input');
    await field('params.files').fill(files.join('\n'));
    await save();
    await insert('click');
    await pick('current-confirm');
    await untouched();
    await save();

    const [download] = await Promise.all([ui.waitForEvent('download'), action('export')]);
    const path = join(contractReports, 'orders.json');
    await download.saveAs(path);
    const edited: Script = JSON.parse(await readFile(path, 'utf8'));
    expect(edited.steps.map(step => step.id)).toEqual(ids);
    expect(edited.steps).toMatchObject([
      { type: 'fill', locator: { css: '#current textarea' }, params: { value: note } },
      { type: 'select', locator: { css: '#current select' }, params: { value: 'fast' } },
      { type: 'hover', locator: { css: '#current .fee' } },
      { type: 'selectFile', locator: { css: '#current input' }, params: { files } },
      { type: 'click', locator: { testId: 'current-confirm' } },
    ]);
    expect(edited.steps[1].params).not.toHaveProperty('optionText');
    await untouched();

    // 换成会提交另一单的稿件，以免导入失败后沿用内存中的正确稿件。
    await browserImport(ui, {
      ...edited, shots: {}, steps: [{ id: 'decoy', type: 'click', source: 'agent', locator: { testId: 'other-confirm' } }],
    });
    expect(await flow()).toEqual([['decoy', 'pending']]);
    const [chooser] = await Promise.all([ui.waitForEvent('filechooser'), action('import')]);
    await chooser.setFiles(path);
    await card(ids[0]).waitFor();
    expect(await flow()).toEqual(ids.map(id => [id, 'pending']));
    const restored: Script = await browserExport(ui);
    expect(restored.steps).toEqual(edited.steps);
    expect(restored.shots).toEqual(edited.shots);
    await untouched();

    await action('run-all');
    await ui.locator(`[data-cfg-node="${ids[4]}"][data-cfg-status="pass"], [data-cfg-status="fail"]`).first()
      .waitFor({ timeout: 20_000 });
    expect(await flow()).toEqual(ids.map(id => [id, 'pass']));
    const replayed: Script = await browserExport(ui);
    expect(replayed.steps).toEqual(edited.steps);
    expect(await readOrders()).toEqual([initial('other'), { id: 'current', note, method: 'fast', files, receipt: '已提交' }]);
    expect(events).toEqual([
      ['current', 'note', note], ['current', 'method', 'fast'], ['current', 'fee', '费用 12'],
      ['current', 'attachments', files],
      ...['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].map(type => ['current', type, '确认订单']),
      ['current', 'submit', [note, 'fast', '费用 12', files]],
    ]);
    const bytes = await target.locator('#current input').evaluate(async (input: HTMLInputElement) =>
      Promise.all(Array.from(input.files!, async file => Array.from(new Uint8Array(await file.arrayBuffer())))));
    expect(bytes).toEqual(await Promise.all(files.map(async file => Array.from(await readFile(join(fileRoot, file))))));
    expect(Object.keys(replayed.shots ?? {}).sort()).toEqual([...ids].sort());
    ids.forEach((id, index) => checkShot(replayed.shots![id], index));
    await card(ids[4]).click();
    const image = ui.locator(`[data-stage][data-preview-step="${ids[4]}"] img:visible`);
    expect(await image.evaluate(async (img: HTMLImageElement) => { await img.decode(); return img.currentSrc; }))
      .toBe(replayed.shots![ids[4]]);
  }, 60_000);

  it('缺值旧稿先拦住首笔写入，重新点选后选中非首项的空实际值并主动清空备注', async () => {
    const target = session.page;
    const row = (id: string) => `<p>
      <select data-testid="${id}-zone" aria-label="地区">
        <option value="east">东区</option><option value="west">西区</option><option value="">不限</option>
      </select>
      <input data-testid="${id}-memo" aria-label="备注" value="${id} 备注">
    </p>`;
    await target.setContent(`<!doctype html><title>订单范围</title>${row('old')}${row('new')}
      <script>
        for (const el of document.querySelectorAll('select,input')) {
          el.onclick = () => el.dataset.pressed = 'yes';
          for (const type of el.tagName === 'SELECT' ? ['input','change'] : ['input'])
            el.addEventListener(type, () => console.log('write:' + [el.dataset.testid, type, el.value].join('/')));
        }
      </script>`);
    const writes: string[] = [];
    const record = (message: { text(): string }) => {
      if (message.text().startsWith('write:')) writes.push(message.text().slice(6));
    };
    target.on('console', record);
    onTestFinished(() => { target.off('console', record); });
    const rows = () => target.locator('p').evaluateAll(nodes => nodes.map(node => {
      const select = node.querySelector('select')!;
      return [select.selectedIndex, select.value, node.querySelector('input')!.value];
    }));
    const before = async () => {
      expect(await rows()).toEqual([[0, 'east', 'old 备注'], [0, 'east', 'new 备注']]);
      expect(await target.locator('[data-pressed]').count()).toBe(0);
      expect(writes).toEqual([]);
    };
    const { ui, action, field, card, pick } = await openStudio();
    const draft: Script = { schema: 'electron-auto-test/step/v2', app: { name: '订单范围' }, steps: [
      { id: 'zone', type: 'select', source: 'agent', locator: { testId: 'old-zone' }, params: { optionText: '西区' } },
      { id: 'memo', type: 'fill', source: 'agent', locator: { testId: 'old-memo' } },
    ] };
    await browserImport(ui, draft);
    await before();
    await action('run-all');
    await ui.locator('[data-run-notice]').filter({ hasText: /params\.value|输入值|输入内容/ }).waitFor();
    expect((await browserExport(ui)).steps).toEqual(draft.steps);
    await before();

    for (const id of ['zone', 'memo']) {
      await card(id).click();
      await action('edit');
      await ui.locator('[data-edit-area]').waitFor();
      await pick('new-' + id);
      await before();
      if (id === 'zone') {
        await field('select.mode').selectOption('value');
        await field('params.value').fill('west');
        await field('params.value').fill('');
      } else await action('clear-input');
      await action('save-edit');
      await ui.keyboard.press('Escape');
    }
    const saved: Script = await browserExport(ui);
    expect(saved.steps).toMatchObject(draft.steps.map(({ id, type, source }) =>
      ({ id, type, source, locator: { testId: 'new-' + id }, params: { value: '' } })));
    expect(saved.steps[0].params).not.toHaveProperty('optionText');
    await before();
    await action('run-all');
    await ui.locator('[data-cfg-node="memo"][data-cfg-status="pass"]').waitFor({ timeout: 15_000 });
    expect(await card('zone').getAttribute('data-cfg-status')).toBe('pass');
    expect(await rows()).toEqual([[0, 'east', 'old 备注'], [2, '', '']]);
    expect(writes).toEqual(['new-zone/input/', 'new-zone/change/', 'new-memo/input/']);
  }, 40_000);

  it('第二个附件不存在时拦住首笔输入，修正文件后未确认的编辑也不得误跑旧稿', async () => {
    const target = session.page;
    await target.setContent(`<!doctype html><title>补交凭单</title>
      <textarea data-testid="remark">待复核</textarea>
      <input type="file" data-testid="vouchers" multiple>
      <script>
        const memo = document.querySelector('textarea'), vouchers = document.querySelector('input');
        memo.oninput = () => console.log('proof:note/' + memo.value);
        for (const type of ['input', 'change']) vouchers.addEventListener(type, () =>
          console.log('proof:' + type + '/' + Array.from(vouchers.files, f => f.name).join(',')));
      </script>`);
    const writes: string[] = [];
    const record = (message: { text(): string }) => {
      if (message.text().startsWith('proof:')) writes.push(message.text().slice(6));
    };
    target.on('console', record);
    onTestFinished(() => { target.off('console', record); });
    const attachmentNames = () => target.getByTestId('vouchers').evaluate((input: HTMLInputElement) =>
      Array.from(input.files!, file => file.name));
    async function untouched() {
      expect(await target.getByTestId('remark').inputValue()).toBe('待复核');
      expect(await attachmentNames()).toEqual([]);
      expect(writes).toEqual([]);
    }
    const { ui, action, field, card } = await openStudio();
    const draft: Script = { schema: 'electron-auto-test/step/v2', app: { name: '补交凭单' }, steps: [
      { id: 'remark', type: 'fill', source: 'agent', locator: { testId: 'remark' }, params: { value: '旧备注' } },
      { id: 'vouchers', type: 'selectFile', source: 'agent', locator: { testId: 'vouchers' },
        params: { files: [files[0], 'missing-voucher.png'] } },
    ] };
    await browserImport(ui, draft);
    await action('run-all');
    await ui.locator('[data-run-notice]').filter({ hasText: /missing-voucher|文件.*不存在|找不到.*文件|ENOENT/ }).waitFor();
    await untouched();
    expect((await browserExport(ui)).steps).toEqual(draft.steps);

    await card('vouchers').click();
    await action('edit');
    await field('params.files').fill(files.join('\n'));
    await action('save-edit');
    await ui.keyboard.press('Escape');
    const corrected = [draft.steps[0], { ...draft.steps[1], params: { files } }];
    expect((await browserExport(ui)).steps).toEqual(corrected);
    await card('remark').click();
    await action('edit');
    await field('params.value').fill(note);
    const run = ui.locator('[data-action="run-all"]');
    expect(await run.isVisible()).toBe(true);
    if (await run.isEnabled()) await run.click();
    expect(await field('params.value').inputValue()).toBe(note);
    expect((await browserExport(ui)).steps).toEqual(corrected);
    await untouched();

    await action('save-edit');
    await ui.keyboard.press('Escape');
    await untouched();
    await action('run-all');
    await ui.locator('[data-cfg-node="vouchers"][data-cfg-status="pass"]').waitFor({ timeout: 15_000 });
    expect(await card('remark').getAttribute('data-cfg-status')).toBe('pass');
    expect(await target.getByTestId('remark').inputValue()).toBe(note);
    expect(await attachmentNames()).toEqual(files);
    expect(writes).toEqual(['note/' + note, 'input/' + files.join(','), 'change/' + files.join(',')]);
  }, 40_000);

  it('点选附件和悬停对象不请求系统选框、不点击或提交，回放只预览新订单的附件', async () => {
    const target = session.page;
    const orderRow = (id: string) => `<form id="${id}">
      <input type="file" aria-label="凭单" data-testid="${id}-file">
      <button type="submit" data-testid="${id}-preview">查看凭单</button>
      <output><span class="empty">未选择</span><span class="filename">缺少凭单</span></output>
    </form>`;
    await target.mouse.move(600, 330);
    await target.setContent(`<!doctype html><title>预览凭单</title>
      <style>
        form {position:absolute;left:40px;top:40px;display:grid;gap:14px}
        #new {left:340px}
        form > * {width:220px;height:40px;margin:0;box-sizing:border-box;outline:none;color:black}
        button {appearance:none;border:1px solid #666;border-radius:0;background:#eee}
        output {position:relative}
        output span {position:absolute;inset:0}
        output .filename, output.preview .empty {visibility:hidden}
        output.preview .filename {visibility:visible}
        #old output {background:#fff3c1}
        #new output {background:#cff3cb}
      </style>
      ${orderRow('old')}${orderRow('new')}
      <script>
        for (const form of document.forms) {
          const [file, preview, result] = form.children;
          const filename = result.querySelector('.filename');
          const report = (type, value = file.files[0]?.name ?? '') =>
            console.log('voucher:' + form.id + '/' + type + '/' + value);
          for (const control of [file, preview]) control.onclick = () => report('click');
          form.onsubmit = event => { event.preventDefault(); report('submit'); };
          file.oninput = () => report('input');
          file.onchange = () => {
            filename.textContent = file.files[0]?.name ?? '缺少凭单';
            report('change');
          };
          // 原始事件逐次上报。业务只在 mouseenter 时显示已备好的文件名，不在移入过程中重排内容。
          for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) {
            preview.addEventListener(type, event => report((event.isTrusted ? 'trusted-' : 'untrusted-') + type));
          }
          preview.onmouseenter = () => {
            result.classList.add('preview');
            report('preview', filename.textContent);
          };
        }
      </script>`);
    const events: string[] = [];
    const record = (message: { text(): string }) => {
      if (message.text().startsWith('voucher:')) events.push(message.text().slice(8));
    };
    // Playwright 接管浏览器的原生文件框请求，即使发生误点也不会弹出系统窗口。
    let choosers = 0;
    const intercept = () => { choosers++; };
    target.on('filechooser', intercept);
    target.on('console', record);
    onTestFinished(() => { target.off('filechooser', intercept); target.off('console', record); });
    const state = () => target.locator('form').evaluateAll(forms => forms.map(form => [
      form.id,
      Array.from(form.querySelectorAll('output span'))
        .filter(span => getComputedStyle(span).visibility === 'visible' && span.getClientRects().length > 0)
        .map(span => span.textContent),
      Array.from(form.querySelector('input')!.files!, f => f.name),
    ]));
    async function untouched() {
      expect(await state()).toEqual([['old', ['未选择'], []], ['new', ['未选择'], []]]);
      expect(choosers).toBe(0);
      expect(events).toEqual([]);
    }
    const { ui, action, field, card, pick } = await openStudio();
    await browserImport(ui, { schema: 'electron-auto-test/step/v2', app: { name: '预览凭单' }, steps: [
      { id: 'file', type: 'selectFile', source: 'agent', locator: { testId: 'old-file' }, params: { files: [files[0]] } },
      { id: 'preview', type: 'hover', source: 'agent', locator: { testId: 'old-preview' } },
    ] });
    for (const id of ['file', 'preview']) {
      await card(id).click();
      await action('edit');
      await ui.locator('[data-edit-area]').waitFor();
      // 从空白处出发。pick 等待点选就绪后，Playwright 的真实点击才会先移入控件再按下。
      await target.mouse.move(600, 330);
      await untouched();
      await pick('new-' + id);
      await untouched();
      if (id === 'file') await field('params.files').fill(files[1]);
      await action('save-edit');
      await ui.keyboard.press('Escape');
      await untouched();
    }
    // 保持指针在新按钮上，直到保存后的配图可读。整个过程中业务事件留在页面外计数。
    const edited = await vi.waitFor(async () => {
      const exported: Script = await browserExport(ui);
      expect(exported.shots?.preview, '重新点选后应取得新按钮的步骤图').toBeTruthy();
      return exported;
    }, { timeout: 10_000, interval: 250 });
    await untouched();
    expect(edited.steps).toMatchObject([
      { id: 'file', type: 'selectFile', locator: { testId: 'new-file' }, params: { files: [files[1]] } },
      { id: 'preview', type: 'hover', locator: { testId: 'new-preview' } },
    ]);
    const { rgb, checkOutline } = readShot(edited.shots!.preview);
    expect([rgb(230, 165), rgb(530, 165)]).toEqual([0xfff3c1, 0xcff3cb]);
    for (const x of [40, 340]) {
      checkOutline(x, 40, false);
      checkOutline(x, 94, x === 340);
    }
    // 指针离开后，回放必须重新进入并读到新附件。
    await target.mouse.move(600, 330);
    await untouched();
    await action('run-all');
    await ui.locator('[data-cfg-node="preview"][data-cfg-status="pass"]').waitFor({ timeout: 15_000 });
    expect(await state()).toEqual([['old', ['未选择'], []], ['new', [files[1]], [files[1]]]]);
    expect(await target.locator('#new output .filename').isVisible()).toBe(true);
    expect(choosers).toBe(0);
    expect(events).toEqual([
      'input', 'change', 'trusted-pointerover', 'trusted-pointerenter', 'trusted-mouseover', 'trusted-mouseenter',
      'preview', 'trusted-pointermove', 'trusted-mousemove',
    ].map(type => `new/${type}/${files[1]}`));
  }, 40_000);
});
