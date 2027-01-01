// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import type { InteractionEvent } from '../src/recorder/recorder';
import type { Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

type App = Awaited<ReturnType<typeof bootAppFixture>>;
type Check = 'wait' | 'waitUntil' | 'assert';
const cards = () => Array.from(document.querySelectorAll<HTMLElement>('#app [data-cfg-top][data-cfg-node]'));
const area = '[data-detail-open="true"] [data-edit-area]';
const fill: InteractionEvent = { type: 'fill', target: 'main', locator: { testId: 'memo' }, params: { value: '录入内容' } };
const submit: InteractionEvent = { type: 'click', target: 'main', locator: { testId: 'submit' } };
const picture = readFileSync('test/fixtures/independent-png/blue-2x1-stored.png').toString('base64');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function studio() {
  const app = await bootAppFixture();
  app.state.screenshotBase64 = picture;
  const files = new Map<string, Blob>();
  const downloads: Blob[] = [];
  let serial = 0;
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(file: Blob) {
      const url = 'blob:inspection-' + ++serial;
      files.set(url, file);
      return url;
    }
    static revokeObjectURL(url: string) { files.delete(url); }
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    if (this.hasAttribute('download')) downloads.push(files.get(this.href)!);
  });
  async function exported(): Promise<Script> {
    const index = downloads.length;
    app.click('export');
    await vi.waitFor(() => expect(downloads).toHaveLength(index + 1));
    const reader = new FileReader();
    const json = await new Promise<string>((resolve, reject) => {
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsText(downloads[index]);
    });
    return JSON.parse(json);
  }
  return { ...app, exported };
}

const hidden = '[hidden],[inert],[aria-hidden="true"],details:not([open])';

function expandDetails() {
  for (const summary of document.querySelectorAll<HTMLElement>(area + ' details:not([open]) > summary')) {
    if (!summary.closest('[hidden],[inert],[aria-hidden="true"]')) summary.click();
  }
}

function editableActionFields() {
  expandDetails();
  // 检查对象使用 assertion.locator.*，不能把它与动作定位 locator.* 混为一谈。
  return Array.from(document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    area + ' :is([data-edit-field="params.value"],[data-edit-field^="locator."]):enabled:not([readonly])',
  )).filter(input => !input.closest(hidden) && input.type !== 'hidden');
}

function field(path: string) {
  expandDetails();
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
    area + ' [data-edit-field="' + path + '"]');
  expect(input?.matches(':enabled:not([readonly])'), '详情保留可编辑的 ' + path).toBe(true);
  expect(input!.closest(hidden)).toBeNull();
  return input!;
}

