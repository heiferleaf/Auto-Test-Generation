import { describe, expect, it, vi } from 'vitest';
import type { Browser } from 'playwright';
import type { enumerateTargets as Enumerate } from '../src/cdp/targets';
import { sourceModule } from './helpers/independent-rd0305-source';

const { enumerateTargets } = await import(/* @vite-ignore */ sourceModule('src/cdp/targets.ts')) as { enumerateTargets: typeof Enumerate };
const raw = (id: string) => ({ id, type: 'page', title: 'same', url: 'https://fixture.invalid/same' });

describe('RD05 independent identity session boundary', () => {
  for (const failure of ['creation', 'detach'] as const) {
    it(`RD05-B01-${failure} rejected session lifecycle does not guess or discard another trustworthy page`, async () => {
      const a = { url: () => raw('A').url, isClosed: () => false }; const b = { url: () => raw('B').url, isClosed: () => false };
      const sessions = ['A', 'B'].map(id => ({ send: vi.fn(async () => ({ targetInfo: { targetId: id } })), detach: vi.fn(async () => { if (id === 'A' && failure === 'detach') throw new Error('detach transport lost'); }) }));
      const context = { pages: () => [a, b], newCDPSession: vi.fn(async (page: unknown) => {
        if (page === a && failure === 'creation') throw new Error('Page closed before attaching');
        return sessions[page === a ? 0 : 1];
      }) };
      Object.assign(a, { context: () => context }); Object.assign(b, { context: () => context });
      const browser = { contexts: () => [context] } as unknown as Browser;
      // There is no Page whose native ID is 'unconfirmed'; equal URL/title cannot supply one.
      const entries = await enumerateTargets(browser, [raw('unconfirmed'), raw('B')]);
      expect(entries.map(e => e.info.id)).toEqual(['B']); expect(entries[0].page).toBe(b);
      expect(sessions[1].detach).toHaveBeenCalledOnce();
      if (failure === 'detach') expect(sessions[0].detach).toHaveBeenCalledOnce();
      else expect(sessions[0].detach).not.toHaveBeenCalled();
    });
  }
});
