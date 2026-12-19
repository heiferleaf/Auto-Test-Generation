import { afterEach, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { contractDom } from './helpers/independent-ui-contract';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('shows relative references in the workbench and preserves them through export and Run all', async () => {
  const files = ['docs/b.txt', 'docs/甲.txt'];
  const script: Script = {
    schema: 'electron-auto-test/step/v2', app: { name: 'Local draft preview' },
    steps: [{
      id: 'attach', source: 'agent', target: 'main', type: 'selectFile',
      locator: { css: '#attachments' }, params: { files },
      expect: { kind: 'textContains', locator: { css: 'output' }, value: 'Ready' },
    }],
  };
  vi.stubEnv('ATG_TEST_FILE_ROOT', 'C:/private-test-folder');
  const app = await contractDom();
  try {
    await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
    app.import(script);
    const node = () => app.document.querySelector<HTMLElement>('[data-cfg-node="attach"]');
    await vi.waitFor(() => expect(node()).toBeTruthy());
    expect(node()!.textContent).toMatch(/文件|附件/);
    node()!.click();
    const visible = app.document.body.textContent + Array.from(
      app.document.querySelectorAll<HTMLInputElement>('input:not([type=hidden]),textarea'), field => field.value,
    ).join(' ');
    for (const file of files) expect(visible).toContain(file);
    expect(visible).not.toContain('private-test-folder');

    const exported = await app.exported();
    expect(exported.steps).toEqual(script.steps);
    expect(JSON.stringify(exported)).not.toContain('private-test-folder');
    expect(app.requests.some(request => request.method === 'playback')).toBe(false);
    app.click('run-all');
    await vi.waitFor(() => expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1));
    const playback = app.requests.find(request => request.method === 'playback')!;
    expect(playback.args[0].steps).toEqual(script.steps);
    expect(JSON.stringify(playback.args)).not.toContain('private-test-folder');
  } finally {
    await app.close();
  }
});