function enter(path: string, value: string) {
  const input = field(path);
  input.value = value;
  expect(input.value).toBe(value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  if (input instanceof HTMLSelectElement) input.dispatchEvent(new Event('change', { bubbles: true }));
}

function insert(app: App, type: Check, previousCount = 0) {
  expect(cards()).toHaveLength(previousCount);
  app.click('insert');
  const item = document.querySelector<HTMLButtonElement>('[data-insert-type="' + type + '"]');
  expect(item?.matches(':enabled')).toBe(true);
  item!.click();
  expect(cards()).toHaveLength(previousCount + 1);
  expect(document.querySelector(area + ' [data-action="save-edit"]:enabled')).toBeTruthy();
}

function expectNoExecution(app: App) {
  expect(app.requests.filter(r => /^(playback|fill|click|select|selectFile|hover|startPick|startScopedPick)$/.test(r.method))).toEqual([]);
}

// 组名和录制元数据由工作台生成。执行内容按用户填写的检查和实际送入的事件逐字段比对，
// 不从待验的导出稿复制动作，否则多出的后置校验、执行条件或子步骤也会被当成预期。
function atomicContent({ control, meta: _meta, ...step }: Step) {
  if (control) {
    const { name: _name, ...execution } = control;
    expect(execution).toEqual({ kind: 'sequence' });
  }
  return step;
}

it('UC-05 停录只补全末次输入时，原卡片文案和导出同步更新，不能多出一步', async () => {
  const app = await studio();
  const partial: InteractionEvent = { ...fill, params: { value: '签收' } };
  const complete: InteractionEvent = { ...fill, params: { value: '签收确认' } };
  const caption = () => {
    expect(document.querySelectorAll('#app [data-cfg-node]')).toHaveLength(1);
    const labels = cards()[0].querySelectorAll<HTMLElement>('[data-locator-text]');
    expect(labels).toHaveLength(1);
    expect(labels[0].closest(hidden)).toBeNull();
    return labels[0].textContent ?? '';
  };
  await app.startRecording();
  try {
    app.recording(partial);
    await vi.waitFor(() => expect(caption()).toContain('签收'));
    expect(caption()).not.toContain('签收确认');
    const id = cards()[0].dataset.cfgNode!;
    expect(id).toMatch(/\S/);
    expect((await app.exported()).steps.map(atomicContent)).toEqual([{ ...partial, id, source: 'recorded' }]);
    await app.stopRecording([complete]);
    // 导出、改选或打开详情都可能再次触发渲染。先观察停录本身更新的同一张卡片。
    try {
      await vi.waitFor(() => {
        expect(cards().map(card => card.dataset.cfgNode)).toEqual([id]);
        expect(caption()).toContain('签收确认');
        expect(caption()).not.toMatch(/签收(?!确认)/);
      });
    } finally {
      expect((await app.exported()).steps.map(atomicContent)).toEqual([{ ...complete, id, source: 'recorded' }]);
    }
    expectNoExecution(app);
  } finally {
    if (document.querySelector('[data-action="toggle-record"][data-recording="true"]')) await app.stopRecording([complete]);
  }
});

it.each([
  { receipt: '成功', value: '731', prefix: '空稿' },
  { receipt: '失败', value: '731', prefix: '空稿' },
  { receipt: '成功', value: '', prefix: '空稿' },
  { receipt: '失败', value: '', prefix: '空稿' },
  { receipt: '成功', value: '731', prefix: '已有输入' },
  { receipt: '失败', value: '731', prefix: '已有输入' },
])('UC-08B $prefix 录制中等待改为 "$value" 未确认，停录$receipt 后保留输入且不运行旧稿', async ({ receipt, value, prefix }) => {
  const app = await studio();
  const duration = 'params.durationMs';
  const events = prefix === '已有输入' ? [fill] : [];
  const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const notices = () => [
    ...alert.mock.calls.map(args => String(args[0])),
    ...Array.from(document.querySelectorAll(
      '[role="alert"],[role="status"],[aria-live],[data-banner],[data-edit-error],[data-run-notice],[data-recording-banner]',
    )).filter(node => {
      if (node.closest(hidden)) return false;
      for (let parent: Element | null = node; parent; parent = parent.parentElement) {
        const style = getComputedStyle(parent);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      }
      return true;
    }).map(node => node.textContent?.trim() ?? ''),
  ];
  const feedback = async (before: string[], message: RegExp) => {
    await vi.waitFor(() => expect(notices().filter(text => !before.includes(text)).join(' ')).toMatch(message));
  };
  await app.startRecording();
  try {
    for (const event of events) app.recording(event);
    await vi.waitFor(() => expect(cards()).toHaveLength(events.length));
    const recorded = events.map((event, index) => ({ ...event, source: 'recorded', id: cards()[index].dataset.cfgNode! }));
    for (const action of recorded) expect(action.id).toMatch(/\S/);
    insert(app, 'wait', events.length);
    const id = cards()[events.length].dataset.cfgNode!;
    expect(id).toMatch(/\S/);
    expect(recorded.map(action => action.id)).not.toContain(id);
    if (!value) {
      // 从明确的非零时长开始，避免误存为 0 与原值相同。
      enter(duration, '438');
      app.click('save-edit');
    }
    const before = await app.exported();
    expect(before.steps).toHaveLength(events.length + 1);
    expect(before.steps.slice(0, events.length).map(atomicContent)).toEqual(recorded);
    const wait = before.steps[events.length];
    expect(wait).toMatchObject({ type: 'wait', source: 'manual', id });
    if (!value) expect(wait.params?.durationMs).toBe(438);
    else expect(wait.params?.durationMs).not.toBe(731);
    enter(duration, value);
    if (receipt === '成功') {
      await app.stopRecording(events);
    } else {
      // 只替换本轮 WS 停录应答，保留实际请求、工作台回调以及用户按钮。
      const sent = WebSocket.prototype.send;
      const rejected: number[] = [];
      const wire = vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, raw) {
        const request = JSON.parse(String(raw));
        if (request.method !== 'stopRecording') return sent.call(this, raw);
        rejected.push(request.id);
        const data = JSON.stringify({ id: request.id, ok: false, error: 'RECORDING_INCOMPLETE 录制不完整，尾部未收齐' });
        queueMicrotask(() => this.onmessage?.(new MessageEvent('message', { data })));
      });
      try {
        const prior = notices();
        app.click('toggle-record');
        await feedback(prior, /RECORDING_INCOMPLETE|不完整|未完整|未收齐|中断|未完成|失败/);
        expect(rejected).toHaveLength(1);
      } finally {
        wire.mockRestore();
      }
    }
    expect(field(duration).value).toBe(value);
    expect(cards().map(card => card.dataset.cfgNode)).toEqual([...recorded.map(action => action.id), id]);
    expect(editableActionFields()).toEqual([]);
    expect((await app.exported()).steps).toEqual(before.steps);
    const prior = notices();
    app.click('run-all');
    await feedback(prior, /确认|确定|关闭|取消|保存/);
    expect(field(duration).value).toBe(value);
    expect((await app.exported()).steps).toEqual(before.steps);
    expectNoExecution(app);
    if (!value) {
      const previous = notices();
      app.click('save-edit');
      await feedback(previous, /时长|毫秒|数字|非负|填写|不能为空|必填/);
      expect(field(duration).value).toBe('');
      expect((await app.exported()).steps).toEqual(before.steps);
      enter(duration, '731');
    }
    app.click('save-edit');
    const expected = [...recorded, { id, type: 'wait', source: 'manual', params: { durationMs: 731 } }];
    const saved = await app.exported();
    expect(saved.steps.map(atomicContent)).toEqual(expected);
    expect(saved.steps.slice(0, events.length)).toEqual(before.steps.slice(0, events.length));
    expect(saved.steps[events.length]).toEqual({ ...wait, params: { durationMs: 731 } });
    expectNoExecution(app);
    const played = await app.runPayload();
    expect(played.steps.map(atomicContent)).toEqual(expected);
    expect(played.steps).toEqual(saved.steps);
  } finally {
    if (document.querySelector('[data-action="toggle-record"][data-recording="true"]')) await app.stopRecording(events);
  }
});

