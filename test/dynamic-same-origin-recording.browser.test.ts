import { errors, type Frame } from 'playwright';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SCRIPT_SCHEMA, type Script, type Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { recordedButton } from './helpers/recorded-button';

const home = 'http://warehouse.test/home';
const outer = 'http://warehouse.test/outer';
const detail = 'http://warehouse.test/detail';
const receipt = 'http://warehouse.test/receipt';
const external = 'http://warehouse.test:8080/detail';
type Target = { id: string; type: string; isMain?: boolean; title: string };
type Operation = Pick<Step, 'type' | 'target' | 'params' | 'locator'>;

function warehouse(url: string) {
  if (url === outer) return `<title>订单面板</title><iframe name="detail" width="500" src="${detail}"></iframe>`;
  const title = url === home ? '仓库主页' : url === detail ? '订单明细' : url === receipt ? '保存结果' : '外部明细';
  return `<title>${title}</title>
    <button>查看明细</button><button>核对订单</button><button>确认入库</button><button>归档</button>
    <button>保存</button><input aria-label="${title}备注"><output></output>
    ${url === receipt ? '<p>订单 A-17 已保存</p>' : ''}
    <script>
      for (const button of document.querySelectorAll('button')) {
        button.onpointerdown = () => document.querySelector('output').append('down:' + button.textContent + '|')
        button.onclick = () => {
          const action = document.title + '/' + button.textContent
          document.querySelector('output').append('click:' + button.textContent + '|')
          if (location.origin === '${new URL(home).origin}') {
            top.document.querySelector('ol').append(action + '|')
          }
          if (location.href === '${home}' && button.textContent === '查看明细' && !document.querySelector('iframe')) {
            const frame = document.createElement('iframe')
            const nested = document.body.dataset.afterSave === 'removeOuter'
            frame.name = nested ? 'outer' : 'detail'
            frame.width = '540'
            frame.src = nested ? '${outer}' : '${detail}'
            document.body.append(frame)
          }
          if (location.href === '${detail}' && button.textContent === '保存') {
            const saved = top.document.createElement('data')
            saved.textContent = '订单 A-17 已保存'
            top.document.body.append(saved)
            if (top.document.body.dataset.afterSave === 'remove') frameElement.remove()
            else if (top.document.body.dataset.afterSave === 'removeOuter') parent.frameElement.remove()
            else location.replace('${receipt}')
          }
        }
      }
      const field = document.querySelector('input')
      field.oninput = () => { field.dataset.inputs = String(Number(field.dataset.inputs || 0) + 1) }
      const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')
      let reads = 0
      Object.defineProperty(field, 'value', {
        get() { field.dataset.reads = String(++reads); return value.get.call(field) }, set: value.set
      })
      // Give a newly mounted document time to acquire its delegated handlers. Only the
      // recorded operations and actual application effects determine whether it worked.
      const listen = EventTarget.prototype.addEventListener
      EventTarget.prototype.addEventListener = function(type, ...args) {
        listen.call(this, type, ...args)
        if ((this === document || this === window) && type === 'click') document.body.dataset.watching = 'yes'
      }
    </script><ol></ol>`;
}

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('公开 MCP 录制开录后出现的同源订单页', () => {
  const session = useOrderSession();
  const { call } = session;
  let served: Promise<unknown> | undefined;
  beforeEach(async () => {
    served ??= session.page.route('http://warehouse.test*/**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8', body: warehouse(route.request().url()),
    }));
    await served;
    await session.page.goto(home);
    expect(session.page.frames()).toHaveLength(1);
  });

  async function waitForMain() {
    await vi.waitFor(async () => {
      expect(await call<Target[]>('app.list_targets')).toEqual([
        expect.objectContaining({ type: 'page', isMain: true, title: '仓库主页' }),
      ]);
    }, { timeout: 4000 });
  }

  async function showDetail(immediately = false) {
    const { page } = session;
    const initial = await call<Target[]>('app.list_targets');
    expect(initial).toEqual([expect.objectContaining({ type: 'page', isMain: true })]);
    await page.getByRole('button', { name: '查看明细' }).click();
    if (immediately) return initial[0];
    const child = page.frameLocator('iframe');
    await child.getByLabel('订单明细备注').waitFor();
    try { await child.locator('body[data-watching]').waitFor({ timeout: 3000 }); }
    catch (error) { if (!(error instanceof errors.TimeoutError)) throw error; }
    return initial[0];
  }

  async function detailTarget(nested = false) {
    const targets = await call<Target[]>('app.list_targets');
    const children = targets.filter(t => t.type === 'webview');
    if (nested) {
      expect(children.map(t => t.title).sort()).toEqual(['订单明细', '订单面板']);
      expect(new Set(targets.map(t => t.id)).size).toBe(targets.length);
      return children.find(t => t.title === '订单明细')!.id;
    }
    expect(children).toEqual([expect.objectContaining({ title: '订单明细' })]);
    expect(children[0].id.trim()).not.toBe('');
    return children[0].id;
  }

  async function buttonText(action: Operation, mainId: string) {
    const scope = (action.target ?? mainId) === mainId ? session.page : session.page.frameLocator('iframe');
    return (await recordedButton(scope, action.locator))?.text ?? null;
  }

  async function savedClicks(actions: Operation[], mainId: string, html: string) {
    return Promise.all(actions.map(async action => {
      const target = action.target ?? mainId;
      if (target === mainId) return [target, action.type, await buttonText(action, mainId)];
      const button = await recordedButton(session.page, action.locator, html);
      return [target, action.type, button?.text ?? null];
    }));
  }

  async function roundTrip(steps: Step[]) {
    const draft: Script = { schema: SCRIPT_SCHEMA, app: { name: '仓库主页' }, steps };
    const { json } = await call<{ json: string }>('script.export', { script: draft });
    const script = await call<Script>('script.import', { json });
    expect(script.steps).toEqual(steps);
    return script;
  }

  async function recordOrder(immediately = false) {
    const { page } = session;
    await waitForMain();
    await call('record.start');
    let stopped: { events: Operation[] };
    let main: Target;
    try {
      main = await showDetail(immediately);
      const child = page.frameLocator('iframe');
      await child.getByRole('button', { name: '核对订单' }).click();
      await child.getByRole('button', { name: '确认入库' }).click();
      await page.getByRole('button', { name: '归档' }).click();
    } finally { stopped = await call('record.stop'); }
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    const childId = await detailTarget();
    expect(childId).not.toBe(main.id);
    const nodes = await call<{ name?: string; visible: boolean }[]>('page.snapshot', { targetId: childId });
    expect(nodes.filter(n => n.visible).map(n => n.name)).toContain('订单明细备注');
    await expectOrder();
    for (const actions of [stopped.events, steps]) {
      const actual = await Promise.all(actions.map(async action =>
        [action.target ?? main.id, action.type, await buttonText(action, main.id)]));
      expect.soft(actual).toEqual([
        [main.id, 'click', '查看明细'], [childId, 'click', '核对订单'],
        [childId, 'click', '确认入库'], [main.id, 'click', '归档'],
      ]);
    }
    expect(steps).toHaveLength(4);
    return { script: await roundTrip(steps), childId, mainId: main.id };
  }

  async function expectOrder() {
    const { page } = session;
    expect(await page.locator('ol').textContent()).toBe('仓库主页/查看明细|订单明细/核对订单|订单明细/确认入库|仓库主页/归档|');
    expect(await page.locator('output').textContent()).toBe('down:查看明细|click:查看明细|down:归档|click:归档|');
    expect(await page.frameLocator('iframe').locator('output').textContent()).toBe('down:核对订单|click:核对订单|down:确认入库|click:确认入库|');
  }

  async function resetReceipts() {
    await session.page.evaluate(() => {
      for (const doc of [document, document.querySelector('iframe')!.contentDocument!]) {
        doc.querySelector('output')!.replaceChildren();
        doc.querySelector('ol')!.replaceChildren();
      }
    });
  }

  it('主、子、子、主依序进入稿件，导入后同一页面各动作只执行一次', async () => {
    const { script } = await recordOrder();
    await resetReceipts();
    await call('script.open', { script });
    const result = await call('actions.execute_steps', { script, includeProgress: true });
    await expectOrder();
    expect(result).toMatchObject({ ok: true, progress: Object.fromEntries(script.steps.map(step => [step.id, 'pass'])) });
  }, 45_000);

  it('子页按钮一可操作就立即点击，也应完整记录主、子、子、主', async () => {
    await recordOrder(true);
  }, 45_000);

  it('录制期间连续移除同源子页，清单只保留仍在使用的界面', async () => {
    const { page } = session;
    const retired = new Set<string>();
    const opened: string[] = [];
    await waitForMain();
    await call('record.start');
    let stopped: { events: Operation[] };
    try {
      for (let cycle = 0; cycle < 3; cycle++) {
        const main = await showDetail(true);
        opened.push(main.id);
        await page.frameLocator('iframe').getByLabel('订单明细备注').waitFor();
        const original = page.frame({ name: 'detail' })!;
        const id = await vi.waitFor(detailTarget, { timeout: 4000 });
        expect(id).not.toBe(main.id);
        expect(retired.has(id)).toBe(false);
        await page.locator('iframe').evaluate(frame => frame.remove());
        expect(original.isDetached()).toBe(true);
        expect(page.frames()).toHaveLength(1);
        retired.add(id);
        await vi.waitFor(async () => {
          expect(await call<Target[]>('app.list_targets')).toEqual([
            expect.objectContaining({ id: main.id, type: 'page', isMain: true, title: '仓库主页' }),
          ]);
        }, { timeout: 4000 });
      }
    } finally { stopped = await call('record.stop'); }
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    expect(await page.locator('ol').textContent()).toBe('仓库主页/查看明细|'.repeat(3));
    for (const actions of [stopped.events, steps]) {
      expect(await Promise.all(actions.map(async action =>
        [action.target ?? opened[0], action.type, await buttonText(action, opened[0])])))
        .toEqual(opened.map(id => [id, 'click', '查看明细']));
    }
  }, 45_000);

  it('录制期间重载主页面后，首个主页面点击和新增子页操作各记一次', async () => {
    const { page } = session;
    await waitForMain();
    const [main] = await call<Target[]>('app.list_targets');
    await page.evaluate(() => { document.body.dataset.original = 'yes'; });
    await call('record.start');
    let stopped: { events: Operation[] };
    try {
      await page.reload();
      await page.getByRole('button', { name: '查看明细' }).click();
      const child = page.frameLocator('iframe');
      await child.getByRole('button', { name: '核对订单' }).click();
      await child.getByRole('button', { name: '确认入库' }).click();
      await page.getByRole('button', { name: '归档' }).click();
    } finally { stopped = await call('record.stop'); }
    expect(await page.locator('body').getAttribute('data-original')).toBeNull();
    await expectOrder();
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    const childId = await vi.waitFor(detailTarget, { timeout: 4000 });
    expect(childId).not.toBe(main.id);
    for (const actions of [stopped.events, steps]) {
      const actual = await Promise.all(actions.map(async action =>
        [action.target ?? main.id, action.type, await buttonText(action, main.id)]));
      expect.soft(actual).toEqual([
        [main.id, 'click', '查看明细'], [childId, 'click', '核对订单'],
        [childId, 'click', '确认入库'], [main.id, 'click', '归档'],
      ]);
    }
  }, 45_000);

  async function saveAndLeave(change: string, discoverFirst: boolean) {
    const { page } = session;
    const nested = change === 'removeOuter';
    if (discoverFirst) await waitForMain();
    await page.evaluate(mode => { document.body.dataset.afterSave = mode; }, change);
    await call('record.start');
    let main: Target | undefined;
    let childId: string | undefined;
    let original!: Frame;
    const remember = (frame: Frame) => { original = frame; };
    page.once('frameattached', remember);
    let originalMarkup = warehouse(detail);
    let stopped: { events: Operation[] };
    try {
      const panel = page.frameLocator('iframe');
      const save = (nested ? panel.frameLocator('iframe') : panel).getByRole('button', { name: '保存', exact: true });
      if (discoverFirst) {
        main = await showDetail(true);
        await save.waitFor();
        const detailFrame = page.frame({ name: 'detail' })!;
        if (nested) expect(detailFrame.parentFrame()).toBe(original);
        originalMarkup = await detailFrame.content();
        childId = await vi.waitFor(() => detailTarget(nested), { timeout: 4000 });
        expect(childId).not.toBe(main.id);
      } else {
        await page.getByRole('button', { name: '查看明细' }).click();
      }
      await save.click();
      if (change === 'navigate') await original.waitForURL(receipt);
      await page.getByRole('button', { name: '归档' }).click();
      if (change === 'remove' || nested) {
        expect(original.isDetached()).toBe(true);
        expect(page.frames()).toHaveLength(1);
      } else {
        expect(page.frame({ name: 'detail' })).toBe(original);
        expect(await original.locator('p').textContent()).toBe('订单 A-17 已保存');
      }
    } finally {
      page.off('frameattached', remember);
      stopped = await call('record.stop');
    }
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    expect(await page.locator('data').allTextContents()).toEqual(['订单 A-17 已保存']);
    expect(await page.locator('ol').textContent()).toBe('仓库主页/查看明细|订单明细/保存|仓库主页/归档|');
    expect(await page.locator('output').textContent()).toBe('down:查看明细|click:查看明细|down:归档|click:归档|');
    const mainId = main?.id ?? (await call<Target[]>('app.list_targets')).find(t => t.isMain)?.id;
    if (!mainId) throw new Error('未找到主页面');
    const recordedId = stopped.events[1]?.target;
    if (typeof recordedId !== 'string' || !recordedId.trim()) throw new Error('保存动作应录到有效的详情页编号');
    // 未枚举便离开的文档没有可从外部核对的原编号，只能验证业务动作、两份稿的归属一致性和误投拒绝。
    childId ??= recordedId;
    expect(childId).toMatch(/\S/);
    expect(childId).not.toBe(mainId);
    for (const actions of [stopped.events, steps]) {
      const actual = await savedClicks(actions, mainId, originalMarkup);
      expect.soft(actual).toEqual([
        [mainId, 'click', '查看明细'], [childId, 'click', '保存'], [mainId, 'click', '归档'],
      ]);
    }
    if (change === 'navigate') {
      const save = steps[1];
      expect(save).toMatchObject({ type: 'click', target: childId });
      expect(await buttonText(save, mainId)).toBe('保存');
      const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '仓库主页' }, steps: [save] };
      const result = await call('actions.execute_steps', { script });
      expect.soft(await original.locator('output').textContent()).toBe('');
      expect.soft(await page.locator('output').textContent()).toBe('down:查看明细|click:查看明细|down:归档|click:归档|');
      expect.soft(await page.locator('ol').textContent()).toBe('仓库主页/查看明细|订单明细/保存|仓库主页/归档|');
      expect.soft(result).toMatchObject({
        ok: false, failedStepId: save.id, error: expect.stringMatching(/CDP_TARGET_(?:UNAVAILABLE|NOT_FOUND)\b/),
      });
      await vi.waitFor(async () => {
        const children = (await call<Target[]>('app.list_targets')).filter(t => t.type === 'webview');
        expect(children).toEqual([expect.objectContaining({ title: '保存结果' })]);
        expect(children[0].id).toMatch(/\S/);
        expect(children[0].id).not.toBe(childId);
        expect(children[0].id).not.toBe(mainId);
      }, { timeout: 4000 });
    }
  }

  it.each(['remove', 'navigate'])('子页首次保存时立即离开明细页 (%s)，保留原子页的点击', async change => {
    await saveAndLeave(change, true);
  }, 45_000);

  it('内层明细保存时同步移除整个外层面板，保存点击仍归属原明细页', async () => {
    await saveAndLeave('removeOuter', true);
  }, 45_000);

  it.each(['remove', 'navigate'])('未读取清单直接保存并离开明细页 (%s)，两个录制结果使用同一子页', async change => {
    await saveAndLeave(change, false);
  }, 45_000);

  it('未读取清单时先后打开并立即关闭两个同址明细页，保存分属不同页面且不能改投主页', async () => {
    const { page } = session;
    await page.evaluate(() => { document.body.dataset.afterSave = 'remove'; });
    const opened = new Set<Frame>();
    const remember = (frame: Frame) => { opened.add(frame); };
    let stopped: { events: Operation[] };
    await call('record.start');
    page.on('frameattached', remember);
    try {
      for (let i = 0; i < 2; i++) {
        await page.getByRole('button', { name: '查看明细' }).click();
        await page.frameLocator('iframe').getByRole('button', { name: '保存', exact: true }).click();
        expect(page.frames()).toHaveLength(1);
      }
    } finally {
      page.off('frameattached', remember);
      stopped = await call('record.stop');
    }
    expect(opened.size).toBe(2);
    for (const frame of opened) expect(frame.isDetached()).toBe(true);
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    const main = (await call<Target[]>('app.list_targets')).find(t => t.isMain);
    if (!main) throw new Error('未找到主页面');
    const ids = [stopped.events[1]?.target, stopped.events[3]?.target];
    for (const id of ids) expect(id).toMatch(/\S/);
    expect(new Set([main.id, ...ids]).size).toBe(3);
    for (const actions of [stopped.events, steps]) {
      expect(await savedClicks(actions, main.id, warehouse(detail))).toEqual(
        ids.flatMap(id => [[main.id, 'click', '查看明细'], [id, 'click', '保存']]));
    }
    for (const save of [steps[1], steps[3]]) {
      const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '仓库主页' }, steps: [save] };
      expect(await call('actions.execute_steps', { script })).toMatchObject({
        ok: false, failedStepId: save.id, error: expect.stringMatching(/CDP_TARGET_(?:UNAVAILABLE|NOT_FOUND)\b/),
      });
    }
    expect(await page.locator('data').allTextContents()).toEqual(['订单 A-17 已保存', '订单 A-17 已保存']);
    expect(await page.locator('ol').textContent()).toBe('仓库主页/查看明细|订单明细/保存|'.repeat(2));
    expect(await page.locator('output').textContent()).toBe('down:查看明细|click:查看明细|'.repeat(2));
  }, 45_000);

  it('停录后不再读取子页输入，重启只记录本轮编辑', async () => {
    const { page } = session;
    const field = page.frameLocator('iframe').getByLabel('订单明细备注');
    const reads = () => field.getAttribute('data-reads').then(Number);
    await waitForMain();
    await call('record.start');
    let first: { events: Operation[] };
    let main: Target;
    try {
      main = await showDetail();
      await field.focus();
      await page.keyboard.insertText('first');
    } finally { first = await call('record.stop'); }
    const initial = await call<{ steps: Step[] }>('record.get_steps');
    const childId = await detailTarget();
    expect(await field.inputValue()).toBe('first');
    for (const actions of [first.events, initial.steps]) {
      expect.soft(actions.map(a => [a.target ?? main.id, a.type, a.params?.value])).toEqual([
        [main.id, 'click', undefined], [childId, 'fill', 'first'],
      ]);
    }
    const stoppedReads = await reads();
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.insertText('outside');
    await page.keyboard.press('Tab');
    expect(await reads()).toBe(stoppedReads);
    expect(await field.inputValue()).toBe('outside');
    await field.focus();
    const beforeRestart = await reads();
    await call('record.start');
    let stopped: { events: Operation[] };
    try {
      await page.keyboard.press('ControlOrMeta+a');
      await page.keyboard.insertText('current');
    } finally { stopped = await call('record.stop'); }
    expect(await reads()).toBeGreaterThan(beforeRestart);
    expect(await field.inputValue()).toBe('current');
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    for (const actions of [stopped.events, steps]) {
      expect(actions.map(a => [a.target, a.type, a.params?.value])).toEqual([[childId, 'fill', 'current']]);
    }

    for (const [recorded, expected] of [[initial.steps, 'first'], [steps, 'current']] as const) {
      const script = await roundTrip(recorded);
      await call('script.open', { script });
      await page.evaluate(() => {
        const host = document.querySelector('input')!;
        const child = document.querySelector('iframe')!.contentDocument!.querySelector('input')!;
        host.value = 'preserve';
        child.value = '';
        host.dataset.inputs = child.dataset.inputs = '0';
      });
      const result = await call('actions.execute_steps', { script });
      const host = page.getByLabel('仓库主页备注');
      expect([await field.inputValue(), await field.getAttribute('data-inputs')]).toEqual([expected, '1']);
      expect([await host.inputValue(), await host.getAttribute('data-inputs')]).toEqual(['preserve', '0']);
      expect(result).toMatchObject({ ok: true });
    }
  }, 45_000);

  it.each(['同名同址重建', '导航到外源'])('%s后旧录制不得向新内容或主页面派发', async change => {
    const { script, childId, mainId } = await recordOrder();
    const { page } = session;
    await resetReceipts();
    const old = page.frame({ name: 'detail' })!;
    const oldClick = { ...script, steps: [script.steps[2]] };
    await call('script.open', { script: oldClick });
    if (change === '同名同址重建') {
      await page.locator('iframe').evaluate(frame => frame.replaceWith(frame.cloneNode(true)));
      await page.frameLocator('iframe').getByLabel('订单明细备注').waitFor();
      expect(old.isDetached()).toBe(true);
    } else {
      await old.goto(external);
      expect(page.frame({ name: 'detail' })).toBe(old);
      expect(await old.title()).toBe('外部明细');
    }
    const result = await call('actions.execute_steps', { script: oldClick });
    expect(await page.locator('output').textContent()).toBe('');
    expect(await page.frameLocator('iframe').locator('output').textContent()).toBe('');
    // A stale binding can fail the same-origin check before the next target refresh removes it.
    const staleTarget = /CDP_TARGET_(?:UNAVAILABLE|NOT_FOUND)\b/;
    expect(result).toMatchObject({
      ok: false, failedStepId: oldClick.steps[0].id, error: expect.stringMatching(staleTarget),
    });
    await expect(call('page.snapshot', { targetId: childId })).rejects.toThrow(staleTarget);
    const host = await call<{ name?: string; visible: boolean }[]>('page.snapshot', { targetId: mainId });
    expect(host.filter(n => n.visible).map(n => n.name)).toContain('仓库主页备注');
  }, 45_000);
});
