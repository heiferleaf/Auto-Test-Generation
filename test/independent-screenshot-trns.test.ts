import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runAssertion } from '../src/executor/assert';

const directory = fileURLToPath(new URL('./fixtures/independent-png-trns/', import.meta.url));
const fixture = (name: string) => readFileSync(join(directory, name));
const root = resolve('scripts/baselines');
let prefix: string, owned: string;
beforeEach(() => { prefix = `independent-a24-trns-${randomUUID()}`; owned = join(root, prefix); });
afterEach(() => {
  if (!owned.startsWith(root + sep)) throw new Error('Unsafe owned fixture cleanup');
  rmSync(owned, { recursive: true, force: true });
});

async function compare(first: string, second: string, expected: boolean) {
  const baseline = fixture(first), actual = fixture(second);
  mkdirSync(owned, { recursive: true }); const path = join(owned, 'approved.png'); writeFileSync(path, baseline);
  const capture = vi.fn(async () => actual);
  const observed = await runAssertion({ screenshot: capture } as unknown as CdpAdapter, { kind: 'screenshotMatches', value: `${prefix}/approved` });
  expect.soft(observed).toEqual({ passed: expected });
  expect(capture).toHaveBeenCalledTimes(1);
  expect(readFileSync(path)).toEqual(baseline);
  expect(readdirSync(owned)).toEqual(['approved.png']);
}

describe('independent A24 tRNS equivalence with full non-premultiplied RGBA samples', () => {
  it.each([
    ['rgba8-transparent-red.png', 'rgb8-trns-red.png'],
    ['rgb8-trns-red.png', 'rgba8-transparent-red.png'],
  ])('accepts the same transparent red source samples: %s versus %s', async (first, second) => {
    // Literal source RGB remains [255,0,0]; tRNS gives the same alpha 0 as the explicit alpha sample.
    await compare(first, second, true);
  });

  it('accepts gray127+tRNS as the same full [127,127,127,0] RGBA samples', async () => {
    await compare('rgba8-transparent-gray127.png', 'gray8-trns127.png', true);
  });

  it('accepts explicit RGBA16 red257 alpha0 and RGB16 red257 with matching full-width tRNS', async () => {
    await compare('rgba16-transparent-red257.png', 'rgb16-trns-red257.png', true);
  });

  it('preserves exact mathematical 8/16-bit equivalence for transparent red1 versus red257', async () => {
    await compare('rgba8-transparent-red1.png', 'rgb16-trns-red257.png', true);
  });

  it('keeps distinct explicit transparent red and blue source RGB unequal', async () => {
    // A Canvas may composite both to [0,0,0,0], which is not the frozen source-sample contract.
    await compare('rgba8-transparent-red.png', 'rgba8-transparent-blue.png', false);
  });

  it('checks all 16-bit tRNS key bits before rescaling: pixel257 does not match key256 and remains opaque', async () => {
    await compare('rgba16-opaque-red257.png', 'rgb16-key256-pixel257.png', true);
  });

  it('does not make a 16-bit tRNS near-key nonmatch equivalent to explicitly transparent red257', async () => {
    await compare('rgba16-transparent-red257.png', 'rgb16-key256-pixel257.png', false);
  });
});
