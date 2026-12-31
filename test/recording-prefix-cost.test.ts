// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { InteractionEvent } from '../src/recorder/recorder';
import type { Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('UC-05 已选中旧步骤时开录，新增动作在停录前后均唯一选中并显示自己的配图', async () => {
  const app = await bootAppFixture();
  const png = (color: string) => readFileSync('test/fixtures/independent-png/' + color + '-2x1-stored.png').toString('base64');
  const old = 'data:image/png;base64,' + png('red');
  const steps: Step[] = ['open', 'check'].map(id => ({ id, type: 'click', source: 'agent', locator: { testId: id } }));
  await app.load({ schema: 'electron-auto-test/step/v2', app: { name: '审批' }, steps, shots: { open: old, check: old } });
  const cards = () => Array.from(document.querySelectorAll<HTMLElement>('#app [data-cfg-node]'));
  const preview = () => ({
    selected: cards().filter(card => card.dataset.cfgSelected === 'true').map(card => card.dataset.cfgNode),
    step: document.querySelector<HTMLElement>('[data-stage]')?.dataset.previewStep,
    images: Array.from(document.querySelectorAll('[data-stage] img'), img => img.getAttribute('src')),
  });
  cards()[0].click();
  await vi.waitFor(() => expect(preview()).toEqual({ selected: ['open'], step: 'open', images: [old] }));
  await app.startRecording();
  app.state.screenshotBase64 = png('blue');
  const submit: InteractionEvent = { type: 'click', target: 'main', locator: { testId: 'submit' } };
  app.recording(submit);
  await vi.waitFor(() => expect(cards()[2]?.dataset.cfgShot).toBe('has'));
  const id = cards()[2].dataset.cfgNode!;
  expect(id).toBeTruthy();
  expect(['open', 'check']).not.toContain(id);
  const expected = { selected: [id], step: id, images: ['data:image/png;base64,' + app.state.screenshotBase64] };
  expect.soft(preview(), '录制中').toEqual(expected);
  await app.stopRecording([submit]);
  expect(preview(), '停录后').toEqual(expected);
  expect((await app.runPayload()).steps).toMatchObject([...steps, { ...submit, id, source: 'recorded' }]);
});

it.each(['平铺', '顺序组'])('UC-05 %s长稿连续追加与合并输入不逐次遍历旧步骤，已取快照和原稿保持不变', async layout => {
  const app = await bootAppFixture();
  const { UiShell } = await import('../src/ui/shell');
  // 通过一次真实载入取得工作台实例，保留 loadScript 收到的原始对象供停录后核对。
  let shell!: InstanceType<typeof UiShell>;
  const loadScript = UiShell.prototype.loadScript;
  const load = vi.spyOn(UiShell.prototype, 'loadScript').mockImplementationOnce(function (
    this: InstanceType<typeof UiShell>, ...args: Parameters<typeof loadScript>
  ) {
    shell = this;
    return loadScript.apply(this, args);
  });
  const source: Script = { schema: 'electron-auto-test/step/v2', app: { name: '审批' }, steps: [] };
  await app.load(source);
  load.mockRestore();
  const grouped = layout === '顺序组';
  const count = grouped ? 520 : 512;
  const leaves: Step[] = Array.from({ length: count }, (_, i) => ({
    id: 'old-' + i, type: 'click', source: 'agent', locator: { testId: 'old-' + i },
  }));
  source.steps = grouped ? [{
    id: 'batch', type: 'repeat', source: 'agent', control: { kind: 'sequence', name: '初审' }, children: leaves,
  }] : leaves;
  const original = structuredClone(source);
  const roots = original.steps.length;
  const oldLeaves = (script: Script) => grouped ? script.steps[0].children! : script.steps.slice(0, count);
  const oldIds = oldLeaves(original).map(step => step.id);
  const order = grouped ? ['batch', ...oldIds] : oldIds;
  shell.loadScript(source);
  await app.startRecording();

  // 在载入和开录后安装探针，避免对已被工作台复制过的源稿计数。
  const touched = new Set<number>();
  for (const [index, step] of oldLeaves(shell.getScript()).entries()) {
    for (const field of ['id', 'type', 'source', 'locator'] as const) {
      const value = step[field];
      Object.defineProperty(step, field, { enumerable: true, configurable: true,
        get() { touched.add(index); return value; } });
    }
  }
  const readSnapshot = () => {
    touched.clear();
    const script = shell.getScript();
    expect(oldLeaves(script).map(step => step.id)).toEqual(oldIds);
    expect(touched.size, '独立读取整段旧稿时，探针必须仍能观测所有旧步骤').toBe(count);
    return script;
  };
  readSnapshot();

  const checkLastPage = (steps: Step[], label: string) => {
    const all = [...order, ...steps.slice(roots).map(step => step.id)];
    const pager = document.querySelector<HTMLElement>('#app [data-step-pages]')!;
    expect(pager.closest('[hidden]')).toBeNull();
    const range = pager.textContent?.match(new RegExp('(\\d+)\\D+(\\d+)\\D+' + all.length + '(?!\\d)'));
    expect(range, pager.textContent ?? '').toBeTruthy();
    const first = Number(range![1]);
    expect(Number(range![2])).toBe(all.length);
    expect(first).toBeGreaterThan(0);
    expect(all.length - first + 1).toBeLessThanOrEqual(128);
    const expected = all.slice(first - 1);
    // 只在页首仍为组内旧步骤时保留续页祖先。新录制的动作均应在组外。
    if (grouped && first > 1 && first <= order.length) expected.unshift('batch');
    const cards = Array.from(document.querySelectorAll<HTMLElement>('#app [data-cfg-node]'));
    expect(cards.map(card => card.dataset.cfgNode)).toEqual(expected);
    expect(cards.some(card => card.closest('[hidden], [aria-hidden="true"], [data-cfg-collapsed="true"]'))).toBe(false);
    expect(cards.map(card => card.parentElement?.closest<HTMLElement>('[data-cfg-node]')?.dataset.cfgNode))
      .toEqual(expected.map(id => grouped && id.startsWith('old-') ? 'batch' : undefined));
    expect(cards.filter(card => card.dataset.cfgSelected === 'true').map(card => card.dataset.cfgNode)).toEqual([all.at(-1)]);
    expect(cards.at(-1)?.textContent).toContain(label);
  };
  // 每个事件只数触及的不同旧步骤，允许两次整稿初始化及每次读取一页。
  // 只复制数组引用、完全不读步骤字段的开销不在这个计数内。
  const record = async (events: InteractionEvent[]) => {
    const visits: number[] = [];
    for (const event of events) {
      touched.clear();
      app.recording(event);
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      visits.push(touched.size);
    }
    expect.soft(visits.reduce((total, n) => total + n, 0), '每次触及的旧步骤数 ' + visits)
      .toBeLessThanOrEqual(2 * count + 128 * events.length);
  };
  const click = (name: string): InteractionEvent => ({ type: 'click', target: 'main', locator: { role: 'button', name } });
  const fill = (value: string): InteractionEvent => ({
    type: 'fill', target: 'main', locator: { testId: 'subject' }, params: { value },
  });
  const clicks = Array.from({ length: 12 }, (_, i) => click('打开-' + i));
  await record([...clicks, fill('初稿')]);
  const snapshot = readSnapshot();
  const saved = structuredClone(snapshot);
  const inputId = snapshot.steps.at(-1)!.id;
  expect(snapshot.steps.slice(roots)).toMatchObject([...clicks, fill('初稿')]);
  checkLastPage(snapshot.steps, '初稿');
  const edits = Array.from({ length: 12 }, (_, i) => fill('修订-' + i));
  await record(edits);
  const merged = readSnapshot();
  expect(merged.steps.at(-1)).toMatchObject({ ...edits.at(-1), id: inputId });
  checkLastPage(merged.steps, '修订-11');

  // 组和子步骤占 521 个位置，先录满第 5 页，再以提交动作进入新页。
  const extra = grouped ? Array.from({ length: 5 * 128 - order.length - clicks.length - 1 },
    (_, i) => click('复核-' + i)) : [];
  if (extra.length) {
    await record(extra);
    checkLastPage(readSnapshot().steps, extra.at(-1)!.locator!.name!);
  }
  const submit = click('提交');
  app.recording(submit);
  const history = [...clicks, edits.at(-1)!, ...extra, submit];
  const live = shell.getScript().steps;
  const ids = live.map(step => step.id);
  expect(live.slice(0, roots)).toEqual(original.steps);
  expect(live.slice(roots)).toMatchObject(history);
  expect(ids.slice(0, saved.steps.length)).toEqual(saved.steps.map(step => step.id));
  expect(new Set([...order, ...ids.slice(roots)]).size).toBe(order.length + history.length);
  checkLastPage(live, '提交');
  await app.stopRecording(history);
  checkLastPage(live, '提交');
  const payload = await app.runPayload();
  expect(payload.steps.slice(0, roots)).toEqual(original.steps);
  expect(payload.steps.slice(roots)).toMatchObject(history.map(event => ({ ...event, source: 'recorded' })));
  expect(payload.steps.map(step => step.id)).toEqual(ids);
  expect(source).toEqual(original);
  expect(snapshot).toEqual(saved);
}, 30_000);
