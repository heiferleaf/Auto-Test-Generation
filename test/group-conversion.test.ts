// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { ScriptEditor } from '../src/editor/editor';
import type { Assertion, Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

const exists = (css: string): Assertion => ({ kind: 'exists', locator: { css } });
const click = (id: string): Step => ({ id, source: 'agent', type: 'click', locator: { css: '#' + id } });
const fill = (): Step => ({
  id: 'edit', type: 'fill', source: 'recorded', locator: { css: '#memo' },
  params: { value: ' 货物 B\n第二行 ' }, expect: exists('#accepted'),
});
const sequence = (id: string, ...children: Step[]): Step => ({
  id, type: 'repeat', source: 'manual', control: { kind: 'sequence', name: id }, children,
});
const choice = (...children: Step[]): Step => ({
  ...sequence('choose', ...children), control: { kind: 'if', name: '审核', condition: exists('#ready') },
});
const draft = (...steps: Step[]): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '货单' }, note: '按批次核对', steps,
});
const picture = (name: string) => 'data:image/png;base64,' +
  readFileSync('test/fixtures/independent-png/' + name + '.png').toString('base64');
const red = picture('red-2x1-stored'), blue = picture('blue-2x1-stored'), vertical = picture('red-1x2-stored');
function nodes(steps: Step[]): Step[] {
  return steps.flatMap(step => [step, ...nodes(step.children ?? [])]);
}

// 每次编辑从同一随机序列开始，遇到占用时仍能取下一个不同的值。
function repeatableEdit(edit: (input: Script) => Script) {
  vi.useFakeTimers({ toFake: ['Date'] });
  const random = vi.spyOn(Math, 'random');
  return (input: Script) => {
    let draw = 0;
    random.mockImplementation(() => ++draw / (draw + 1));
    return edit(input);
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
});

// 每次写入独立生成或撤销回执，既能观察操作顺序，也能让第二次校验真正失败。
async function run(script: Script, ready = true, rejectAt = 0, expectedValue = fill().params!.value) {
  const page = document.implementation.createHTMLDocument();
  page.body.innerHTML = '<textarea id="memo"></textarea><output></output><button id="finish"></button>';
  if (ready) page.body.insertAdjacentHTML('beforeend', '<span id="ready"></span>');
  const events: string[] = [];
  const values: string[] = [];
  const unexpected = () => { throw new Error('Unexpected operation'); };
  const adapter: CdpAdapter = {
    connect: async () => {}, disconnect: async () => {}, listTargets: () => [], selectTarget: unexpected,
    async fill(locator, value) {
      events.push('!' + locator.css);
      const field = page.querySelector<HTMLTextAreaElement>(locator.css!)!;
      field.value = value;
      values.push(field.value);
      page.querySelector('output')!.id = values.length === rejectAt ? 'rejected' : 'accepted';
    },
    async click(locator) { events.push('!' + locator.css); },
    async query(locator) {
      events.push('?' + locator.css);
      return page.querySelector(locator.css!);
    },
    select: unexpected, hover: unexpected, wait: unexpected, snapshot: unexpected, eval: unexpected,
  };
  const result = await runCli({ adapter, script });
  expect(values).toEqual(events.filter(e => e === '!#memo').map(() => expectedValue));
  return { result, events };
}

const visit = ['!#memo', '?#accepted'];
const finish = '!#finish';

