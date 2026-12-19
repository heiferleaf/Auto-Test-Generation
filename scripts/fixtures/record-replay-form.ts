import { randomUUID } from 'node:crypto';
import { deepStrictEqual } from 'node:assert';
import type { Step } from '../../src/types/step';

type Captured = { type: string; target?: Step['target']; locator?: { name?: string; testId?: string }; params?: { value?: unknown } };

/** Every check owns its controls. The renderer counters observe the actual fill and button activation. */
export function recordReplayForm(targets: { id: string; type: string }[]) {
  const explicit = process.env.LIVE_TARGET_ID;
  const pages = targets.filter(target => target.type === 'page' && (!explicit || target.id === explicit));
  if (pages.length !== 1) throw new Error('请选择唯一受测 Page（LIVE_TARGET_ID）');
  const target = pages[0].id;
  const id = 'atg-' + randomUUID();
  const input = id + '-input', button = id + '-button';
  const text = '录制验证 ' + id;
  const root = `document.getElementById(${JSON.stringify(id)})`;
  return {
    target, text, input: { testId: input }, button: { testId: button },
    mount: `(() => {
      const panel = document.createElement('div');
      panel.id = ${JSON.stringify(id)};
      panel.style.cssText = 'position:fixed;top:8px;left:8px;z-index:2147483647;background:white;padding:6px;display:flex';
      const field = document.createElement('input'), button = document.createElement('button');
      field.dataset.testid = ${JSON.stringify(input)};
      field.setAttribute('aria-label', field.dataset.testid);
      button.dataset.testid = ${JSON.stringify(button)};
      button.setAttribute('aria-label', button.dataset.testid);
      button.textContent = '验证';
      panel.dataset.clicks = '0';
      button.addEventListener('click', () => { panel.dataset.clicks = String(Number(panel.dataset.clicks) + 1); });
      panel.append(field, button); document.body.append(panel);
    })()`,
    read: `({ value: ${root}.querySelector('input').value, clicks: Number(${root}.dataset.clicks) })`,
    reset: `(() => { const p = ${root}; p.querySelector('input').value = ''; p.dataset.clicks = '0'; })()`,
    remove: `${root}?.remove()`,
    checkSteps(steps: Captured[]) {
      deepStrictEqual(steps.map(step => [step.type, step.target, step.locator?.testId, step.params?.value]),
        [['fill', target, input, text], ['click', target, button, undefined]], '录制必须完整、按序且仅包含本次受控输入和点击');
    },
    checkResult(state: unknown) { deepStrictEqual(state, { value: text, clicks: 1 }, '输入终值和按钮激活次数'); },
    checkReset(state: unknown) { deepStrictEqual(state, { value: '', clicks: 0 }, '回放前置'); },
  };
}