it.each(['wait', 'waitUntil', 'assert'] as const)(
  'UC-08A 录制中插入 %s，继续输入和点击时保留未确认的检查，确定只改原项', async type => {
    const app = await studio();
    const events: InteractionEvent[] = [];
    await app.startRecording();
    try {
      insert(app, type);
      const id = cards()[0].dataset.cfgNode!;
      expect(id).toMatch(/\S/);
      const before = await app.exported();
      expect(before.steps).toMatchObject([{ id, type, source: 'manual' }]);
      const edits: Record<string, string> = type === 'wait'
        ? { 'params.durationMs': '731' }
        : { 'assertion.kind': 'textContains', 'assertion.value': '本次审核通过', 'assertion.locator.css': '#receipt' };
      if (type === 'waitUntil') edits['params.timeoutMs'] = '3245';
      for (const [key, value] of Object.entries(edits)) enter(key, value);

      const checkForm = () => {
        for (const [key, value] of Object.entries(edits)) expect(field(key).value, key).toBe(value);
        expect(editableActionFields().map(input => input.dataset.editField)).toEqual([]);
        expect(document.querySelector(area + ' [data-action="save-edit"]:enabled')).toBeTruthy();
      };
      const ids = [id];
      for (const event of [fill, submit]) {
        events.push(event);
        app.recording(event);
        await vi.waitFor(() => expect(cards()).toHaveLength(events.length + 1));
        ids.push(cards().at(-1)!.dataset.cfgNode!);
        checkForm();
      }
      expect(new Set(ids).size).toBe(3);
      const recorded = [fill, submit].map((event, index) => ({ ...event, id: ids[index + 1], source: 'recorded' }));
      const pending = await app.exported();
      expect(pending.steps.map(step => step.id)).toEqual(ids);
      expect(pending.steps[0]).toEqual(before.steps[0]);
      expect(pending.steps.slice(1).map(atomicContent)).toEqual(recorded);
      checkForm();
      app.click('save-edit');
      const saved = await app.exported();
      const params = type === 'wait' ? { durationMs: 731 } : {
        assertion: { kind: 'textContains', value: '本次审核通过', locator: { css: '#receipt' } },
        ...(type === 'waitUntil' ? { timeoutMs: 3245 } : {}),
      };
      const expected = [{ id, type, source: 'manual', params }, ...recorded];
      expect(saved.steps.map(atomicContent)).toEqual(expected);
      expect(saved.steps[0]).toEqual({ ...before.steps[0], params });
      expect(saved.steps.slice(1)).toEqual(pending.steps.slice(1));
      // 停录回执会再次带回已实时收到的动作，手工检查不属于该回执。
      await app.stopRecording(events);
      const final = await app.exported();
      expect(final.steps.map(atomicContent)).toEqual(expected);
      expect(final.steps).toEqual(saved.steps);
      for (const recorded of final.steps.slice(1)) expect(final.shots?.[recorded.id]).toBe('data:image/png;base64,' + picture);
      expectNoExecution(app);
    } finally {
      if (document.querySelector('[data-action="toggle-record"][data-recording="true"]')) await app.stopRecording(events);
    }
  },
);

