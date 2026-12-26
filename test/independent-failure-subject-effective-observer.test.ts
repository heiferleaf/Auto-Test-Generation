import { describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import type { AssertionKind, Script } from '../src/types/step';
import type { runCli as RunCli } from '../src/cli';
import type { KernelSession as Session } from '../src/session/kernel-session';
import { sourceModule } from './helpers/independent-rd0305-source';

const { runCli } = await import(/* @vite-ignore */ sourceModule('src/cli.ts')) as { runCli: typeof RunCli };
const { KernelSession } = await import(/* @vite-ignore */ sourceModule('src/session/kernel-session.ts')) as { KernelSession: typeof Session };

describe('RD03 effective observation excludes irrelevant inherited locator fields', () => {
  for (const type of ['click', 'assert'] as const) for (const kind of ['titleIs', 'urlMatches', 'expr'] as const satisfies readonly AssertionKind[]) {
    it(`RD03-E01-${type}-${kind} keeps the screenshot without framing an element the condition never observes`, async () => {
      let count = 0;
      const adapter = {
        connect: async () => undefined, getConnectionState: () => ({ connected: true }),
        listTargets: () => [{ id: 'A', type: 'page', title: 'Fixture' }], selectTarget: async () => undefined,
        click: async () => { count++; },
        eval: vi.fn(async (expression: string) => expression === 'document.title' ? 'Actual title' : expression === 'location.href' ? 'https://actual.invalid/' : false),
        readExpression: vi.fn(async (_code: string) => false),
        query: vi.fn(async () => null), snapshot: async () => [], screenshot: vi.fn(async () => Buffer.from('page snapshot marker')),
        locateVisual: vi.fn(async () => ({ x: 500, y: 300, width: 100, height: 60, visible: true, inViewport: true })),
        playback: async (input: Script) => runCli({ adapter: adapter as unknown as CdpAdapter, script: input }),
      };
      const session = new KernelSession(adapter as unknown as KernelAdapter, () => undefined);
      const input: Script = { schema: 'electron-auto-test/step/v1', app: { name: 'Observer fixture' }, steps: [{ id: 'observe', type, target: 'A', source: 'agent', locator: { css: '#save' }, expect: { kind, value: kind === 'expr' ? 'false' : 'Expected value', locator: { css: '#stale-unused-field' } } }] };
      const output = await session.playback(input);
      expect(output.ok).toBe(false); expect(count).toBe(type === 'click' ? 1 : 0);
      expect(adapter.readExpression.mock.calls).toEqual(kind === 'expr' ? [['false']] : []);
      expect(adapter.eval.mock.calls).toEqual(kind === 'expr' ? [] : [[kind === 'titleIs' ? 'document.title' : 'location.href']]);
      expect(adapter.query).not.toHaveBeenCalled();
      expect(session.state.run?.failure?.pngBase64).toBeTruthy();
      expect(session.state.run?.failure?.rect).toBeUndefined(); expect(adapter.locateVisual).not.toHaveBeenCalled();
    });
  }
});
