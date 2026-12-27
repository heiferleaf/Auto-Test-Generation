import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, onTestFinished, vi } from 'vitest';
import { isNonActionableName, isNonActionableRole, sanitizeLocator, actionableName } from '../src/recorder/inject';
import { Recorder } from '../src/recorder/recorder';
import { ContextFixture } from './helpers/independent-default-operation-context';

describe('isNonActionableName', () => {
  it('过长文案、屏幕阅读器说明、带快捷键的长帮助不当 name', () => {
    expect(isNonActionableName('x'.repeat(81))).toBe(true);
    expect(isNonActionableName('The editor is not accessible. To enable screen reader optimized mode, use Shift+Alt+F1')).toBe(true);
    expect(isNonActionableName('Press Ctrl+K to enable the command palette overlay')).toBe(true);
    expect(isNonActionableName('Chat')).toBe(false);
    expect(isNonActionableName('Save')).toBe(false);
    expect(isNonActionableName('发送 (Ctrl+Enter)')).toBe(false);
    expect(isNonActionableName(undefined)).toBe(false);
  });

  it('负例：某段 overlay 长文案不得被当成可操作 name（不是中文词表）', () => {
    const overlay = '现在无法访问编辑器。 若要启用屏幕阅读器优化模式，请使用 Shift+Alt+F1';
    expect(isNonActionableName(overlay)).toBe(true);
  });

  it('sanitizeLocator 去掉帮助文案 name，保留 role/css', () => {
    const overlay = '现在无法访问编辑器。 若要启用屏幕阅读器优化模式，请使用 Shift+Alt+F1';
    const out = sanitizeLocator({ role: 'textbox', name: overlay, css: 'div > div' });
    expect(out?.name).toBeUndefined();
    expect(out?.role).toBe('textbox');
    expect(out?.css).toBe('div > div');
    expect(sanitizeLocator({ role: 'button', name: 'Save' })?.name).toBe('Save');
    expect(sanitizeLocator({ role: 'presentation', css: 'div > span' })?.role).toBeUndefined();
    expect(actionableName('发送\r\n[Alt] 发送到新聊天 (Ctrl+Shift+Enter)')).toBe('发送');
  });
});

describe('isNonActionableRole', () => {
  it('presentation / none 不可作为回放 role', () => {
    expect(isNonActionableRole('presentation')).toBe(true);
    expect(isNonActionableRole('none')).toBe(true);
    expect(isNonActionableRole('button')).toBe(false);
    expect(isNonActionableRole('textbox')).toBe(false);
  });
});

describe('fillOnPage 不得绑定某一款 App 的 class', () => {
  it('targets.ts 不含 monaco / 聊天框专用选择器', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const src = readFileSync(join(here, '../src/cdp/targets.ts'), 'utf8');
    expect(src).not.toMatch(/monaco-editor|interactive-input-part|native-edit-context|textarea\.inputarea|view-lines/);
    expect(src).not.toMatch(/fillCandidateCss|VISIBLE_FILL_CSS|isA11yOverlayName/);
  });
});

describe('旧录制的点击目标身份', () => {
  const help = 'The editor is not accessible. To enable screen reader optimized mode, use Shift+Alt+F1';
  async function buttons() {
    const desk = new ContextFixture();
    onTestFinished(async () => {
      try { await desk.stop(); }
      finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    });
    await desk.start();
    desk.adapter.selectTarget(desk.mainId);
    const doc = desk.a.window.document as Document;
    doc.body.insertAdjacentHTML('afterbegin', `
      <button id="other" style="position:fixed;left:200px;top:10px;width:160px;height:32px">Archive</button>
      <span role="presentation" id="icon" style="position:fixed;left:400px;top:10px;width:32px;height:32px">★</span>
      <span role="none" id="mark" style="position:fixed;left:450px;top:10px;width:32px;height:32px">●</span>`);
    const actions: string[] = [];
    for (const type of ['mousedown', 'click']) {
      doc.addEventListener(type, event => actions.push(type + ':' + (event.target as Element).id), true);
    }
    return { desk, doc, actions };
  }

  it.each(['button', 'presentation', 'none'])('名称是辅助说明且旧角色为 %s 时，仅点击 CSS 指定的第二个按钮', async role => {
    const { desk, actions } = await buttons();
    const locator = sanitizeLocator({ css: '#manage', role, name: help });
    expect(locator?.css).toBe('#manage');
    expect(locator?.name).toBeUndefined();
    expect(locator?.role).toBe(role === 'button' ? 'button' : undefined);
    const recorder = new Recorder();
    recorder.record({ type: 'click', target: desk.mainId, locator });
    const draft = recorder.buildScript({ name: 'Actions' });
    expect(draft.steps).toMatchObject([{ type: 'click', source: 'recorded', locator }]);
    expect(await desk.session.playback(draft)).toMatchObject({ ok: true });
    expect(actions).toEqual(['mousedown:manage', 'click:manage']);
    expect(desk.counts()).toEqual({ A: 1, B: 0 });
  });

  it.each(['名称冲突', '显式指定了不匹配的辅助说明', '目标消失'])('%s时不得改点相邻的同类按钮', async fault => {
    const { desk, doc, actions } = await buttons();
    if (fault === '目标消失') doc.getElementById('manage')!.remove();
    const name = fault === '名称冲突' ? 'Archive' : fault === '目标消失' ? undefined : help;
    await expect(desk.adapter.click({ css: '#manage', role: 'button', name })).rejects.toThrow(/点击|目标|匹配|定位|not found|conflict/i);
    expect(actions).toEqual([]);
    expect(desk.counts()).toEqual({ A: 0, B: 0 });
  });
});
