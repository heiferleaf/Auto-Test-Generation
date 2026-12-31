// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

type App = Awaited<ReturnType<typeof bootAppFixture>>;
const receipt = { css: '#receipt-427', name: '订单回执' };
const text = '已受理 427';
const card = () => document.querySelector<HTMLElement>('[data-cfg-top][data-cfg-node]')!;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function enter(path: 'assertion.value' | 'params.timeoutMs', value: string) {
  const input = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-edit-field="${path}"]`)!;
  if (path === 'assertion.value') expect(input).toBeInstanceOf(HTMLTextAreaElement);
  expect(input.disabled || input.readOnly).toBe(false);
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function exported(app: App): Promise<Script> {
  const downloads: Blob[] = [];
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(blob: Blob) { downloads.push(blob); return 'blob:whole-text'; }
    static revokeObjectURL() {}
  });
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  app.click('export');
  await vi.waitFor(() => expect(download).toHaveBeenCalledTimes(1));
  expect(downloads).toHaveLength(1);
  const json = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(downloads[0]);
  });
  return JSON.parse(json);
}

describe.each(['assert', 'waitUntil'] as const)('工作台正文条件 %s', type => {
  it.each(['插入整页', '编辑整页', '插入后点选区域'])('%s，保存、导出和运行使用同一份条件', async scenario => {
    const app = await bootAppFixture();
    const editing = scenario === '编辑整页';
    const picking = scenario === '插入后点选区域';
    await app.load({
      schema: 'electron-auto-test/step/v2', app: { name: '订单' },
      steps: editing ? [{
        id: 'verify', type, source: 'agent', target: 'main',
        params: { assertion: { kind: 'textContains', value: '待处理' }, ...(type === 'waitUntil' ? { timeoutMs: 2300 } : {}) },
      }] : [],
    });
    if (editing) {
      card().click();
      app.click('edit');
      expect(document.querySelector<HTMLTextAreaElement>('[data-edit-field="assertion.value"]')?.value).toBe('待处理');
    } else {
      app.click('insert');
      document.querySelector<HTMLButtonElement>(`[data-insert-type="${type}"]`)!.click();
      const kind = document.querySelector<HTMLSelectElement>('[data-edit-field="assertion.kind"]')!;
      kind.value = 'textContains';
      expect(kind.value).toBe('textContains');
      kind.dispatchEvent(new Event('change', { bubbles: true }));
    }
    enter('assertion.value', text);
    if (type === 'waitUntil') enter('params.timeoutMs', '4170');
    if (picking) {
      app.click('pick');
      await vi.waitFor(() => expect(app.requests.filter(r => r.method === 'startPick')).toHaveLength(1));
      app.pick({ targetId: 'main', locator: receipt });
      await vi.waitFor(() => expect(document.querySelector('[data-pick-mode]')).toBeNull());
    }
    app.click('save-edit');
    expect(document.querySelector('[data-save-notice]')).toBeTruthy();
    const saved = await exported(app);
    expect(saved.steps).toHaveLength(1);
    const [step] = saved.steps;
    expect(step.id).toBe(editing ? 'verify' : card().dataset.cfgNode);
    expect(step.type).toBe(type);
    expect(step.source).toBe(editing ? 'agent' : 'manual');
    expect(step.expect).toBeUndefined();
    expect(step.locator).toBeUndefined();
    expect(step.params).not.toHaveProperty('locator');
    expect(step.params?.assertion).toEqual({ kind: 'textContains', value: text, ...(picking ? { locator: receipt } : {}) });
    if (type === 'waitUntil') expect(step.params?.timeoutMs).toBe(4170);
    if (editing || picking) expect(step.target).toBe('main');
    expect(card().textContent).toContain(text);
    const detail = document.querySelector('[data-detail]')!.textContent;
    if (picking) {
      expect(card().textContent).toContain(receipt.name);
      expect(card().textContent).not.toContain('整页');
      expect(detail).not.toContain('整页文本，无需点选');
    } else {
      expect(card().textContent).toContain('整页');
      expect(detail).toContain('整页');
      expect(detail).not.toMatch(/\bstatus\b/i);
    }
    expect(app.requests.filter(r => r.method === 'startPick')).toHaveLength(picking ? 1 : 0);
    expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(0);

    // 用回执确认实际发出的步骤和界面上的失败归因，夹具不执行被测软件。
    const reason = type === 'waitUntil' ? '等待超时，尚未收到回执 427' : '断言失败，回执 427 不匹配';
    app.state.playbackResult = { ok: false, failedStepId: step.id, error: reason };
    expect((await app.runPayload()).steps).toEqual(saved.steps);
    await vi.waitFor(() => {
      expect(card().dataset.cfgStatus).toBe('fail');
      expect(document.querySelector('[data-run-notice]')?.textContent).toContain(reason);
    });
    expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(1);
  });
});
