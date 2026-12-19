import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter, TargetInfo } from '../src/cdp/adapter';
import type { Locator, Script } from '../src/types/step';
import { candidateRoot, contractDom } from './helpers/independent-ui-contract';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';

const cliPath = join(candidateRoot, 'src/cli.ts').replaceAll('\\', '/');
const { runCli } = await import(/* @vite-ignore */ cliPath) as typeof import('../src/cli');
const adapterPath = join(candidateRoot, 'src/cdp/adapter.ts').replaceAll('\\', '/');
const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ adapterPath) as typeof import('../src/cdp/adapter');
const guest = '8B12C1800C44AE7EBD226DD127AB716D';
const targets: TargetInfo[] = [
  { id: 'main', type: 'page', title: '订单工作台' },
  { id: guest, type: 'webview', title: '审批表单' },
];
const objectName = '提交审批';
const script: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '订单审核' },
  steps: [{ id: 'submit', type: 'click', source: 'agent', target: guest, locator: { role: 'button', name: objectName } }],
};
let app: Awaited<ReturnType<typeof contractDom>>;
beforeEach(async () => {
  app = await contractDom(2, undefined, { listedTargets: Promise.resolve(targets) });
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  app.import(script);
  await vi.waitFor(() => expect(app.document.querySelector('[data-cfg-node="submit"]')).toBeTruthy());
});
afterEach(async () => { await app?.close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function runToCompletedFailure() {
  app.click('run-all');
  await vi.waitFor(() => {
    expect(app.document.querySelector('[data-cfg-node="submit"]')?.getAttribute('data-cfg-status')).toBe('fail');
    expect(app.document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false);
  });
}

function presentedText(element: Element): string {
  const copy = element.cloneNode(true) as Element;
  copy.querySelectorAll('details:not([open]) > :not(summary), [hidden]').forEach(node => node.remove());
  const fields = copy.querySelectorAll<HTMLInputElement>('input, textarea, select');
  return [copy.textContent, ...Array.from(fields, field => field.value)].join(' ');
}

describe('presenting a step bound to an embedded form', () => {
  it('names the action and object by default and discloses the read-only technical target on demand', async () => {
    const card = app.document.querySelector<HTMLElement>('[data-cfg-node="submit"]')!;
    expect(card.textContent).toMatch(/点击.*提交审批/);
    expect(card.textContent).not.toContain(guest);
    card.click();
    app.click('edit');
    const area = app.document.querySelector('[data-edit-area]')!;
    const title = area.querySelector('.ui-shell-edit-title')?.textContent;
    expect(title).toMatch(/点击.*提交审批/);
    expect.soft(presentedText(area), 'collapsed editor').not.toContain(guest);

    const details = Array.from(area.querySelectorAll('details')).find(section => {
      const label = section.querySelector('summary')?.textContent ?? '';
      return /来源|定位/.test(label) && (section.textContent?.includes(guest)
        || Array.from(section.querySelectorAll<HTMLInputElement>('input, textarea')).some(field => field.value === guest));
    });
    expect(details, 'source identifier under a technical disclosure').toBeDefined();
    expect(details!.open).toBe(false);
    const summary = details!.querySelector('summary')!;
    summary.click();
    expect(details!.open).toBe(true);
    expect(presentedText(details!)).toContain(guest);
    for (const field of details!.querySelectorAll<HTMLInputElement>('input, textarea, select, [contenteditable="true"]')) {
      if (field.value === guest || field.textContent?.includes(guest)) expect(field.readOnly || field.disabled).toBe(true);
    }
    summary.click();
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual(script.steps);
  });

  it('executes on the saved guest and reports its business object and failure reason without the technical ID', async () => {
    let selected = 'main';
    const attempts: Array<{ target: string; locator: Locator }> = [];
    const adapter: CdpAdapter = {
      connect: vi.fn(), disconnect: vi.fn(), listTargets: () => targets, selectTarget(id) { selected = id; },
      async click(locator) {
        attempts.push({ target: selected, locator });
        throw new Error('审批服务暂不可用');
      },
      fill: vi.fn(), select: vi.fn(), hover: vi.fn(), wait: vi.fn(), eval: vi.fn(), snapshot: vi.fn(), query: vi.fn(),
    };
    app.setPlaybackHandler(received => runCli({ adapter, script: received }));
    await runToCompletedFailure();
    expect(attempts).toEqual([{ target: guest, locator: script.steps[0].locator }]);
    const runs = app.requests.filter(request => request.method === 'playback');
    expect(runs).toHaveLength(1);
    expect(runs[0].args[0].steps).toEqual(script.steps);
    const notice = app.document.querySelector('[data-run-notice]')?.textContent;
    expect(notice).toContain(objectName);
    expect(notice).toContain('审批服务暂不可用');
    expect(notice).not.toContain(guest);
  });

  it('reports an unavailable step interface in plain language and retains the full failure under technical details', async () => {
    // The saved script still names the guest, but only the main Page exists on this connection.
    prepareTransportConnection();
    const adapter = new PlaywrightCdpAdapter();
    const click = vi.spyOn(adapter, 'click');
    let rawError: string | undefined;
    app.setPlaybackHandler(async received => {
      const result = await runCli({ adapter, script: received, connectOpts: { port: 9222 } });
      rawError = result.error;
      return result;
    });
    try {
      await runToCompletedFailure();
      expect(click).not.toHaveBeenCalled();
      expect(rawError).toContain('CDP_TARGET_NOT_FOUND');
      expect(rawError).toContain(guest);
      const notice = app.document.querySelector('[data-run-notice]')!;
      const visible = presentedText(notice);
      expect(visible).toContain(objectName);
      expect.soft(visible).toMatch(/界面|窗口|页面/);
      expect.soft(visible).toMatch(/未找到|找不到|已关闭|不可用|已失联|无法找到|已断开|失去/);
      expect.soft(visible).not.toContain('CDP_TARGET_NOT_FOUND');
      expect.soft(visible).not.toContain(guest);
      const disclosure = Array.from(app.document.querySelectorAll('details')).find(details =>
        /技术|错误详情/.test(details.querySelector('summary')?.textContent ?? ''));
      expect(disclosure, 'details of the missing interface error').toBeDefined();
      expect(disclosure!.open).toBe(false);
      disclosure!.querySelector('summary')!.click();
      expect(disclosure!.open).toBe(true);
      expect(presentedText(disclosure!)).toContain(rawError);
    } finally {
      await adapter.disconnect();
    }
  });
});
