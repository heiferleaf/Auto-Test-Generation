import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runAssertion } from '../src/executor/assert';

const files = fileURLToPath(new URL('./fixtures/independent-png-structure-precision/', import.meta.url));
const fixture = (name: string) => readFileSync(join(files, name));
const approvedRed = () => readFileSync(fileURLToPath(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url)));
const root = resolve('scripts/baselines');
let prefix: string;
let owned: string;
beforeEach(() => { prefix = `independent-a24-structure-${randomUUID()}`; owned = join(root, prefix); });
afterEach(() => {
  if (!owned.startsWith(root + sep)) throw new Error('Unsafe owned fixture cleanup');
  rmSync(owned, { recursive: true, force: true });
});

function setup(baseline: Buffer, actual: Buffer) {
  mkdirSync(owned, { recursive: true });
  const path = join(owned, 'approved.png'); writeFileSync(path, baseline);
  const capture = vi.fn(async () => actual);
  return {
    adapter: { screenshot: capture } as unknown as CdpAdapter, capture,
    assertion: { kind: 'screenshotMatches' as const, value: `${prefix}/approved` },
    preserved: () => {
      expect(readFileSync(path)).toEqual(baseline);
      expect(readdirSync(owned)).toEqual(['approved.png']);
    },
  };
}

describe('independent A24 full PNG structure and exact source-sample precision', () => {
  const malformed = ['duplicate-IHDR.png', 'after-IEND-data.png', 'after-IEND-chunk.png', 'truncated-IEND-CRC.png', 'truncated-IDAT-payload.png', 'separated-IDAT.png'];
  for (const side of ['baseline', 'actual'] as const) {
    it.each(malformed)(`explicitly rejects malformed ${side}: %s`, async name => {
      const invalid = fixture(name), valid = approvedRed();
      const test = setup(side === 'baseline' ? invalid : valid, side === 'actual' ? invalid : valid);
      const outcome = await runAssertion(test.adapter, test.assertion).then(
        result => ({ result, error: undefined }), error => ({ result: undefined, error }),
      );
      // A decoder's tolerated result is not approval of a malformed complete PNG stream.
      expect.soft(outcome.error, `${name} must explicitly fail, observed ${JSON.stringify(outcome.result)}`).toBeInstanceOf(Error);
      expect.soft(String(outcome.error)).toMatch(/PNG|图像|image|解码|结构/i);
      expect.soft(test.capture).toHaveBeenCalledTimes(side === 'baseline' ? 0 : 1);
      test.preserved();
    });
  }

  it('accepts legal consecutive IDAT chunks containing exactly the approved pixels', async () => {
    const test = setup(approvedRed(), fixture('consecutive-IDAT.png'));
    await expect(runAssertion(test.adapter, test.assertion)).resolves.toEqual({ passed: true });
    expect(test.capture).toHaveBeenCalledTimes(1); test.preserved();
  });

  it.each([
    { label: 'red source samples 256 versus 257', first: 'rgba16-red256.png', second: 'rgba16-red257.png' },
    { label: 'alpha source samples 256 versus 257', first: 'rgba16-alpha256.png', second: 'rgba16-alpha257.png' },
    { label: '8-bit red 1 versus 16-bit red 256 (1*257 differs from 256)', first: 'rgba8-red1.png', second: 'rgba16-red256.png' },
  ])('distinguishes exact decoded samples: $label', async ({ first, second }) => {
    // Expected inequality comes from literal source samples, never an 8-bit browser canvas.
    const test = setup(fixture(first), fixture(second));
    await expect(runAssertion(test.adapter, test.assertion)).resolves.toEqual({ passed: false });
    expect(test.capture).toHaveBeenCalledTimes(1); test.preserved();
  });

  it.each([
    { label: 'opaque full red', eight: undefined, sixteen: 'rgba16-red2x1.png' },
    { label: 'red sample 1 maps exactly to 257', eight: 'rgba8-red1.png', sixteen: 'rgba16-red257.png' },
    { label: 'mixed non-endpoint RGB [128,64,3] maps to [32896,16448,771]', eight: 'rgba8-midtone.png', sixteen: 'rgba16-midtone.png' },
  ])('accepts mathematically equivalent 8/16-bit representations: $label', async ({ eight, sixteen }) => {
    const test = setup(eight ? fixture(eight) : approvedRed(), fixture(sixteen));
    await expect(runAssertion(test.adapter, test.assertion)).resolves.toEqual({ passed: true });
    expect(test.capture).toHaveBeenCalledTimes(1); test.preserved();
  });
});