it('UC-08A 等待详情保持打开，收到新输入后展开插入菜单仍只改等待，停录后才可改动作', async () => {
  const app = await studio();
  const events: InteractionEvent[] = [];
  await app.startRecording();
  try {
    insert(app, 'wait');
    enter('params.durationMs', '438');
    app.click('save-edit');
    const check = { id: cards()[0].dataset.cfgNode!, type: 'wait', source: 'manual', params: { durationMs: 438 } };
    expect((await app.exported()).steps.map(atomicContent)).toEqual([check]);
    expect(field('params.durationMs').value).toBe('438');
    events.push(fill);
    app.recording(fill);
    await vi.waitFor(() => expect(cards()).toHaveLength(2));
    const actionId = cards()[1].dataset.cfgNode!;
    expect(actionId).toMatch(/\S/);
    expect(actionId).not.toBe(check.id);
    const recorded = { ...fill, id: actionId, source: 'recorded' };
    const blocked = async () => {
      const paths = editableActionFields().map(input => input.dataset.editField!);
      expect.soft(paths, '录制期间不可修改输入值或动作定位').toEqual([]);
      if (paths.length) {
        // 仅定位可编辑时也要实际尝试提交，不能只查输入值。
        if (paths.includes('params.value')) enter('params.value', '不应写入');
        const changes: Record<string, string> = {
          'locator.testId': 'other-memo', 'locator.name': '其他备注', 'locator.css': '#other-memo',
          'locator.text': '其他内容', 'locator.role': 'textbox', 'locator.xpath': '//*[@id="other-memo"]',
        };
        const path = Object.keys(changes).find(key => paths.includes(key));
        if (path) enter(path, changes[path]);
        document.querySelector<HTMLButtonElement>(area + ' [data-action="save-edit"]:enabled')?.click();
        const action = (await app.exported()).steps[1];
        expect.soft(action.params).toEqual(fill.params);
        expect.soft(action.locator).toEqual(fill.locator);
      }
    };
    await blocked();
    expect(field('params.durationMs').value).toBe('438');
    // 录制增量更新和重新打开菜单可能走不同渲染路径。不能只检查尚未重绘的旧输入框。
    app.click('insert');
    expect(document.querySelector('[data-insert-type="assert"]:enabled')).toBeTruthy();
    await blocked();
    document.querySelector('#app')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('[data-insert-type="assert"]:enabled')).toBeNull();
    await blocked();
    expect(field('params.durationMs').value).toBe('438');
    enter('params.durationMs', '927');
    const pending = await app.exported();
    expect(pending.steps.map(atomicContent)).toEqual([check, recorded]);
    app.click('save-edit');
    await blocked();
    const revisedCheck = { ...check, params: { durationMs: 927 } };
    const updated = [revisedCheck, recorded];
    expect((await app.exported()).steps.map(atomicContent)).toEqual(updated);
    app.click('close-inspector');
    cards()[1].click();
    await blocked();
    const edit = document.querySelector<HTMLButtonElement>('[data-action="edit"]:enabled');
    if (edit && !edit.closest(hidden)) {
      const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
      const notices = () => [
        ...alert.mock.calls.map(args => String(args[0])),
        ...Array.from(document.querySelectorAll(
          '[role="alert"],[role="status"],[aria-live],[data-banner],[data-edit-error],[data-run-notice],[data-save-notice],[data-recording-banner],dialog[open]',
        )).filter(node => !node.closest(hidden)).map(node => node.textContent?.trim() ?? ''),
      ];
      const before = notices();
      edit.click();
      await blocked();
      await vi.waitFor(() => expect(notices().some(line => line.trim() && !before.includes(line)),
        '可点击的编辑入口被拒时应有新的可见提示').toBe(true));
    }
    await blocked();
    // 停录可能用最终输入覆盖实时值，须先验证仍在录制时没有写入。
    const live = await app.exported();
    expect(live.steps.map(atomicContent)).toEqual(updated);
    await app.stopRecording(events);
    expect((await app.exported()).steps.map(atomicContent)).toEqual(updated);
    cards()[1].click();
    app.click('edit');
    expect(field('params.value').value).toBe(fill.params!.value);
    expect(field('locator.testId').value).toBe('memo');
    enter('locator.testId', 'revised-memo');
    enter('params.value', '停录后修改');
    app.click('save-edit');
    expect((await app.exported()).steps.map(atomicContent)).toEqual([revisedCheck, {
      ...recorded, locator: { testId: 'revised-memo' }, params: { value: '停录后修改' },
    }]);
    expectNoExecution(app);
  } finally {
    if (document.querySelector('[data-action="toggle-record"][data-recording="true"]')) await app.stopRecording(events);
  }
});

