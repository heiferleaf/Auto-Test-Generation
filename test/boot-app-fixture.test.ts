// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { RpcClient } from '../src/transport/rpc-client';
import { bootAppFixture } from './helpers/boot-app-fixture';

function nestedDraft(value: string): Script {
  return {
    schema: 'electron-auto-test/step/v2', app: { name: '工单填写' },
    steps: [{
      id: 'group', type: 'wait', source: 'agent', control: { kind: 'sequence' },
      children: [{ id: 'subject', type: 'fill', source: 'agent', locator: { testId: 'subject' }, params: { value } }],
    }],
  };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('app.boot fixture observes the script received by the workbench', () => {
  it.each(['dropped', 'stale'] as const)('rejects a %s replacement even when all nested IDs match', async fault => {
    const app = await bootAppFixture();
    const initial = nestedDraft('first subject');
    await app.load(initial);
    const { UiShell } = await import('../src/ui/shell');
    const loadScript = UiShell.prototype.loadScript;
    const load = vi.spyOn(UiShell.prototype, 'loadScript').mockImplementationOnce(function (this: InstanceType<typeof UiShell>) {
      if (fault === 'stale') loadScript.call(this, initial);
    });
    const replacement = nestedDraft('revised subject');
    await expect(app.load(replacement)).rejects.toThrow();
    expect(load).toHaveBeenCalledWith(replacement);
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  });

  it('rejects the replacement when the renderer leaves a retired child inside the current group', async () => {
    const app = await bootAppFixture();
    await app.load(nestedDraft('first subject'));
    const stale = document.querySelector<HTMLElement>('[data-cfg-node="subject"]')!;
    const { UiShell } = await import('../src/ui/shell');
    const render = UiShell.prototype.render;
    vi.spyOn(UiShell.prototype, 'render').mockImplementation(function (this: InstanceType<typeof UiShell>) {
      render.call(this);
      document.querySelector('[data-cfg-node="group"]')!.appendChild(stale);
    });
    const replacement = nestedDraft('revised subject');
    replacement.steps[0].children![0].id = 'new-subject';
    await expect(app.load(replacement)).rejects.toThrow();
    expect(document.querySelector('[data-cfg-node="new-subject"]')).toBeTruthy();
    expect(document.querySelector('[data-cfg-node="subject"]')).toBe(stale);
  });

  it('loads a revised nested field and then clears the same workbench with a valid empty draft', async () => {
    const app = await bootAppFixture();
    await app.load(nestedDraft('first subject'));
    const revised = nestedDraft('revised subject');
    await app.load(revised);
    document.querySelector<HTMLElement>('[data-cfg-node="group"] [data-cfg-node="subject"]')!.click();
    app.click('edit');
    expect(document.querySelector<HTMLInputElement>('[data-edit-field="params.value"]')?.value).toBe('revised subject');
    await app.load({ ...revised, steps: [] });
    expect(document.querySelectorAll('#app [data-cfg-node]')).toHaveLength(0);
    expect(document.querySelector('#app [data-cfg-empty]')).toBeTruthy();
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(0);
  });

  it('returns an explicit RPC error with the unimplemented method name', async () => {
    await bootAppFixture();
    const client = new RpcClient('ws://localhost/kernel-ws');
    try {
      await expect(client.call('unimplementedFixtureMethod')).rejects.toThrow(/unimplementedFixtureMethod/);
    } finally {
      client.close();
    }
  });
});