describe('单选转换保留动作及其校验', () => {
  it.each([
    { kind: 'if', selected: fill(), added: 2 },
    { kind: 'while', selected: fill(), added: 1 },
    { kind: 'if', selected: sequence('edit', click('first'), click('last')), added: 1 },
  ] as const)('$kind 新增 $added 个标识，避开未选中的深层步骤以及仅有配图的键', ({ kind, selected, added }) => {
    const convert = repeatableEdit(s => ScriptEditor.setGroupKind(s, 'edit', kind));
    const make = (...reserved: string[]) => draft(
      sequence('owner', click('prior'), structuredClone(selected), click('next')),
      sequence('outside', sequence('nested', ...reserved.map(id => ({ ...click('other'), id })))),
    );
    // 用公开操作产生候选标识，避免测试依赖标识命名方式。
    for (const occupiedBy of ['step', 'shot']) {
      const reserve = (ids: string[]) => {
        const s = occupiedBy === 'step' ? make(...ids) : make();
        s.shots = { prior: red, next: blue };
        if (occupiedBy === 'shot') for (const id of ids) s.shots[id] = vertical;
        return s;
      };
      const control = reserve(Array.from({ length: added }, (_, i) => 'unrelated-' + i));
      const known = new Set(nodes(control.steps).map(step => step.id));
      const probe = () => nodes(convert(structuredClone(control)).steps).map(step => step.id).filter(id => !known.has(id));
      const candidates = probe();
      expect(candidates).toHaveLength(added);
      expect(probe(), '未占用时可重现同一组候选标识').toEqual(candidates);
      const input = reserve(candidates);
      const before = structuredClone(input);
      const output = convert(input);
      expect(input).toEqual(before);
      expect(output.shots).toEqual(before.shots);
      const ids = nodes(output.steps).map(step => step.id);
      expect(ids).toHaveLength(nodes(before.steps).length + added);
      expect(new Set(ids).size).toBe(ids.length);
      for (const id of ids) {
        expect(id).toMatch(/\S/);
        if (!known.has(id)) expect(Object.hasOwn(before.shots!, id)).toBe(false);
      }
      expect(output.steps[1]).toEqual(before.steps[1]);
      const group = output.steps[0].children![1];
      expect(output.steps[0].children).toEqual([click('prior'), group, click('next')]);
      expect(group).toMatchObject({ id: 'edit', control: { kind } });
      expect(group.children).toHaveLength(1);
      const body = kind === 'if' ? group.children![0].children : group.children;
      if (selected.children) expect(body).toEqual(selected.children);
      else expect(body).toEqual([expect.objectContaining({ ...fill(), id: expect.any(String) })]);
    }
  });

  it.each([true, false])('原子顺序组转选择组，命中为 %s 时只校验实际执行的动作', async ready => {
    const input = draft({ ...fill(), control: { kind: 'sequence', name: '录入' } }, click('finish'));
    const output = ScriptEditor.setGroupKind(input, 'edit', 'if');
    const [group] = output.steps;
    expect(group).toMatchObject({ id: 'edit', control: { kind: 'if', name: '录入' } });
    expect(group.expect).toBeUndefined();
    expect(group.children).toHaveLength(1);
    expect(group.children![0].children).toEqual([expect.objectContaining({ type: 'fill', source: 'recorded' })]);
    group.control!.condition = exists('#ready');
    expect(await run(output, ready)).toEqual({
      result: { ok: true }, events: ['?#ready', ...(ready ? visit : []), finish],
    });
  });

  it('多动作顺序组转循环，每轮依次打开、录入、核对、提交，前后步骤只执行一次', async () => {
    const input = draft(click('start'), sequence('batch', click('open'), fill(), click('submit')), click('finish'));
    const before = structuredClone(input);
    const converted = ScriptEditor.setGroupKind(input, 'batch', 'while');
    const output = ScriptEditor.setLoopCount(converted, 'batch', 3);
    expect(input).toEqual(before);
    expect(output.steps[1]).toMatchObject({ id: 'batch', control: { kind: 'while', loopCount: 3 } });
    expect(output.steps[1].children).toEqual(before.steps[1].children);
    const round = ['!#open', ...visit, '!#submit'];
    expect(await run(output)).toEqual({
      result: { ok: true }, events: ['!#start', ...round, ...round, ...round, finish],
    });
  });

  it('第二轮录入动作的回执校验失败，停在该子步，不跑第三轮或后续步骤', async () => {
    const converted = ScriptEditor.setGroupKind(draft(fill(), click('finish')), 'edit', 'while');
    const output = ScriptEditor.setLoopCount(converted, 'edit', 3);
    const [group] = output.steps;
    expect(group.expect).toBeUndefined();
    const { result, events } = await run(output, true, 2);
    expect(events).toEqual([...visit, ...visit]);
    expect(result).toMatchObject({ ok: false, failedStepId: group.children![0].id });
  });
});

