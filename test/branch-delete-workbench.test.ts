// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runCli } from '../src/cli';
import { ScriptEditor } from '../src/editor/editor';
import { removeElse, removeStep } from '../src/script/edit';
import type { Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

type App = Awaited<ReturnType<typeof bootAppFixture>>;
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const choice = (id: string, ...children: Step[]): Step => ({
  id, type: 'repeat', source: 'agent', children,
  control: { kind: 'if', name: id, condition: { kind: 'exists', locator: { css: '#' + id } } },
});
const sequence = (id: string, ...children: Step[]): Step => ({
  id, type: 'repeat', source: 'agent', children, control: { kind: 'sequence', name: id },
});
const script = (...steps: Step[]): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: '审批' }, steps });
const shot = (color: string) => 'data:image/png;base64,' +
  readFileSync('test/fixtures/independent-png/' + color + '-2x1-stored.png').toString('base64');
const node = (id: string) => document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`);
function ids(steps: Step[]): string[] {
  return steps.flatMap(step => [step.id, ...ids(step.children ?? [])]);
}

// Derive the expected path from the untouched input, independent of the exported tree.
function checkGraph(original: Step[], removed: string, path: string[] = []) {
  for (const step of original) {
    if (step.id === removed) {
      for (const id of ids([step])) expect(node(id)).toBeNull();
      continue;
    }
    const matches = document.querySelectorAll<HTMLElement>(`[data-cfg-node="${step.id}"]`);
    expect(matches, step.id).toHaveLength(1);
    const branches: string[] = [];
    for (let parent = matches[0].parentElement; parent; parent = parent.parentElement) {
      if (parent.dataset.cfgBranch) branches.unshift(parent.dataset.cfgBranch);
    }
    expect.soft(branches, step.id).toEqual(path);
    step.children?.forEach((child, index) => {
      checkGraph([child], removed, step.control?.kind === 'if' ? [...path, String(index === 0)] : path);
    });
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function importFile(app: App, json: string, firstId: string) {
  app.click('import');
  const picker = document.querySelector<HTMLInputElement>('[data-import-file]')!;
  Object.defineProperty(picker, 'files', { configurable: true, value: [{ name: 'approval.json', text: async () => json }] });
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(node(firstId)).toBeTruthy());
}

async function runAll(app: App, saved: Script, expectedRuns: number) {
  await app.runPayload();
  const calls = app.requests.filter(request => request.method === 'playback');
  expect(calls).toHaveLength(expectedRuns);
  const args = calls[expectedRuns - 1].args;
  // The connected workbench sends a leaf screenshot plan. A resume ID here would skip the condition.
  expect(args).toHaveLength(3);
  const [draft, start, plan] = args;
  expect(start).toBeNull();
  expect(draft).toMatchObject({ schema: saved.schema, app: saved.app });
  const payload = draft as Script;
  expect(payload.steps).toEqual(saved.steps);
  const valid = new Set(ids(saved.steps));
  for (const id of Object.keys(payload.shots ?? {})) expect(valid.has(id), id).toBe(true);
  const expectedPlan: Record<string, unknown> = {};
  function collect(steps: Step[]) {
    for (const step of steps) {
      if (step.control) collect(step.children ?? []);
      else expectedPlan[step.id] = expect.objectContaining({ highlight: step.locator });
    }
  }
  collect(saved.steps);
  expect(plan).toEqual(expectedPlan);
  return payload;
}

async function exportJson(app: App) {
  let file!: Blob;
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob: Blob) { file = blob; return 'blob:approval'; }
    static revokeObjectURL() {}
  });
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  app.click('export');
  await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(file);
  });
}

async function removeAndReload(initial: Script, remove: string) {
  const app = await bootAppFixture();
  await importFile(app, JSON.stringify(initial), initial.steps[0].id);
  node(remove)!.click();
  app.click('edit');
  app.click('remove');
  checkGraph(initial.steps, remove);

  const json = await exportJson(app);
  const saved: Script = JSON.parse(json);
  const allIds = ids(saved.steps);
  expect(new Set(allIds).size).toBe(allIds.length);
  expect(allIds).not.toContain(remove);
  await runAll(app, saved, 1);
  // A failed second import must not accidentally run the still-open edited draft.
  await importFile(app, JSON.stringify(script(click('unrelated'))), 'unrelated');
  await importFile(app, json, initial.steps[0].id);
  expect(node('unrelated')).toBeNull();
  checkGraph(initial.steps, remove);
  const payload = await runAll(app, saved, 2);
  return { saved, payload };
}

// Execute the UI's serialized run-all request on fresh business state for each path.
async function effects(payload: Script, ...present: string[]) {
  const page = document.implementation.createHTMLDocument();
  const actions: string[] = [];
  for (const id of present) {
    const marker = page.createElement('p');
    marker.id = id;
    page.body.append(marker);
  }
  for (const id of ['approve', 'decline', 'notify', 'review', 'audit', 'finish']) {
    const button = page.createElement('button');
    button.id = id;
    button.onclick = () => { actions.push(id); };
    page.body.append(button);
  }
  const unexpected = () => { throw new Error('Unexpected operation'); };
  const adapter: CdpAdapter = {
    connect: async () => {}, disconnect: async () => {}, listTargets: () => [], selectTarget: unexpected,
    query: async locator => page.querySelector(locator.css!),
    click: async locator => page.querySelector<HTMLButtonElement>(locator.css!)!.click(),
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected, snapshot: unexpected, eval: unexpected,
  };
  const result = await runCli({ adapter, script: payload });
  expect(result).toEqual({ ok: true });
  return actions;
}

describe('UC-08 删除分支后导出、重新导入并运行全部', () => {
  it('Agent 打开已删真分支的共享稿时，只为缺图的实际动作补图，空组不继承旧图或整页图', async () => {
    const app = await bootAppFixture();
    const initial = script(choice('eligible', click('approve'), click('decline')), click('finish'));
    initial.shots = { approve: shot('red'), decline: shot('blue') };
    await importFile(app, JSON.stringify(initial), 'approve');
    node('approve')!.click();
    const preview = () => document.querySelector('[data-stage] img')?.getAttribute('src');
    await vi.waitFor(() => expect(preview()).toBe(shot('red')));

    const shared = removeStep(initial, 'approve');
    const empty = shared.steps[0].children![0];
    expect(empty).toMatchObject({ control: { kind: 'sequence' }, children: [] });
    expect(shared.shots).toEqual({ decline: shot('blue') });
    // script.open delivers both the draft and the shared idle session on the workbench socket.
    const opening = app.load(shared);
    app.session({
      sessionId: 'approval', connected: true, revision: 1, mode: 'idle', script: shared,
      targets: [{ id: 'main', type: 'page', title: '审批' }],
    });
    await opening;
    checkGraph(initial.steps, 'approve');
    // The last action is a positive control for the connected backfill path.
    await vi.waitFor(() => expect(node('finish')?.dataset.cfgShot).toBe('has'));
    node('decline')!.click();
    await vi.waitFor(() => expect(preview()).toBe(shot('blue')));
    node(empty.id)!.click();
    expect.soft(node(empty.id)?.dataset.cfgSelected).toBe('true');
    expect.soft(document.querySelector('[data-stage] img, [data-stage] [data-highlight]')).toBeNull();
    const saved: Script = JSON.parse(await exportJson(app));
    expect(saved.steps).toEqual(shared.steps);
    expect.soft(saved.shots).toEqual({
      decline: shot('blue'), finish: 'data:image/png;base64,' + app.state.screenshotBase64,
    });
    expect(app.requests.filter(request => request.method === 'screenshot')).toEqual([]);
    expect(app.requests.filter(request => request.method === 'captureStepShot').map(request => request.args))
      .toEqual([[{ target: 'main', highlight: { css: '#finish' } }]]);
    expect(app.requests.filter(request => request.method === 'playback')).toEqual([]);
  });

  it.each(['approve', 'decline'])('直接删除叶步骤 %s，另一条分支只响应原条件', async remove => {
    const original = choice('eligible', click('approve'), click('decline'));
    const initial = script(original, click('finish'));
    initial.shots = { approve: shot('red'), decline: shot('blue') };
    const { saved, payload } = await removeAndReload(initial, remove);
    const keep = remove === 'approve' ? 1 : 0;
    const retained = original.children![keep];
    expect.soft(saved.steps[0].control).toEqual(original.control);
    expect.soft(saved.steps[0].children?.[keep]).toEqual(retained);
    expect.soft(saved.shots).toEqual({ [retained.id]: initial.shots[retained.id] });
    expect.soft(await effects(payload, 'eligible')).toEqual(keep === 0 ? ['approve', 'finish'] : ['finish']);
    expect.soft(await effects(payload)).toEqual(keep === 1 ? ['decline', 'finish'] : ['finish']);
  });

  it('嵌套选择删除整个真分支，保留外层路径和内层假分支，清除子步骤配图', async () => {
    const group = sequence('approval', click('approve'), click('notify'));
    const inner = choice('eligible', group, click('decline'));
    const initial = script(choice('open', inner, click('review')), click('finish'));
    initial.shots = { approve: shot('red'), notify: shot('red'), decline: shot('blue') };
    const { saved, payload } = await removeAndReload(initial, 'approval');
    const kept = saved.steps[0].children?.[0];
    expect.soft(kept?.id).toBe('eligible');
    expect.soft(kept?.children?.[1]).toEqual(click('decline'));
    expect.soft(saved.shots).toEqual({ decline: shot('blue') });
    expect.soft(await effects(payload, 'open', 'eligible')).toEqual(['finish']);
    expect.soft(await effects(payload, 'open')).toEqual(['decline', 'finish']);
    expect.soft(await effects(payload, 'eligible')).toEqual(['review', 'finish']);
  });

  it('删除假分支整组时保留真分支，条件不成立直接继续', async () => {
    const other = sequence('rejection', click('decline'), click('notify'));
    const { payload } = await removeAndReload(script(choice('eligible', click('approve'), other), click('finish')), 'rejection');
    expect(await effects(payload, 'eligible')).toEqual(['approve', 'finish']);
    expect(await effects(payload)).toEqual(['finish']);
  });

  it('删除唯一真分支，两种条件都继续执行后续步骤', async () => {
    const original = choice('eligible', click('approve'));
    const { payload } = await removeAndReload(script(original, click('finish')), 'approve');
    expect(payload.steps[0].control).toEqual(original.control);
    expect(await effects(payload, 'eligible')).toEqual(['finish']);
    expect(await effects(payload)).toEqual(['finish']);
  });

  it('删除原稿中的分支后，保留的步骤和判断不能沿用旧稿通过状态', async () => {
    const app = await bootAppFixture();
    const original = script(choice('eligible', click('approve'), click('decline')), click('finish'));
    app.session({
      sessionId: 'approval', connected: true, revision: 1, mode: 'idle', script: original,
      targets: [{ id: 'main', type: 'page', title: '审批' }],
      run: { id: 'old', kind: 'script', status: 'passed', result: { ok: true },
        steps: { eligible: 'pass', decline: 'pass', finish: 'pass' } },
    });
    const statuses = () => ['eligible', 'decline', 'finish'].map(id => node(id)?.dataset.cfgStatus);
    await vi.waitFor(() => expect(statuses()).toEqual(['pass', 'pass', 'pass']));
    node('approve')!.click();
    app.click('edit');
    app.click('remove');
    expect(node('approve')).toBeNull();
    expect(statuses()).toEqual(['pending', 'pending', 'pending']);
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  });

  it('顺序组内普通删除仅移除所选步骤，同层其余动作按原顺序各执行一次', async () => {
    const group = sequence('approval', click('approve'), click('audit'), click('notify'));
    const { payload } = await removeAndReload(script(choice('eligible', group, click('decline')), click('finish')), 'audit');
    expect(payload.steps[0].children?.[0].children).toEqual([click('approve'), click('notify')]);
    expect(await effects(payload, 'eligible')).toEqual(['approve', 'notify', 'finish']);
    expect(await effects(payload)).toEqual(['decline', 'finish']);
  });
});

it('removeStep 与工作台保持相同的分支语义，删除成功或找不到步骤时都不修改原稿', async () => {
  const original = script(choice('eligible', click('approve'), click('decline')), click('finish'));
  const snapshot = structuredClone(original);
  const steps = original.steps;
  const children = steps[0].children;
  const edited = removeStep(original, 'approve');
  expect.soft(edited.steps[0].children?.[1]).toEqual(click('decline'));
  expect.soft(await effects(edited, 'eligible')).toEqual(['finish']);
  expect.soft(await effects(edited)).toEqual(['decline', 'finish']);
  expect(() => removeStep(original, 'missing')).toThrow(/step not found: missing/);
  expect(original).toEqual(snapshot);
  expect(original.steps).toBe(steps);
  expect(original.steps[0].children).toBe(children);
});

it.each([
  ['removeElse', removeElse],
  ['ScriptEditor.removeElseBranch', (input: Script, id: string) => ScriptEditor.removeElseBranch(input, id)],
] as const)('UC-08 %s 删除嵌套假分支及全部子图，保存重载保留其余路径与原图', async (_name, remove) => {
  const rejected = sequence('rejection', click('decline'), sequence('delivery', click('notify')));
  const inner = choice('eligible', click('approve'), rejected);
  const initial = script(choice('open', inner, click('review')), click('finish'));
  const kept = { approve: shot('red'), review: shot('blue'), finish: shot('red') };
  initial.shots = {
    ...kept, rejection: shot('blue'), decline: shot('red'), delivery: shot('red'), notify: shot('blue'),
  };
  const snapshot = structuredClone(initial);
  const edited = remove(initial, 'eligible');
  const json = ScriptEditor.save(edited);
  const loaded = ScriptEditor.load(json);
  expect(initial).toEqual(snapshot);
  const expected = script(choice('open', choice('eligible', click('approve')), click('review')), click('finish'));
  for (const result of [edited, JSON.parse(json) as Script, loaded]) {
    expect.soft(result.steps).toEqual(expected.steps);
    expect.soft(result.shots).toEqual(kept);
  }
  expect(await effects(loaded, 'open', 'eligible')).toEqual(['approve', 'finish']);
  expect(await effects(loaded, 'open')).toEqual(['finish']);
  expect(await effects(loaded, 'eligible')).toEqual(['review', 'finish']);
});

describe.each([
  ['removeStep', removeStep],
  ['ScriptEditor.remove', (input: Script, id: string) => ScriptEditor.remove(input, id)],
] as const)('UC-08 %s 删除分支后的步骤图', (_name, remove) => {
  it('删除整棵子树及其配图，保留另一分支与后续步骤的原图，存盘重载后仍可执行', async () => {
    const group = sequence('approval', click('approve'), sequence('delivery', click('notify')));
    const initial = script(choice('eligible', group, click('decline')), click('finish'));
    const kept = { decline: shot('blue'), finish: shot('red') };
    initial.shots = {
      ...kept, approval: shot('red'), approve: shot('blue'), delivery: shot('blue'), notify: shot('red'),
    };
    const snapshot = structuredClone(initial);
    const edited = remove(initial, 'approval');
    const json = ScriptEditor.save(edited);
    const loaded = ScriptEditor.load(json);
    expect(initial).toEqual(snapshot);
    for (const result of [edited, JSON.parse(json) as Script, loaded]) {
      expect.soft(result.shots).toEqual(kept);
      const empty = result.steps[0].children?.[0];
      expect(empty).toMatchObject({ control: { kind: 'sequence' }, children: [] });
      expect(ids(snapshot.steps)).not.toContain(empty!.id);
      expect(ids(result.steps)).toEqual(['eligible', empty!.id, 'decline', 'finish']);
    }
    expect(await effects(loaded, 'eligible')).toEqual(['finish']);
    expect(await effects(loaded)).toEqual(['decline', 'finish']);
  });

  it('空真分支不能占用原稿中没有对应步骤的历史截图标识', () => {
    const initial = script(choice('eligible', click('approve'), click('decline')), click('finish'));
    const kept = { decline: shot('blue'), finish: shot('red') };
    // Old drafts may carry images from several previously emptied or removed branches.
    initial.shots = {
      ...kept, approve: shot('red'), 'eligible-empty-1': shot('red'),
      'eligible-empty-2': shot('blue'), obsolete: shot('red'),
    };
    const snapshot = structuredClone(initial);
    const reserved = [...ids(initial.steps), ...Object.keys(initial.shots)];
    const edited = remove(initial, 'approve');
    const json = ScriptEditor.save(edited);
    for (const result of [edited, JSON.parse(json) as Script, ScriptEditor.load(json)]) {
      const empty = result.steps[0].children![0];
      expect(empty).toMatchObject({ id: expect.stringMatching(/\S/), control: { kind: 'sequence' }, children: [] });
      expect.soft(reserved).not.toContain(empty.id);
      expect.soft(result.shots).toEqual(kept);
    }
    expect(initial).toEqual(snapshot);
  });
});
