// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { SessionSnapshot } from '../src/session/shared-state';
import type { Script, Step } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

const failedPng = readFileSync('test/fixtures/independent-png/red-2x1-stored.png').toString('base64');
const earlierPng = readFileSync('test/fixtures/independent-png/blue-2x1-stored.png').toString('base64');
const rect = { x: 1, y: 0, width: 1, height: 1, visible: true, inViewport: true, viewportWidth: 2, viewportHeight: 1 };
const error = '读取队列时连接断开';
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const card = (id: string) => document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`)!;
const stage = () => document.querySelector<HTMLElement>('[data-stage]')!;
type Kind = 'if' | 'while';

function draft(kind: Kind): Script {
  const condition = { kind: 'visible', locator: { css: '#pending' } } as const;
  return {
    schema: 'electron-auto-test/step/v2', app: { name: 'Queue' },
    steps: [click('inspect'), {
      id: 'gate', type: kind === 'if' ? 'assert' : 'repeat', source: 'agent', target: 'main',
      control: kind === 'if' ? { kind, condition } : { kind, condition, loopCount: 3 },
      children: kind === 'if' ? [click('submit'), click('skip')] : [click('submit')],
    }],
    shots: { inspect: earlierPng },
  };
}

function failedSession(kind: Kind): SessionSnapshot {
  return {
    sessionId: 'queue', revision: 1, connected: true, mode: 'idle', script: draft(kind),
    targets: [{ id: 'main', type: 'page', title: 'Queue' }],
    run: {
      id: 'stopped', kind: 'script', status: 'failed', steps: { inspect: 'pass', gate: 'fail' },
      result: { ok: false, failedStepId: 'gate', error }, error,
      failure: { stepId: 'gate', target: 'main', pngBase64: failedPng, rect },
    },
  };
}

function expectFailurePreview(phase: string) {
  expect.soft(card('gate').dataset.cfgSelected, phase).toBe('true');
  expect.soft(stage().dataset.previewEmpty, phase).not.toBe('true');
  expect.soft(stage().dataset.previewStep, phase).toBe('gate');
  expect.soft(stage().dataset.failureCapture, phase).toBe('ready');
  expect.soft(stage().querySelector('img')?.getAttribute('src'), phase).toBe('data:image/png;base64,' + failedPng);
  const box = stage().querySelector<HTMLElement>('[data-highlight-step="gate"].is-fail');
  expect.soft(box?.style, phase).toMatchObject({ left: '1px', top: '0px', width: '1px', height: '1px' });
  expect.soft(document.querySelector('[data-preview-status="fail"]')?.textContent ?? '', phase).toContain('失败现场');
}

function expectBlankPreview() {
  expect(stage().dataset.previewEmpty).toBe('true');
  expect(stage().querySelector('img, [data-highlight]')).toBeNull();
  expect(stage().dataset.failureCapture).toBeUndefined();
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it.each(['while', 'if'] as const)('restores and reopens the actual failed %s condition after visiting a different leaf', async kind => {
  const app = await bootAppFixture();
  // A refreshed workbench only receives the terminal state. It must never replay or recapture the failure.
  app.session(failedSession(kind));
  expectFailurePreview('on recovery');
  const notice = document.querySelector('[data-run-notice]')?.textContent;
  expect.soft(notice).toContain(error);
  expect.soft(notice).toMatch(kind === 'while' ? /循环|while/i : /选择|判断|分支|if/i);
  expect.soft(notice).toContain('pending');
  expect.soft(notice).not.toContain('未设置条件');
  card('inspect').click();
  expect(stage().dataset.previewStep).toBe('inspect');
  expect(stage().querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,' + earlierPng);
  expect(stage().querySelector('[data-highlight-step="gate"]')).toBeNull();
  card('gate').click();
  expectFailurePreview('on reselection');
  const live = ['playback', 'screenshot', 'captureStepShot', 'locateVisual', 'locateHighlight'];
  expect(app.requests.filter(r => live.includes(r.method))).toEqual([]);
});

it.each(['while', 'if'] as const)('keeps a %s group blank before execution, on multi-selection and after success', async kind => {
  const app = await bootAppFixture();
  await app.load(draft(kind));
  card('gate').click();
  expectBlankPreview();
  const snapshot = failedSession(kind);
  app.session(snapshot);
  card('inspect').dispatchEvent(new MouseEvent('click', { bubbles: true, ctrlKey: true }));
  expect(document.querySelectorAll('[data-cfg-selected="true"]')).toHaveLength(2);
  expectBlankPreview();
  app.session({ ...snapshot, revision: 2, run: {
    id: 'next', kind: 'script', status: 'passed', result: { ok: true },
    steps: { inspect: 'pass', gate: 'pass', submit: 'pass' },
  } });
  card('gate').click();
  expect(card('gate').dataset.cfgStatus).toBe('pass');
  expectBlankPreview();
});