describe.each(['sequence', 'while'] as const)('选择组转 %s', kind => {
  it.each([
    { name: '直接动作', branch: fill(), round: visit },
    { name: '带结束校验的顺序组', branch: { ...sequence('checked', fill()), expect: exists('output') },
      round: [...visit, '?output'] },
    { name: '有次数上限的循环', branch: { ...sequence('batch', fill()), control: { kind: 'while', loopCount: 2 } },
      round: [...visit, ...visit] },
    { name: '嵌套选择组', branch: { ...choice(click('wrong'), fill()), id: 'inner',
      control: { kind: 'if', condition: exists('#absent') } }, round: ['?#absent', ...visit] },
  ] as const)('真分支是$name，保留整条分支，按外层次数执行', async ({ branch, round }) => {
    const input = draft({ ...choice(branch), expect: exists('#accepted') }, click('finish'));
    const before = structuredClone(input);
    const changed = ScriptEditor.setGroupKind(input, 'choose', kind);
    expect(input).toEqual(before);
    const [group] = changed.steps;
    expect(group).toMatchObject({ id: 'choose', control: { kind }, expect: exists('#accepted') });
    expect(group.children).toEqual(before.steps[0].children);
    const output = kind === 'while' ? ScriptEditor.setLoopCount(changed, 'choose', 2) : changed;
    expect(await run(output)).toEqual({
      result: { ok: true }, events: [...round, ...(kind === 'while' ? round : []), '?#accepted', finish],
    });
  });

  it.each([click('decline'), sequence('empty')])('已有第二分支 $id 时拒绝转换，原稿不变', otherwise => {
    const input = draft(choice(fill(), otherwise), click('finish'));
    const before = structuredClone(input);
    expect(ScriptEditor.setGroupKind(input, 'choose', kind)).toEqual(before);
    expect(input).toEqual(before);
  });
});

it('重复选择当前组类型保留两枝、判断、零次上限及结束校验', () => {
  const loop: Step = { ...sequence('batch', fill()), expect: exists('output'),
    control: { kind: 'while', name: '待处理', condition: exists('#ready'), loopCount: 0 } };
  const input = draft(choice(loop, click('decline')));
  const before = structuredClone(input);
  expect(ScriptEditor.setGroupKind(input, 'choose', 'if')).toEqual(before);
  expect(ScriptEditor.setGroupKind(input, 'batch', 'while')).toEqual(before);
  expect(input).toEqual(before);
});

it.each(['step', 'shot'])('新增 Else 时避开仅由 %s 占用的标识，不改动 True 和其他组', occupiedBy => {
  const add = repeatableEdit(s => ScriptEditor.addElseBranch(s, 'choose'));
  const input = draft(choice(fill()), sequence('more', sequence('nested', click('other'))));
  input.shots = { edit: red };
  if (occupiedBy === 'shot') input.shots.unrelated = blue;
  const probe = () => add(structuredClone(input)).steps[0].children![1].id;
  const candidate = probe();
  expect(candidate).toMatch(/\S/);
  expect(probe(), '未占用时可重现同一 Else 候选标识').toBe(candidate);
  if (occupiedBy === 'step') input.steps[1].children![0].children![0].id = candidate;
  else input.shots = { edit: red, [candidate]: blue };
  const before = structuredClone(input);
  const output = add(input);
  expect(input).toEqual(before);
  expect(output.shots).toEqual(before.shots);
  expect(output.steps).toHaveLength(2);
  expect(output.steps[1]).toEqual(before.steps[1]);
  const [group] = output.steps;
  expect(group.children).toHaveLength(2);
  const otherwise = group.children![1];
  expect(otherwise).toMatchObject({ control: { kind: 'sequence' }, children: [] });
  expect(otherwise.id).toMatch(/\S/);
  expect(otherwise.id).not.toBe(candidate);
  expect(nodes(before.steps).map(step => step.id)).not.toContain(otherwise.id);
  expect(group).toEqual({ ...before.steps[0], children: [fill(), otherwise] });
});