it('UC-08A 打开输入详情后单选转分支，立即改用新条件表单，保存时保留 True 内原动作', async () => {
  const app = await studio();
  const original: Step = { id: 'memo', type: 'fill', source: 'recorded', locator: { testId: 'memo' }, params: { value: '只在通过时填写' } };
  await app.load({ schema: 'electron-auto-test/step/v2', app: { name: '审批' }, steps: [original] });
  cards()[0].click();
  app.click('edit');
  expect(field('params.value').value).toBe(original.params!.value);
  app.click('wrap-if');
  expect(document.querySelector(area + ' [data-edit-field="params.value"]')).toBeNull();
  enter('condition.kind', 'textContains');
  enter('condition.value', '可填写备注');
  app.click('save-edit');
  const saved = await app.exported();
  expect(saved.steps).toMatchObject([{ control: {
    kind: 'if', condition: { kind: 'textContains', value: '可填写备注' },
  } }]);
  const [group] = saved.steps;
  expect(group.children).toHaveLength(1);
  expect(document.querySelector('[data-cfg-branch="true"]')).toBeTruthy();
  expect(document.querySelector('[data-cfg-branch="false"]')).toBeNull();
  // True 可以直接放输入步骤，也可以用顺序组承载。两种情形都只能填写一次。
  const ids = [group.id];
  let action = group.children![0];
  while (action.children) {
    expect(action.control?.kind).toBe('sequence');
    expect(action.children).toHaveLength(1);
    ids.push(action.id);
    action = action.children[0];
  }
  expect(action.control?.kind ?? 'sequence').toBe('sequence');
  expect(action).toMatchObject({ ...original, id: expect.stringMatching(/\S/) });
  expect(action.locator).toEqual(original.locator);
  expect(action.params).toEqual(original.params);
  expect(new Set([...ids, action.id]).size).toBe(ids.length + 1);
  expectNoExecution(app);
});

