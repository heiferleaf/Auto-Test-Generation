import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import type { Locator, Script, Step } from '../src/types/step';
import { contractDom } from './helpers/independent-ui-contract';

function clickStep(id: string): Step {
  return { id, type: 'click', source: 'agent', locator: { testId: id } };
}

async function editImportedLoop(app: Awaited<ReturnType<typeof contractDom>>, initial: number) {
  const script: Script = {
    schema: 'electron-auto-test/step/v1',
    app: { name: '循环编辑测试' },
    steps: [
      {
        id: 'loop', type: 'repeat', source: 'agent',
        control: { kind: 'while', name: '处理订单', loopCount: initial },
        children: [clickStep('submit-order')],
      },
      clickStep('finish'),
    ],
  };
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  app.import(script);
  const group = () => app.document.querySelector<HTMLElement>('[data-cfg-node="loop"]');
  await vi.waitFor(() => expect(group()).toBeTruthy());
  group()!.click();
  app.click('edit');
  const countField = app.document.querySelector<HTMLInputElement>('[data-edit-field="control.loopCount"]');
  expect(countField?.value).toBe(String(initial));
  return script;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('工作台循环次数的编辑、导出与整稿运行', () => {
  it.each([
    { title: '把次数改为 0', initial: 2, field: 'control.loopCount', value: '0', count: 0 },
    { title: '仅重命名导入的零次组', initial: 0, field: 'control.name', value: '新组名', count: 0 },
    { title: '把次数改为 2', initial: 1, field: 'control.loopCount', value: '2', count: 2 },
    { title: '清空次数后使用默认 1 次', initial: 2, field: 'control.loopCount', value: '', count: 1 },
  ])('$title', async ({ initial, field, value, count }) => {
    const app = await contractDom();
    try {
      const effects: Array<string | undefined> = [];
      const adapter = {
        async click(locator: Locator) { effects.push(locator.testId); },
      } as CdpAdapter;
      app.setPlaybackHandler(async (submitted, fromStepId) => {
        await runScript(adapter, submitted, undefined, fromStepId);
        return { ok: true };
      });

      const script = await editImportedLoop(app, initial);
      app.set(field, value);
      app.click('save-edit');

      const exported = await app.exported();
      expect.soft(exported.steps[0].control).toEqual({
        kind: 'while', name: field === 'control.name' ? value : '处理订单', loopCount: count,
      });
      expect(exported.steps[0].children).toEqual(script.steps[0].children);
      app.click('run-all');
      await vi.waitFor(() => {
        expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1);
        expect(app.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false);
      });
      expect(effects).toEqual([...Array(count).fill('submit-order'), 'finish']);
    } finally {
      await app.close();
    }
  });

  it('保存零次后再提交非法次数，清除成功提示并保留输入和原稿，纠正后可以保存', async () => {
    const app = await contractDom();
    try {
      const original = await editImportedLoop(app, 0);
      const saveButton = () => app.document.querySelector('[data-action="save-edit"]')?.textContent ?? '';
      const saveNotice = () => app.document.querySelector('[data-save-notice]')?.textContent ?? '';
      app.click('save-edit');
      expect(saveButton()).toContain('已保存');
      expect(saveNotice()).toContain('已保存');
      app.set('control.loopCount', 'abc');
      app.click('save-edit');

      const field = app.document.querySelector<HTMLInputElement>('[data-edit-field="control.loopCount"]');
      const inlineError = Array.from(app.document.querySelectorAll<HTMLElement>('[role="alert"], [aria-live], [data-banner], [data-edit-area]'))
        .some(node => !node.closest('[hidden]') && /整数|无效|非法|格式有误/.test(node.textContent ?? ''));
      expect.soft(Boolean(field?.validationMessage) || inlineError).toBe(true);
      expect.soft(field?.value).toBe('abc');
      expect.soft(saveButton()).not.toContain('已保存');
      expect.soft(saveNotice()).not.toContain('已保存');
      expect.soft((await app.exported()).steps).toEqual(original.steps);

      app.set('control.loopCount', '2');
      app.click('save-edit');
      expect((await app.exported()).steps[0].control.loopCount).toBe(2);
    } finally {
      await app.close();
    }
  });
});
