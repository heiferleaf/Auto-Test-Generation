import { describe, expect, it, vi } from 'vitest';
import type { Browser, Page } from 'playwright';
import type { enumerateTargets as Enumerate } from '../src/cdp/targets';
import { sourceModule } from './helpers/independent-rd0305-source';

const { enumerateTargets } = await import(/* @vite-ignore */ sourceModule('src/cdp/targets.ts')) as { enumerateTargets: typeof Enumerate };
const sameUrl = 'https://fixture.invalid/same';
const raw = (id: string) => ({ id, type: 'page', title: 'Identical title', url: sameUrl });

function fixture(identities: Array<string | Error | undefined>) {
  const sessions = identities.map(identity => ({
    send: vi.fn(async (method: string) => {
      if (method !== 'Target.getTargetInfo') throw new Error(`Unexpected CDP method ${method}`);
      if (identity instanceof Error) throw identity;
      return { targetInfo: { targetId: identity, type: 'page', url: sameUrl, title: 'Identical title' } };
    }), detach: vi.fn(async () => undefined),
  }));
  const pages = identities.map(() => ({ url: () => sameUrl, title: async () => 'Identical title', isClosed: () => false }));
  const context = { pages: () => pages, newCDPSession: vi.fn(async (page: unknown) => {
    const index = pages.indexOf(page as typeof pages[number]);
    if (index < 0) throw new Error('Wrong BrowserContext owns Page');
    return sessions[index];
  }) };
  for (const page of pages) Object.assign(page, { context: () => context });
  return { browser: { contexts: () => [context] } as unknown as Browser, pages, sessions, context };
}

describe('RD05 independent native target identity contract', () => {
  it('RD05-C01 binds reversed identical URL/title raw IDs to their actual Pages', async () => {
    const f = fixture(['A', 'B']);
    const entries = await enumerateTargets(f.browser, [raw('B'), raw('A')]);
    expect(entries.map(e => [e.info.id, e.page === f.pages[0], e.page === f.pages[1]])).toEqual([
      ['B', false, true], ['A', true, false],
    ]);
    expect(f.sessions.map(s => s.detach.mock.calls.length)).toEqual([1, 1]);
  });
  it('RD05-C02 does not consume one Page twice when all display values match', async () => {
    const f = fixture(['A', 'B']);
    const entries = await enumerateTargets(f.browser, [raw('A'), raw('B')]);
    expect(new Set(entries.map(e => e.page)).size).toBe(2);
    expect(entries[1].page).toBe(f.pages[1]);
  });
  it('RD05-C03 unknown raw ID does not borrow a known Page', async () => {
    const f = fixture(['A']);
    expect(await enumerateTargets(f.browser, [raw('unknown')])).toEqual([]);
    expect(f.sessions[0].detach).toHaveBeenCalledOnce();
  });
  it('RD05-C04 identity read failure releases its session and never guesses', async () => {
    const f = fixture([new Error('Identity unavailable')]);
    expect(await enumerateTargets(f.browser, [raw('A')])).toEqual([]);
    expect(f.sessions[0].detach).toHaveBeenCalledOnce();
  });
  it('RD05-C05 preserves the other trustworthy Page after one identity read fails', async () => {
    const f = fixture([new Error('Page closed during discovery'), 'B']);
    const entries = await enumerateTargets(f.browser, [raw('A'), raw('B')]);
    expect(entries.map(e => e.info.id)).toEqual(['B']);
    expect(entries[0].page).toBe(f.pages[1]);
    expect(f.sessions.map(s => s.detach.mock.calls.length)).toEqual([1, 1]);
  });
  it('RD05-C06 conflicting Page identities are ambiguous rather than first-wins', async () => {
    const f = fixture(['A', 'A']);
    expect(await enumerateTargets(f.browser, [raw('A')])).toEqual([]);
    expect(f.sessions.map(s => s.detach.mock.calls.length)).toEqual([1, 1]);
  });
  it('RD05-C07 missing native identity cannot be exposed as an actionable raw ID', async () => {
    for (const identity of [undefined, '']) {
      const f = fixture([identity]);
      expect(await enumerateTargets(f.browser, [raw('A')])).toEqual([]);
      expect(f.sessions[0].detach).toHaveBeenCalledOnce();
    }
  });
  it('RD05-C08 acquires each session from its own context', async () => {
    const a = fixture(['A']); const b = fixture(['B']);
    const browser = { contexts: () => [a.context, b.context] } as unknown as Browser;
    const entries = await enumerateTargets(browser, [raw('B'), raw('A')]);
    expect(entries[0].page).toBe(b.pages[0]);
    expect(entries[1].page).toBe(a.pages[0]);
    expect(a.context.newCDPSession).toHaveBeenCalledWith(a.pages[0] as unknown as Page);
    expect(b.context.newCDPSession).toHaveBeenCalledWith(b.pages[0] as unknown as Page);
  });
});