it('UC-08A 录制中插入的等待不能转循环，停录后可转且只重复等待', async () => {
  const app = await studio();
  await app.startRecording();
  try {
    app.recording(fill);
    await vi.waitFor(() => expect(cards()).toHaveLength(1));
    const recorded = { ...fill, id: cards()[0].dataset.cfgNode!, source: 'recorded' };
    insert(app, 'wait', 1);
    const waitId = cards()[1].dataset.cfgNode!;
    const original = field('params.durationMs').value;
    expect(original).not.toBe('');
    const durationMs = Number(original);
    const pause = { type: 'wait', source: 'manual', params: { durationMs } };
    const before = await app.exported();
    expect(before.steps.map(atomicContent)).toEqual([recorded, { ...pause, id: waitId }]);
    // 不先保存或重选。即使组操作入口仍可点击，也不能改变原等待或切换详情。
    const convert = document.querySelector<HTMLButtonElement>('[data-action="wrap-while"]:enabled');
    if (convert && !convert.closest(hidden)) convert.click();
    expect((await app.exported()).steps).toEqual(before.steps);
    expect(field('params.durationMs').value).toBe(original);
    expect(document.querySelector(area + ' [data-edit-field="control.loopCount"]:enabled:not([readonly])')).toBeNull();
    expectNoExecution(app);
    await app.stopRecording([fill]);
    expect((await app.exported()).steps).toEqual(before.steps);
    cards()[1].click();
    app.click('wrap-while');
    if (!document.querySelector(area + ' [data-edit-field="control.loopCount"]')) app.click('edit');
    enter('control.loopCount', '2');
    app.click('save-edit');
    const saved = await app.exported();
    expect(saved.steps).toHaveLength(2);
    expect(atomicContent(saved.steps[0])).toEqual(recorded);
    const loop = saved.steps[1];
    expect(loop.control).toMatchObject({ kind: 'while', loopCount: 2 });
    expect(loop.control?.condition).toBeUndefined();
    expect(loop.expect).toBeUndefined();
    expect(loop.children).toHaveLength(1);
    const child = loop.children![0];
    expect(atomicContent(child)).toEqual({ ...pause, id: expect.stringMatching(/\S/) });
    expect(new Set([recorded.id, loop.id, child.id]).size).toBe(3);
    expectNoExecution(app);
    const payload = await app.runPayload();
    expect(payload.steps).toEqual(saved.steps);

    const effects: string[] = [];
    const completed: number[] = [];
    let filledAt = NaN;
    let adapterWaits = 0;
    const unexpected = () => { throw new Error('意外的业务操作'); };
    const adapter: CdpAdapter = {
      async connect() {}, async disconnect() {}, listTargets: () => [{ id: 'main', type: 'page', title: '订单', isMain: true }],
      selectTarget(id) { expect(id).toBe('main'); },
      async fill(locator, value) {
        effects.push('填写 ' + locator.testId + ' ' + value);
        filledAt = performance.now();
      },
      async wait(options) {
        adapterWaits++;
        expect(options.durationMs).toBe(durationMs);
        await new Promise<void>(resolve => setTimeout(resolve, durationMs));
      },
      click: unexpected, select: unexpected, hover: unexpected, snapshot: unexpected, eval: unexpected, query: unexpected,
    };
    vi.useFakeTimers({ now: 0, toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout'] });
    try {
      const result = runCli({ adapter, script: payload, onStep(id, status) {
        if (id !== child.id) return;
        effects.push('等待:' + status);
        if (status === 'pass') completed.push(performance.now());
      } });
      await vi.advanceTimersByTimeAsync(durationMs * 2 + 4);
      expect(await result).toMatchObject({ ok: true });
      expect(effects).toEqual(['填写 memo 录入内容', '等待:running', '等待:pass', '等待:running', '等待:pass']);
      // 纯计时可以由执行器完成。若委托适配器，也只能各等一次。
      if (adapterWaits) expect(adapterWaits).toBe(2);
      expect(completed[0] - filledAt).toBeGreaterThanOrEqual(durationMs);
      expect(completed[1] - completed[0]).toBeGreaterThanOrEqual(durationMs);
    } finally {
      vi.useRealTimers();
    }
  } finally {
    if (document.querySelector('[data-action="toggle-record"][data-recording="true"]')) await app.stopRecording([fill]);
  }
});
