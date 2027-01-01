import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { runCli } from '../src/cli';
import { runScript } from '../src/executor/executor';
import { importScript } from '../src/script/io';
import { KernelSession } from '../src/session/kernel-session';
import type { Script, Step } from '../src/types/step';
import { assertRunnableScript, type BridgeAdapter } from '../src/ui/bridge-server';
import { ContextFixture } from './helpers/independent-default-operation-context';
import { contractDom } from './helpers/independent-ui-contract';

const marker = '订单 A17 & <加急>';
const detail = { frameText: '  ' + marker + '  ', timeoutMs: 3000 };
const lastShot = 'data:image/png;base64,' + readFileSync('test/fixtures/independent-png/blue-2x1-stored.png').toString('base64');
const host = { id: 'main', type: 'page', title: '订单', isMain: true };
const click = (id: string) => ({ id, type: 'click', source: 'agent', locator: { role: 'button', name: id } } as const);
const approval = { ...click('approve'), target: detail };
const condition = { kind: 'exists', locator: { testId: 'pending' } } as const;
const branch = (child: unknown) => ({
  id: 'choice', type: 'wait', source: 'agent', control: { kind: 'if', condition }, children: [child],
});
// These inputs include deliberately malformed JSON values at the Script boundary.
const script = (...steps: unknown[]): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '审核' }, steps: steps as Step[],
});

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

// This adapter can act on the host, but has no ability to resolve same-origin details.
// Let it accept any selection and return a plausible picture to expose unsafe fallbacks.
function hostOnly() {
  const selected = vi.fn();
  const dispatch = vi.fn(async () => {});
  const read = vi.fn(async () => null);
  const photo = vi.fn(async () => Buffer.from('main window'));
  const unexpected = () => { throw new Error('Unexpected operation'); };
  const adapter: BridgeAdapter = {
    connect: vi.fn(), disconnect: vi.fn(), listTargets: () => [host], selectTarget: selected,
    getConnectionState: () => ({ connected: true, connectedPort: 9123 }),
    click: dispatch, query: read, screenshot: photo, captureRunScene: photo, captureClickScene: photo,
    playback: (draft, onStep, fromStepId) => runCli({ adapter, script: draft, onStep, fromStepId }),
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected, eval: unexpected, snapshot: unexpected,
    locateVisual: unexpected, startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  return { adapter, selected, dispatch, read, photo };
}

describe('按业务行指定详情子页的整稿校验', () => {
  it.each([{ frameText: marker }, detail, { frameText: marker, timeoutMs: 1 }, { frameText: marker, timeoutMs: 60000 }])(
    '导入并保留原稿 %j', target => {
      const input = script({ ...approval, target }, {
        ...branch(click('enter')), target,
      }, {
        id: 'check', type: 'repeat', source: 'agent', target,
        control: { kind: 'while', condition, loopCount: 2 }, children: [click('send')],
      });
      const imported = importScript(JSON.stringify(input));
      assertRunnableScript(imported);
      expect(imported).toEqual(input);
    },
  );

  it.each([
    null, false, 17, [], {}, { timeoutMs: 10 }, { frameText: null }, { frameText: 17 }, { frameText: '' },
    { frameText: ' \t ' }, { frameText: '订单\nA17' }, { frameText: '订单\rA17' },
    { frameText: '订单\u2028A17' }, { frameText: '订单\u2029A17' },
    { ...detail, targetId: 'main' }, { ...detail, extra: false },
    ...[null, false, '3000', -1, 0, 1.5, 60001, Infinity, NaN].map(timeoutMs => ({ ...detail, timeoutMs })),
  ].map(target => ({ target })))('未选分支中的错误目标 $target 在前序点击之前拒绝', async ({ target }) => {
    const input = script(click('open'), branch({ ...approval, target }));
    const f = hostOnly();
    expect(() => importScript(JSON.stringify(input))).toThrow();
    expect(() => assertRunnableScript(input)).toThrow();
    await expect(runScript(f.adapter, input)).rejects.toMatchObject({ stepId: 'approve' });
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.read).not.toHaveBeenCalled();
    expect(f.photo).not.toHaveBeenCalled();
  });
});