type App = Awaited<ReturnType<typeof bootAppFixture>>;
const node = (id: string) => document.querySelector<HTMLElement>('[data-cfg-node="' + id + '"]')!;
const selected = () => Array.from(document.querySelectorAll<HTMLElement>('[data-cfg-node][data-cfg-selected="true"]'),
  card => card.dataset.cfgNode);

async function download(app: App): Promise<Script> {
  const files = new Map<string, Blob>();
  const downloads: Array<Blob | undefined> = [];
  let nextId = 0;
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob: Blob) {
      const url = 'blob:conversion-' + ++nextId;
      files.set(url, blob);
      return url;
    }
    static revokeObjectURL(url: string) { files.delete(url); }
  });
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    this.addEventListener('click', event => {
      if (!event.defaultPrevented && this.hasAttribute('download')) downloads.push(files.get(this.href));
      event.preventDefault();
    }, { once: true });
    HTMLElement.prototype.click.call(this);
  });
  app.click('export');
  await vi.waitFor(() => expect(downloads).toHaveLength(1));
  expect(downloads[0]).toBeInstanceOf(Blob);
  const reader = new FileReader();
  const text = await new Promise<string>((resolve, reject) => {
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(downloads[0]!);
  });
  expect(downloads).toHaveLength(1);
  return JSON.parse(text);
}

function visibleMessages() {
  // 同一条提示可能把操作名加粗；只合并同一提示区域内的可见片段。
  const messages = new Map<Element, string>();
  const walker = document.createTreeWalker(document.querySelector('#app')!, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    let parent = walker.currentNode.parentElement;
    const region = parent?.closest('[role="alert"], [role="status"], [aria-live], [data-banner], [data-run-notice], [data-save-notice], [data-edit-area]');
    if (!parent || !region || parent.closest('style, script, select, textarea, [hidden], [aria-hidden="true"]')) continue;
    if (region.matches('[data-edit-area]') && parent.closest('button')) continue;
    for (; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') break;
    }
    if (!parent) messages.set(region, (messages.get(region) ?? '') + walker.currentNode.textContent!.trim());
  }
  return [...messages.values()];
}

function editField(name: string) {
  return document.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-edit-field="' + name + '"]');
}

function changeField(name: string, value: string) {
  const field = editField(name);
  expect(field, '可编辑字段 ' + name).toBeTruthy();
  expect(field!.closest('[hidden], [aria-hidden="true"]')).toBeNull();
  expect(field!.disabled || field!.readOnly).toBe(false);
  field!.value = value;
  field!.dispatchEvent(new Event('input', { bubbles: true }));
}

async function expectUnsavedPrompt(app: App, action: string, before: string[]) {
  const button = document.querySelector<HTMLButtonElement>('[data-action="' + action + '"]')!;
  if (!button.disabled) app.click(action);
  await vi.waitFor(() => {
    const feedback = visibleMessages().filter(text => !before.includes(text));
    expect(feedback.some(text => /确定|确认|保存|应用/.test(text) &&
      /取消|关闭|放弃|撤销|舍弃/.test(text)), JSON.stringify(feedback)).toBe(true);
  });
}

it.each([false, true])('单选转循环（已打开未改动的详情为 %s），保存新次数后导出和运行均逐轮校验', async editing => {
  const app = await bootAppFixture();
  await app.load(draft(fill(), click('finish')));
  node('edit').click();
  if (editing) {
    app.click('edit');
    expect(editField('params.value')?.value).toBe(fill().params!.value);
  }
  app.click('wrap-while');
  if (!editing && !editField('control.loopCount')) app.click('edit');
  changeField('control.loopCount', '2');
  app.click('save-edit');
  const saved = await download(app);
  const [group] = saved.steps;
  expect(group).toMatchObject({ id: 'edit', control: { kind: 'while', loopCount: 2 } });
  expect(group.expect).toBeUndefined();
  expect(group.children).toEqual([expect.objectContaining({ ...fill(), id: expect.any(String) })]);
  expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(0);
  const payload = await app.runPayload();
  expect(payload.steps).toEqual(saved.steps);
  expect(await run(payload)).toEqual({ result: { ok: true }, events: [...visit, ...visit, finish] });
});

