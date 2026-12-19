import { expect, it } from 'vitest';
import type { PlaywrightCdpAdapter as Adapter } from '../src/cdp/adapter';
import { sourceModule, evidence } from './helpers/independent-rd0305-source';
import { OwnedChrome, live } from './helpers/independent-rd0305-owned-chrome';

it.runIf(live)('RD05-L01/L02 native CDP IDs route identical pages and closed/unknown IDs never act on the survivor', async () => {
  const owned = new OwnedChrome('rd05-live'); let adapter: Adapter | undefined;
  const record: Record<string, unknown> = { outcome: 'running' };
  try {
    await owned.start();
    const a = owned.page; const b = await a.context().newPage(); await b.goto(owned.url);
    const [aId, bId] = await Promise.all([owned.nativeId(a), owned.nativeId(b)]);
    expect(aId).not.toBe(bId);
    expect(a.url()).toBe(b.url()); expect(await a.title()).toBe(await b.title());
    const { PlaywrightCdpAdapter } = await import(/* @vite-ignore */ sourceModule('src/cdp/adapter.ts')) as { PlaywrightCdpAdapter: new () => Adapter };
    adapter = new PlaywrightCdpAdapter(); await adapter.connect({ port: owned.port });
    record.ids = { aId, bId }; record.targets = adapter.listTargets();
    expect(adapter.listTargets().map(t => t.id)).toEqual(expect.arrayContaining([aId, bId]));
    adapter.selectTarget(bId); await adapter.click({ css: '#save' });
    record.afterB = [await owned.count(a), await owned.count(b)];
    expect.soft(record.afterB).toEqual([0, 1]);
    adapter.selectTarget(aId); await adapter.click({ css: '#save' });
    record.afterA = [await owned.count(a), await owned.count(b)];
    expect.soft(record.afterA).toEqual([1, 1]);
    await b.close();
    await expect((async () => { adapter!.selectTarget(bId); await adapter!.click({ css: '#save' }); })()).rejects.toThrow();
    expect(await owned.count(a)).toBe(1);
    await expect((async () => { adapter!.selectTarget('definitely-unknown-target'); await adapter!.click({ css: '#save' }); })()).rejects.toThrow();
    expect(await owned.count(a)).toBe(1);
    record.survivorAfterInvalid = await owned.count(a); record.outcome = 'passed';
  } catch (error) { record.outcome = 'failed'; record.error = error instanceof Error ? error.stack : String(error); throw error; }
  finally { evidence('rd05-live-observation', record); await adapter?.disconnect().catch(() => undefined); await owned.stop(); }
}, 45000);