describe('目标只在走到步骤时解析', () => {
  it('未选分支跳过详情页，前后主窗动作各执行一次', async () => {
    const f = hostOnly();
    const input = script(click('open'), branch(approval), click('close'));
    await runScript(f.adapter, input);
    expect(f.read.mock.calls).toEqual([[condition.locator]]);
    expect(f.dispatch.mock.calls).toEqual([[click('open').locator], [click('close').locator]]);
    expect(f.selected.mock.calls.filter(([id]) => id !== host.id)).toEqual([]);
  });

  it.each([
    approval,
    { ...branch(click('then')), target: detail, children: [click('then'), click('else')] },
    { id: 'check', type: 'repeat', source: 'agent', target: detail,
      control: { kind: 'while', condition, loopCount: 2 }, children: [click('send')] },
  ])('缺少选页能力时在 $id 失败，不在主窗判断、点击或拍摄', async step => {
    const f = hostOnly();
    const session = new KernelSession(f.adapter, () => {});
    onTestFinished(() => session.dispose());
    const result = await session.playback(script(step, click('after')));
    expect(result).toMatchObject({ ok: false, failedStepId: step.id });
    expect(session.state.run?.steps).toEqual({ [step.id]: 'fail' });
    expect(session.state.run?.failure?.pngBase64).toBeUndefined();
    expect(session.state.script?.shots?.[step.id]).toBeUndefined();
    expect(f.selected.mock.calls.filter(([id]) => id !== host.id)).toEqual([]);
    expect(f.read).not.toHaveBeenCalled();
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(f.photo).not.toHaveBeenCalled();
  });

  it.each([
    { label: '原有脚本', target: 'B' },
    { label: '含未走详情页的混合脚本', target: detail },
  ])('$label 中字符串编号仍指向原页，省略目标仍回主窗', async ({ target }) => {
    const f = new ContextFixture();
    onTestFinished(() => f.stop());
    await f.start();
    const manage = { ...click('manage'), locator: { css: '#manage' } };
    const input = script({ ...manage, id: 'legacy', target: 'B' }, branch({ ...approval, target }), manage);
    await f.observe('B');
    const result = await f.session.playback(importScript(JSON.stringify(input)));
    expect(result).toMatchObject({ ok: true });
    expect(f.trace.filter(event => event.operation === 'business-click').map(event => event.object)).toEqual(['B', 'A']);
    expect(f.counts()).toEqual({ A: 1, B: 1 });
    expect(f.session.state.run?.steps).toEqual({ legacy: 'pass', choice: 'pass', manage: 'pass' });
  });
});