it('有待保存输入时转组须先提示，保留输入及原稿，确定后再转使用新值', async () => {
  const app = await bootAppFixture();
  const original = draft(fill(), click('finish'));
  await app.load(structuredClone(original));
  node('edit').click();
  app.click('edit');
  const before = visibleMessages();
  const revised = ' 货物 C\n重新核对 ';
  changeField('params.value', revised);
  await expectUnsavedPrompt(app, 'wrap-while', before);
  expect(selected()).toEqual(['edit']);
  expect(editField('params.value')?.value).toBe(revised);
  expect((await download(app)).steps).toEqual(original.steps);
  expect(editField('params.value')?.value).toBe(revised);
  app.click('save-edit');
  if (!selected().includes('edit')) node('edit').click();
  app.click('wrap-while');
  expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(0);
  const payload = await app.runPayload();
  const [group] = payload.steps;
  expect(group).toMatchObject({ id: 'edit', control: { kind: 'while' } });
  expect(group.expect).toBeUndefined();
  expect(group.children).toEqual([expect.objectContaining({ ...fill(), id: expect.any(String), params: { value: revised } })]);
  expect(await run(payload, true, 0, revised)).toEqual({ result: { ok: true }, events: [...visit, finish] });
});

it('清空导入的零毫秒等待后转循环，保留未提交的空文本和原稿中的 0', async () => {
  const app = await bootAppFixture();
  const original = draft({ id: 'delay', type: 'wait', source: 'agent', params: { durationMs: 0 } }, click('finish'));
  app.click('import');
  const input = document.querySelector<HTMLInputElement>('[data-import-file]')!;
  Object.defineProperty(input, 'files', {
    configurable: true, value: [{ name: 'delay.json', text: async () => JSON.stringify(original) }],
  });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(node('delay')).toBeTruthy());
  node('delay').click();
  app.click('edit');
  expect(editField('params.durationMs')?.value).toBe('0');
  const before = visibleMessages();
  changeField('params.durationMs', '');
  await expectUnsavedPrompt(app, 'wrap-while', before);
  expect(selected()).toEqual(['delay']);
  expect(editField('params.durationMs')?.value).toBe('');
  expect((await download(app)).steps).toEqual(original.steps);
  expect(editField('params.durationMs')?.value).toBe('');
  expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(0);
});

it.each(['add-else', 'remove-else'])('组名未保存时拒绝 %s，保留输入，随后确定只改组名', async action => {
  const app = await bootAppFixture();
  const hasElse = action === 'remove-else';
  const original = draft(hasElse ? choice(click('approve'), click('decline')) : choice(click('approve')));
  original.shots = { approve: red };
  if (hasElse) original.shots.decline = blue;
  await app.load(structuredClone(original));
  node('choose').click();
  app.click('edit');
  const before = visibleMessages();
  const revised = '复核退货单';
  changeField('control.name', revised);
  await expectUnsavedPrompt(app, action, before);
  expect(selected()).toEqual(['choose']);
  expect(editField('control.name')?.value).toBe(revised);
  expect(!!document.querySelector('[data-cfg-branch="false"]')).toBe(hasElse);
  const unchanged = await download(app);
  expect(unchanged.steps).toEqual(original.steps);
  expect(unchanged.shots).toMatchObject(original.shots);
  expect(editField('control.name')?.value).toBe(revised);
  app.click('save-edit');
  expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(0);
  const renamed = structuredClone(original.steps);
  renamed[0].control!.name = revised;
  expect((await app.runPayload()).steps).toEqual(renamed);
});

