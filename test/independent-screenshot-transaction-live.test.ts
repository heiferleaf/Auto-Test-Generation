import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ScreenshotTransactionFixture, reportJson, screenshotTransactionLive } from './helpers/independent-screenshot-transaction';

const fixture = new ScreenshotTransactionFixture();
beforeAll(async () => { if (screenshotTransactionLive) await fixture.start(); }, 30_000);
beforeEach(async () => { if (screenshotTransactionLive) await fixture.reset(); });
afterAll(async () => { if (screenshotTransactionLive) await fixture.stop(); }, 15_000);

function validPng(observation: Awaited<ReturnType<ScreenshotTransactionFixture['observePng']>>) {
  expect(observation.signature).toBe('89504e470d0a1a0a');
  expect(observation.bytes).toBeGreaterThan(1000);
  expect([observation.width, observation.height]).toEqual([800, 600]);
}

describe.runIf(screenshotTransactionLive)('independent real-CDP screenshot transaction ownership', () => {
  it('positive control: one capture contains its own literal A edges and leaves the page plain', async () => {
    const own = await fixture.observePng('01-single-a', await fixture.adapter.screenshot({ highlight: { css: '#a' } }));
    const plain = await fixture.observePng('01-after-single-plain', await fixture.adapter.screenshot());
    validPng(own);
    validPng(plain);
    expect([own.aBlue, own.bBlue]).toEqual([12, 0]);
    expect([plain.aBlue, plain.bBlue]).toEqual([0, 0]);
    expect(await fixture.actionCount()).toBe(0);
  });

  it('concurrent A/B captures each contain only their own object border', async () => {
    const gate = fixture.gateFirstCapture();
    const a = fixture.adapter.screenshot({ highlight: { css: '#a' } });
    await gate.waitForFirst();
    const b = fixture.adapter.screenshot({ highlight: { css: '#b' } });
    const cancel = gate.releaseAfter();
    try {
      const [aPng, bPng] = await Promise.all([a, b]);
      const aObservation = await fixture.observePng('02-concurrent-a', aPng);
      const bObservation = await fixture.observePng('02-concurrent-b', bPng);
      reportJson('02-capture-order', { calls: gate.calls, events: gate.events, actionCount: await fixture.actionCount() });
      validPng(aObservation);
      validPng(bObservation);
      expect.soft([aObservation.aBlue, aObservation.bBlue]).toEqual([12, 0]);
      expect.soft([bObservation.aBlue, bObservation.bBlue]).toEqual([0, 12]);
      expect(gate.calls).toBe(2);
      expect(await fixture.actionCount()).toBe(0);
    } finally { cancel(); gate.restore(); }
  });

  it('concurrent plain and missing-locator captures never inherit the preceding object border', async () => {
    for (const kind of ['plain', 'missing'] as const) {
      const gate = fixture.gateFirstCapture();
      const a = fixture.adapter.screenshot({ highlight: { css: '#a' } });
      await gate.waitForFirst();
      const unlocated = kind === 'plain' ? fixture.adapter.screenshot() : fixture.adapter.screenshot({ highlight: { css: '#absent' } });
      const cancel = gate.releaseAfter();
      try {
        const [aPng, unlocatedPng] = await Promise.all([a, unlocated]);
        const aObservation = await fixture.observePng(`03-${kind}-own-a`, aPng);
        const unlocatedObservation = await fixture.observePng(`03-${kind}-without-object`, unlocatedPng);
        reportJson(`03-${kind}-capture-order`, { calls: gate.calls, events: gate.events, actionCount: await fixture.actionCount() });
        validPng(aObservation);
        validPng(unlocatedObservation);
        expect.soft([aObservation.aBlue, aObservation.bBlue], `${kind}: A must retain its own border`).toEqual([12, 0]);
        expect.soft([unlocatedObservation.aBlue, unlocatedObservation.bBlue], `${kind}: no unrelated border`).toEqual([0, 0]);
        expect(gate.calls).toBe(2);
      } finally { cancel(); gate.restore(); }
    }
    expect(await fixture.actionCount()).toBe(0);
  });

  it('capture failure clears its border, rejects once, and permits later plain/B captures without retrying', async () => {
    const gate = fixture.gateFirstCapture(true);
    const failed = fixture.adapter.screenshot({ highlight: { css: '#a' } });
    // Attach the rejection observer before releasing the deliberately failed capture.
    const rejection = expect(failed).rejects.toMatchObject({ code: 'CDP_SCREENSHOT_FAILED' });
    await gate.waitForFirst();
    gate.release();
    try {
      await rejection;
      const plain = await fixture.observePng('04-after-failure-plain', await fixture.adapter.screenshot());
      const b = await fixture.observePng('04-after-failure-b', await fixture.adapter.screenshot({ highlight: { css: '#b' } }));
      reportJson('04-capture-order', { calls: gate.calls, events: gate.events, actionCount: await fixture.actionCount() });
      validPng(plain);
      validPng(b);
      expect([plain.aBlue, plain.bBlue]).toEqual([0, 0]);
      expect([b.aBlue, b.bBlue]).toEqual([0, 12]);
      expect(gate.calls).toBe(3);
      expect(await fixture.actionCount()).toBe(0);
    } finally { gate.restore(); }
  });
});