async function workbench() {
  const app = await contractDom(2, undefined, { listedTargets: Promise.resolve([host]) });
  onTestFinished(() => app.close());
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  const card = (id: string) => app.document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`);
  const select = async (id: string) => {
    await vi.waitFor(() => expect(card(id)).toBeTruthy());
    card(id)!.click();
  };
  return { ...app, card, select };
}

function displayedText(element: Element): string {
  for (let node: Element | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (node.matches('[hidden], input[type="hidden"], script, style, details:not([open]) > :not(summary)') ||
        style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' ||
        style.opacity === '0' || style.contentVisibility === 'hidden') return '';
  }
  if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return element.value;
  return Array.from(element.childNodes).map(node => node instanceof Element ? displayedText(node) : node.textContent).join('');
}

const replayCue = /回放|重放|重跑|跑到|(?<!未)(?:运行|执行)(?!条件)/;

function expectCaptureOnRun(doc: Document) {
  const stage = doc.querySelector('[data-stage]')!;
  expect.soft(stage.querySelector('img')).toBeNull();
  const notice = displayedText(stage);
  expect.soft(notice).not.toMatch(/正在[^。！？]*(?:获取|截|采集|加载|拍)|(?:获取|采集|加载|拍摄)中/);
  expect.soft(notice).toMatch(replayCue);
  expect.soft(notice).toMatch(/采集|截图|拍|获取|配图|补图|捕获|画面|步骤图|图片/);
}

describe('工作台中的详情页目标', () => {
  it('改名使旧定位图失效时提示在实际运行时采集', async () => {
    const app = await workbench();
    app.import({ ...script(approval), shots: { approve: lastShot } });
    await app.select('approve');
    expect(app.document.querySelector('[data-stage] img')?.getAttribute('src')).toBe(lastShot);
    app.click('edit');
    app.set('locator.name', '提交复核');
    app.click('save-edit');
    const exported = await app.exported();
    expect(exported.steps).toEqual([{ ...approval, locator: { ...approval.locator, name: '提交复核' } }]);
    expect(exported.shots?.approve).toBeUndefined();
    expect(app.requests.filter(request => ['screenshot', 'captureStepShot'].includes(request.method))).toEqual([]);
    expectCaptureOnRun(app.document);
  });

  it.each(['if', 'while', 'assert', 'waitUntil'])('点选修正 %s 定位时不把业务行换成临时编号', async kind => {
    const app = await workbench();
    const old = { css: '#old', name: '原审核状态', role: 'status' };
    const picked = { css: '#receipt', name: '新审核状态', role: 'status' };
    const grouped = kind === 'if' || kind === 'while';
    const step = (locator: typeof old) => {
      const subject = { kind: 'textContains', locator, value: '待复核', waitMs: 150 };
      const binding = { id: 'review', source: 'agent', target: detail };
      if (grouped) return {
        ...binding, type: kind === 'while' ? 'repeat' : 'wait',
        control: { kind, condition: subject, ...(kind === 'while' ? { loopCount: 3 } : {}) },
        children: [approval],
      };
      return { ...binding, type: kind,
        params: { assertion: subject, ...(kind === 'waitUntil' ? { timeoutMs: 7240 } : {}) } };
    };
    app.import({ ...script(step(old)), ...(!grouped ? { shots: { review: lastShot } } : {}) });
    await app.select('review');
    const image = () => app.document.querySelector('[data-stage] img')?.getAttribute('src');
    if (!grouped) expect(image()).toBe(lastShot);
    app.click('edit');
    app.click('pick');
    const starts = () => app.requests.filter(request => ['startPick', 'startScopedPick'].includes(request.method))
      .map(({ method, args }) => ({ method, args }));
    await vi.waitFor(() => expect(starts()).toHaveLength(1));
    expect(starts()).toStrictEqual([{ method: 'startScopedPick', args: [{ frameText: detail.frameText }] }]);
    app.emit('pick', { targetId: 'temporary-child-79', locator: picked });
    await vi.waitFor(() => expect(displayedText(app.document.querySelector('[data-edit-area]')!)).toContain(picked.name));
    const notices = () => Array.from(app.document.querySelectorAll(
      '[data-edit-area], [role="alert"], [role="status"], [aria-live], [data-save-notice], [data-banner]',
    ), displayedText);
    const afterPick = notices();
    expect((await app.exported()).steps).toEqual([step(old)]);
    app.click('save-edit');
    const exported = await app.exported();
    expect.soft(exported.steps).toEqual([step(picked)]);
    const messages = [...afterPick, ...notices()];
    expect.soft(messages.some(message => replayCue.test(message) && (
      message.includes(marker) || /业务行|业务标识|标识行|业务文本|标识文字|原有标识|原标识/.test(message)
    )), messages.join('\n')).toBe(true);
    expect.soft(app.requests.filter(request => ['screenshot', 'captureStepShot', 'playback'].includes(request.method))).toEqual([]);
    if (!grouped) {
      expect.soft(exported.shots?.review).toBeUndefined();
      expectCaptureOnRun(app.document);
    }
  });

  it('文件导入、查看、改名、保存、导出再导入，发起回放仍传递原业务行和期限', async () => {
    const app = await workbench();
    app.import(script(approval));
    await app.select('approve');
    app.click('edit');
    for (const summary of app.document.querySelectorAll<HTMLElement>('details:not([open]) > summary')) summary.click();
    const text = [app.card('approve')!, app.document.querySelector('[data-edit-area]')!].map(displayedText).join(' ');
    expect.soft(text).toContain(marker);
    expect.soft(text).not.toContain('[object Object]');
    app.set('locator.name', '确认审核');
    app.click('save-edit');
    const edited = { ...approval, locator: { ...approval.locator, name: '确认审核' } };
    const exported = await app.exported();
    expect(exported.steps).toEqual([edited]);
    expect(exported.shots?.approve).toBeUndefined();
    expect(app.document.querySelector('[data-stage] img')).toBeNull();

    // Replace the draft before re-import so ignoring the second import cannot pass.
    app.import(script(click('another')));
    await app.select('another');
    app.import(exported);
    await app.select('approve');
    expect(app.card('approve')?.textContent).toContain('确认审核');
    expect((await app.exported()).steps).toEqual([edited]);
    const f = hostOnly();
    app.setPlaybackHandler(received => runCli({ adapter: f.adapter, script: received }));
    app.click('run-all');
    await vi.waitFor(() => expect(app.card('approve')?.dataset.cfgStatus).toBe('fail'));
    expect(app.requests.filter(request => request.method === 'playback').map(request => request.args[0].steps)).toEqual([[edited]]);
    expect(f.dispatch).not.toHaveBeenCalled();
    expect(app.requests.filter(request => ['screenshot', 'captureStepShot'].includes(request.method))).toEqual([]);
    expect(app.document.querySelector('[data-stage] img')).toBeNull();
  });

  it('Agent 打开草稿时只给普通主窗步骤补图，详情步骤保持无图', async () => {
    const app = await workbench();
    const main = { ...click('home'), target: host.id };
    const draft = script(approval, main);
    app.emit('load-script', draft);
    app.emit('session-state', { sessionId: 'owned-ui-contract', revision: 2, connected: true, mode: 'idle',
      targets: [host], script: draft });
    await app.select('home');
    await vi.waitFor(() => expect(app.document.querySelector('[data-stage][data-preview-step="home"] img')).toBeTruthy());
    await app.select('approve');
    const exported = await app.exported();
    expect(exported.steps).toEqual(draft.steps);
    expect(exported.shots?.home).toMatch(/^data:image\/png;base64,/);
    expect(exported.shots?.approve).toBeUndefined();
    expect(app.document.querySelector('[data-stage] img')).toBeNull();
    expect(app.requests.filter(request => request.method === 'screenshot')).toEqual([]);
    expect(app.requests.filter(request => request.method === 'captureStepShot').map(request => request.args))
      .toEqual([[{ target: host.id, highlight: main.locator }]]);
  });
});
