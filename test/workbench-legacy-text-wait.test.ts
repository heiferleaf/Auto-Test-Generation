import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { contractDom } from './helpers/independent-ui-contract';

type Workbench = Awaited<ReturnType<typeof contractDom>>;
let workbench: Workbench | undefined;
afterEach(async () => {
  await workbench?.close();
  workbench = undefined;
  vi.unstubAllGlobals();
});

function draft(schema: Script['schema'], params: Step['params']): Script {
  const shot = (color: 'blue' | 'red') => 'data:image/png;base64,' +
    readFileSync(new URL(`./fixtures/independent-png/${color}-2x1-stored.png`, import.meta.url)).toString('base64');
  return {
    schema, app: { name: '订单查询' }, note: '复核订单回执',
    shots: { receipt: shot('blue'), pause: shot('red') },
    steps: [
      { id: 'receipt', type: 'wait', source: 'agent', params },
      { id: 'pause', type: 'wait', source: 'manual', params: { durationMs: 375 } },
    ],
  };
}

async function importDraft(script: Script) {
  const app = workbench = await contractDom(1);
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  app.import(script);
  await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="receipt"]')).toBeTruthy());
  return app;
}

function edit(app: Workbench, id: string) {
  app.document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`)!.click();
  app.click('edit');
}

const upperBound = /最长|至多|最多|上限|超时/;
const tenSeconds = /10[,，]?000\s*(?:ms|毫秒)|10\s*(?:s|秒)/i;

describe('editing imported whole-page text waits in the workbench', () => {
  it('shows the v1 search text and default deadline and retains that deadline after editing just the text', async () => {
    const script = draft('electron-auto-test/step/v1', { key: '已签收' });
    const app = await importDraft(script);
    const card = app.document.querySelector('[data-cfg-node="receipt"]')?.textContent;
    expect.soft(card).toContain('已签收');
    expect.soft(card).toMatch(upperBound);
    expect.soft(card).toMatch(tenSeconds);

    edit(app, 'receipt');
    expect(app.document.querySelector<HTMLInputElement>('[data-edit-field="params.key"]')?.value).toBe('已签收');
    const deadline = app.document.querySelector<HTMLInputElement>('[data-edit-field="params.durationMs"]')!;
    expect(deadline).toBeTruthy();
    const deadlineLabel = deadline.closest('label')?.textContent ?? '';
    expect(deadlineLabel).toMatch(upperBound);
    expect(`${deadline.value} ${deadline.placeholder} ${deadlineLabel}`).toMatch(/10[,，]?000|10\s*(?:s|秒)/i);
    app.set('params.key', '新回执');
    app.click('save-edit');
    const saved = (await app.exported()) as Script;
    expect(saved.schema).toBe(script.schema);
    const [receipt, pause] = saved.steps;
    expect(receipt).toMatchObject({ id: 'receipt', type: 'wait', params: { key: '新回执' } });
    expect(receipt.params).not.toHaveProperty('durationMs');
    expect(pause).toEqual(script.steps[1]);
  });

  it('discards edits on close, then saves the v2 text and an explicit zero deadline', async () => {
    const script = draft('electron-auto-test/step/v2', { key: '等待出库', durationMs: 725 });
    const app = await importDraft(script);
    edit(app, 'receipt');
    app.set('params.key', 'discarded');
    app.set('params.durationMs', '350');
    app.click('close-inspector');
    expect(await app.exported()).toEqual(script);

    edit(app, 'receipt');
    app.set('params.key', '出库完成');
    app.set('params.durationMs', '0');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([
      { ...script.steps[0], params: { key: '出库完成', durationMs: 0 } }, script.steps[1],
    ]);
    const card = app.document.querySelector('[data-cfg-node="receipt"]')?.textContent;
    expect(card).toContain('出库完成');
    expect(card).toMatch(/(?:^|\D)0\s*(?:ms|毫秒|s|秒)/i);
    expect(card).toMatch(upperBound);
    app.click('close-inspector');
    edit(app, 'receipt');
    app.set('params.key', '已核对');
    app.click('save-edit');
    expect((await app.exported()).steps[0].params).toEqual({ key: '已核对', durationMs: 0 });
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  });

  it('preserves an imported CRLF search string exactly when only the deadline changes', async () => {
    const key = ' 回执\r\n已签收 ';
    const script = draft('electron-auto-test/step/v1', { key, durationMs: 300 });
    const app = await importDraft(script);
    edit(app, 'receipt');
    app.set('params.durationMs', '800');
    app.click('save-edit');

    expect(await app.exported()).toEqual({
      ...script,
      steps: [{ ...script.steps[0], params: { key, durationMs: 800 } }, script.steps[1]],
    });
  });

  it('cancels a multiline draft, then saves the edited LF text and shows both lines on the card', async () => {
    const script = draft('electron-auto-test/step/v2', { key: '原始回执', durationMs: 0 });
    const app = await importDraft(script);
    edit(app, 'receipt');
    app.set('params.key', '取消第一行\n取消第二行');
    app.click('close-inspector');
    expect(await app.exported()).toEqual(script);

    edit(app, 'receipt');
    const key = '包裹已出库\n请查验';
    app.set('params.key', key);
    expect.soft(app.document.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-edit-field="params.key"]')?.value).toBe(key);
    app.click('save-edit');
    expect.soft(await app.exported()).toEqual({
      ...script,
      steps: [{ ...script.steps[0], params: { key, durationMs: 0 } }, script.steps[1]],
    });
    const card = app.document.querySelector('[data-cfg-node="receipt"]')?.textContent;
    expect(card).toContain('包裹已出库');
    expect(card).toContain('请查验');
    expect(card).not.toContain('包裹已出库请查验');
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  });

  it.each([
    { reason: 'empty text', text: '', deadline: '50' },
    { reason: 'negative deadline', text: '应保留原文字', deadline: '-1' },
  ])('preserves the whole saved draft when saving an invalid $reason', async ({ text, deadline }) => {
    const script = draft('electron-auto-test/step/v2', { key: '已出库', durationMs: 350 });
    const app = await importDraft(script);
    edit(app, 'receipt');
    app.set('params.key', text);
    app.set('params.durationMs', deadline);
    app.click('save-edit');
    expect(await app.exported()).toEqual(script);
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  });

  it('keeps the corrected save confirmation visible until its own dismissal time', async () => {
    const script = draft('electron-auto-test/step/v2', { key: '待签收', durationMs: 350 });
    const app = await importDraft(script);
    edit(app, 'receipt');
    const notice = () => app.document.querySelector('[data-save-notice]')?.textContent ?? '';
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      app.set('params.key', '已签收');
      app.click('save-edit');
      expect(notice()).toContain('已保存');
      vi.advanceTimersByTime(1000);
      expect(notice()).toContain('已保存');
      app.set('params.durationMs', '-1');
      app.click('save-edit');
      expect(notice()).toBe('');
      app.set('params.durationMs', '200');
      app.click('save-edit');
      expect(notice()).toContain('已保存');

      // The first save is now 1600 ms old. The corrected save is only 600 ms old.
      vi.advanceTimersByTime(600);
      expect.soft(notice(), 'corrected save at age 600 ms').toContain('已保存');
      vi.advanceTimersByTime(1000);
      expect(notice()).toBe('');
    } finally {
      vi.useRealTimers();
    }
    expect((await app.exported()).steps[0].params).toEqual({ key: '已签收', durationMs: 200 });
  });

  it('still displays and edits a fixed pause as a duration', async () => {
    const script = draft('electron-auto-test/step/v2', { key: '待验收', durationMs: 0 });
    const app = await importDraft(script);
    expect(app.document.querySelector('[data-cfg-node="pause"]')?.textContent).toMatch(/375\s*(?:ms|毫秒)/i);
    edit(app, 'pause');
    app.set('params.durationMs', '420');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([
      script.steps[0], { ...script.steps[1], params: { durationMs: 420 } },
    ]);
  });
});