it.each(['add-else', 'remove-else'])('详情内点 %s 后改名保存，导出和运行沿用最新分支及配图', async action => {
  const app = await bootAppFixture();
  const add = action === 'add-else';
  const current = add ? choice(click('approve')) : choice(click('approve'), sequence('reject', click('decline')));
  const input = draft(current, click('finish'));
  input.shots = { approve: red, finish: vertical };
  if (!add) input.shots.decline = blue;
  await app.load(input);
  node('choose').click();
  app.click('edit');
  expect(editField('control.name')?.value).toBe('审核');
  const hasElse = () => !!document.querySelector('[data-cfg-branch="false"]');
  expect(hasElse()).toBe(!add);
  if (!add) expect(node('decline')).toBeTruthy();
  app.click(action);
  expect(hasElse()).toBe(add);
  if (!editField('control.name')) app.click('edit');
  changeField('control.name', '复核结果');
  app.click('save-edit');
  expect(hasElse()).toBe(add);
  expect(node('reject')).toBeNull();
  expect(node('decline')).toBeNull();
  const saved = await download(app);
  expect(saved.steps).toHaveLength(2);
  expect(saved.steps[1]).toEqual(click('finish'));
  const [group] = saved.steps;
  expect(group).toMatchObject({ id: 'choose', control: { kind: 'if', condition: exists('#ready'), name: '复核结果' } });
  expect(group.children).toHaveLength(add ? 2 : 1);
  expect(group.children![0]).toEqual(click('approve'));
  if (add) {
    expect(group.children![1]).toMatchObject({ control: { kind: 'sequence' }, children: [] });
    const ids = nodes(saved.steps).map(step => step.id);
    expect(new Set(ids).size).toBe(ids.length);
  }
  expect(saved.shots).toMatchObject({ approve: red, finish: vertical });
  expect(saved.shots?.decline).toBeUndefined();
  expect(Object.values(saved.shots ?? {})).not.toContain(blue);
  expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(0);
  const payload = await app.runPayload();
  expect(payload.steps).toEqual(saved.steps);
  expect(payload.shots?.decline).toBeUndefined();
  for (const ready of [true, false]) {
    expect(await run(payload, ready)).toEqual({
      result: { ok: true }, events: ['?#ready', ...(ready ? ['!#approve'] : []), finish],
    });
  }
});

it('工作台拒绝丢弃第二分支，说明原因、保留选区、导出两枝及各自配图，仍能按判断运行', async () => {
  const app = await bootAppFixture();
  const input = draft(choice(click('approve'), click('decline')));
  input.shots = { approve: red, decline: blue };
  const original = structuredClone(input);
  await app.load(input);
  node('choose').click();
  expect(selected()).toEqual(['choose']);
  const before = visibleMessages();
  const button = document.querySelector<HTMLButtonElement>('[data-action="wrap-while"]')!;
  const disabled = button.disabled;
  if (!disabled) app.click('wrap-while');
  await vi.waitFor(() => {
    const feedback = visibleMessages().filter(text => disabled || !before.includes(text));
    const twoBranches = /(?:[两二2双多假]|另一|其[他它])(?:个|条)?分支|假枝|两枝|False|Else/i;
    const loss = /分支.*(?:丢失|丢弃)|(?:丢失|丢弃|整理|合并|移除|删掉|删除).*分支/;
    expect(feedback.some(text => (twoBranches.test(text) || loss.test(text)) &&
      /不能|无法|不可|不允许|不支持|拒绝|丢失|丢弃|请|须|先|需要/.test(text)), JSON.stringify(feedback)).toBe(true);
  });
  expect(selected()).toEqual(['choose']);
  expect(node('approve').closest('[data-cfg-branch]')?.getAttribute('data-cfg-branch')).toBe('true');
  expect(node('decline').closest('[data-cfg-branch]')?.getAttribute('data-cfg-branch')).toBe('false');
  const saved = await download(app);
  expect(saved).toMatchObject(original);
  expect(saved.steps).toEqual(original.steps);
  expect(saved.shots).toEqual(original.shots);
  expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(0);
  const payload = await app.runPayload();
  expect(payload.steps).toEqual(original.steps);
  for (const ready of [true, false]) {
    expect(await run(payload, ready)).toEqual({
      result: { ok: true }, events: ['?#ready', ready ? '!#approve' : '!#decline'],
    });
  }
});
