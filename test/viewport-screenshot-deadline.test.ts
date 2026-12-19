import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { ContextFixture, sourceModule } from './helpers/independent-default-operation-context';

const { runCli } = await import(/* @vite-ignore */ sourceModule('src/cli.ts')) as typeof import('../src/cli');
const { dispatchTool } = await import(/* @vite-ignore */ sourceModule('src/mcp/dispatch.ts')) as typeof import('../src/mcp/dispatch');
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('applies a four-second Page deadline only to automatically collected run evidence', async () => {
  const pixels = await readFile(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url));
  const different = await readFile(new URL('./fixtures/independent-png/blue-2x1-stored.png', import.meta.url));
  const fixture = new ContextFixture();
  await mkdir('scripts/baselines', { recursive: true });
  const folder = await mkdtemp('scripts/baselines/page-deadline-');
  const deadlines: (number | undefined)[] = [];
  try {
    await writeFile(join(folder, 'approved.png'), pixels);
    await writeFile(join(folder, 'different.png'), different);
    await fixture.start({ pageScreenshot: options => { deadlines.push(options?.timeout); return pixels; } });
    const adapter = fixture.adapter;
    const result = await dispatchTool('page.screenshot', { targetId: 'A' }, {
      adapter, loadScript: vi.fn(), launchTarget: vi.fn(), stopTarget: vi.fn(), startWorkbench: vi.fn(), stopWorkbench: vi.fn(),
    });
    expect(result).toMatchObject({ ok: true, data: { pngBase64: pixels.toString('base64') } });
    expect(deadlines.splice(0)).toEqual([undefined]);

    const compare = (name: string): Script => ({ schema: 'electron-auto-test/step/v2', app: { name: 'Approval desk' }, steps: [
      { id: 'compare-receipt', target: 'A', source: 'agent', type: 'assert',
        expect: { kind: 'screenshotMatches', value: basename(folder) + '/' + name } },
    ] });
    expect(await runCli({ adapter, script: compare('approved') })).toEqual({ ok: true });
    expect.soft(deadlines.splice(0), 'CLI baseline acquisition').toEqual([undefined]);
    for (const same of [true, false]) {
      const script = compare(same ? 'approved' : 'different');
      fixture.session.load(script);
      const run = await fixture.session.playback(script);
      expect(run).toMatchObject(same ? { ok: true } : { ok: false, failedStepId: 'compare-receipt' });
      expect.soft(deadlines.splice(0), same ? 'comparison then step image' : 'comparison then failure image')
        .toEqual([undefined, 4000]);
    }
  } finally {
    try { await fixture.stop(); }
    finally { await rm(folder, { recursive: true, force: true }); }
  }
});
