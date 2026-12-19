// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import type { Assertion, Script } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

type App = Awaited<ReturnType<typeof bootAppFixture>>;

const draft = (condition?: Assertion): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '队列' },
  steps: [{
    id: 'process', type: 'repeat', source: 'agent',
    control: { kind: 'while', name: '处理待办', loopCount: 5, ...(condition && { condition }) },
    children: [{ id: 'submit', type: 'click', locator: { css: '#submit' }, source: 'agent' }],
  }],
});

function element<T extends HTMLElement = HTMLElement>(selector: string): T {
  const match = document.querySelector<T>(selector);
  if (!match) throw new Error('Missing workbench control ' + selector);
  return match;
}
const group = () => element('[data-cfg-node="process"]');
function edit(app: App) {
  group().click();
  app.click('edit');
}
function input(field: string, value: string) {
  const control = element<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[data-edit-field="${field}"]`);
  control.value = value;
  expect(control.value).toBe(value);
  control.dispatchEvent(new Event('input', { bubbles: true }));
  control.dispatchEvent(new Event('change', { bubbles: true }));
}

// Capture the JSON blob downloaded by the actual export button, then emulate the OS file picker.
async function exportAndImport(app: App) {
  let saved: Blob | undefined;
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob: Blob) { saved = blob; return 'blob:script'; }
    static revokeObjectURL() {}
  });
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  app.click('export');
  await vi.waitFor(() => expect(download).toHaveBeenCalledOnce());
  const json = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(saved!);
  });
  await app.load({ ...draft(), steps: [] });
  const picker = element<HTMLInputElement>('[data-import-file]');
  const choose = vi.spyOn(picker, 'click');
  app.click('import');
  expect(choose).toHaveBeenCalledOnce();
  Object.defineProperty(picker, 'files', { value: [{ name: 'script.json', text: async () => json }] });
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(group()).toBeTruthy());
  return JSON.parse(json) as Script;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

describe('workbench conditional loop editor', () => {
  it('adds a picked condition to a counted loop, exports it and runs the imported script', async () => {
    const app = await bootAppFixture();
    await app.load(draft());
    edit(app);
    expect(document.querySelector('[data-edit-field="condition.kind"]')).toBeNull();
    input('control.loopCount', '4');
    app.click('add-loop-condition');
    input('condition.kind', 'exists');
    const pick = element<HTMLButtonElement>('[data-action="pick"][data-pick-field="condition-locator"]');
    expect(pick.disabled).toBe(false);
    pick.click();
    await vi.waitFor(() => expect(app.requests.some(request => request.method === 'startPick')).toBe(true));
    app.pick({ locator: { css: '#pending', name: '待处理' }, targetId: 'main' });
    app.click('save-edit');
    expect(group().textContent).toMatch(/最多\s*4\s*次/);
    expect(group().textContent).toContain('待处理');
    const saved = await exportAndImport(app);
    expect(saved.steps[0]).toMatchObject({
      target: 'main', control: {
        kind: 'while', loopCount: 4, condition: { kind: 'exists', locator: { css: '#pending', name: '待处理' } },
      },
    });
    const script = await app.runPayload();
    expect(script.steps).toEqual(saved.steps);

    // The fixture captures the playback request. Execute those exact steps against a separate DOM.
    const page = document.implementation.createHTMLDocument();
    page.body.innerHTML = '<p id="pending">待处理</p><button id="submit">提交</button>';
    let count = 0;
    page.querySelector('button')!.onclick = () => { count++; page.getElementById('pending')?.remove(); };
    const unexpected = () => { throw new Error('Unexpected adapter call'); };
    const adapter: CdpAdapter = {
      connect: unexpected, disconnect: unexpected, listTargets: () => [],
      selectTarget: id => expect(id).toBe('main'),
      query: async locator => page.querySelector(locator.css!),
      click: async locator => page.querySelector<HTMLButtonElement>(locator.css!)!.click(),
      fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected, snapshot: unexpected, eval: unexpected,
    };
    await runScript(adapter, script);
    expect(count).toBe(1);
    expect(page.getElementById('pending')).toBeNull();
  });

  it('shows an imported condition, preserves it across a count edit and allows cancelling removal', async () => {
    const app = await bootAppFixture();
    const condition: Assertion = { kind: 'textContains', value: '待核实', waitMs: 15 };
    await app.load(draft(condition));
    expect(group().textContent).toContain('待核实');
    expect(group().textContent).toMatch(/最多\s*5\s*次/);
    edit(app);
    expect(element<HTMLTextAreaElement>('[data-edit-field="condition.value"]').value).toBe('待核实');
    input('control.loopCount', '2');
    app.click('save-edit');
    app.click('remove-loop-condition');
    app.click('close-inspector');
    expect(group().textContent).toMatch(/最多\s*2\s*次/);
    expect((await app.runPayload()).steps[0].control).toMatchObject({ loopCount: 2, condition });
  });

  it('removes a condition only on confirmation and keeps a zero count', async () => {
    const app = await bootAppFixture();
    await app.load(draft({ kind: 'textContains', value: '待核实' }));
    edit(app);
    input('control.loopCount', '0');
    app.click('remove-loop-condition');
    app.click('save-edit');
    expect(group().textContent).not.toContain('待核实');
    const { control } = (await app.runPayload()).steps[0];
    expect(control).toMatchObject({ kind: 'while', loopCount: 0 });
    expect(control).not.toHaveProperty('condition');
  });

  it('keeps an imported condition when the floating loop action is used on that same group', async () => {
    const app = await bootAppFixture();
    const condition: Assertion = { kind: 'exists', locator: { css: '#pending' } };
    await app.load(draft(condition));
    group().click();
    app.click('wrap-while');
    const { steps } = await app.runPayload();
    expect(steps[0].control).toMatchObject({ kind: 'while', loopCount: 5, condition });
  });

  it('locks condition removal until picking finishes', async () => {
    const app = await bootAppFixture();
    await app.load(draft({ kind: 'exists', locator: { css: '#initial' } }));
    edit(app);
    const remove = () => element<HTMLButtonElement>('[data-action="remove-loop-condition"]');
    expect(remove().disabled).toBe(false);
    element<HTMLButtonElement>('[data-action="pick"][data-pick-field="condition-locator"]').click();
    await vi.waitFor(() => expect(app.requests.some(r => r.method === 'startPick')).toBe(true));
    expect(element<HTMLButtonElement>('[data-action="save-edit"]').disabled).toBe(true);
    expect(remove().disabled).toBe(true);
    remove().click();
    app.pick({ locator: { css: '#pending' }, targetId: 'main' });
    expect(remove().disabled).toBe(false);
    app.click('save-edit');
    const { steps } = await app.runPayload();
    expect(steps[0].control?.condition?.locator).toMatchObject({ css: '#pending' });
  });

  it.each(['add-loop-condition', 'remove-loop-condition'])('locks %s during playback', async action => {
    const app = await bootAppFixture();
    const condition: Assertion | undefined = action === 'add-loop-condition'
      ? undefined : { kind: 'exists', locator: { css: '#pending' } };
    await app.load(draft(condition));
    edit(app);
    const button = () => element<HTMLButtonElement>('[data-action="' + action + '"]');
    expect(button().disabled).toBe(false);
    let release!: () => void;
    app.state.playbackGate = new Promise(resolve => { release = resolve; });
    try {
      await app.runPayload();
      expect(element<HTMLButtonElement>('[data-action="save-edit"]').disabled).toBe(true);
      expect(button().disabled).toBe(true);
      button().click();
    } finally {
      release();
    }
    await vi.waitFor(() => expect(button().disabled).toBe(false));
    app.click('save-edit');
    expect((await app.runPayload()).steps[0].control?.condition).toEqual(condition);
  });
});
