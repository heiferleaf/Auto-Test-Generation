import zlib from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runAssertion } from '../src/executor/assert';

const fixtureDirectory = fileURLToPath(new URL('./fixtures/independent-png-inflate/', import.meta.url));
const valid = () => readFileSync(join(fixtureDirectory, 'adam7-1x1-valid.png'));
const excessive = () => readFileSync(join(fixtureDirectory, 'adam7-1x1-extra-8MiB.png'));
const baselineRoot = resolve('scripts/baselines');
const reports = fileURLToPath(new URL('./reports/', import.meta.url));
let owned: string, prefix: string;
beforeEach(() => { prefix = `independent-a24-inflate-${randomUUID()}`; owned = join(baselineRoot, prefix); });
afterEach(() => {
  vi.restoreAllMocks();
  if (!owned.startsWith(baselineRoot + sep)) throw new Error('Unsafe owned fixture cleanup');
  rmSync(owned, { recursive: true, force: true });
});

type Inflation = { inputBytes: number; maxOutputLength?: number; outputBytes?: number; errorCode?: string };

describe('independent A24 bounded Adam7 decompression before scanline validation', () => {
  it.each(['baseline', 'actual'] as const)('bounds malformed %s 1×1 IDAT instead of fully expanding fixed 8MiB extra data', async side => {
    const png = excessive();
    // This static fixture has only IHDR/IDAT/IEND, and the literal data chunk begins at byte 33.
    const payload = png.subarray(41, 41 + png.readUInt32BE(33));
    const observations: Inflation[] = [];
    const original = zlib.inflateSync;
    vi.spyOn(zlib, 'inflateSync').mockImplementation(function (...args: Parameters<typeof zlib.inflateSync>) {
      const targeted = Buffer.from(args[0] as Uint8Array).equals(payload);
      const record: Inflation = { inputBytes: (args[0] as Uint8Array).byteLength, maxOutputLength: args[1]?.maxOutputLength };
      // Preserve the exact original arguments, output and thrown errors; instrumentation cannot add a limit.
      try {
        const output = original(...args);
        record.outputBytes = output.length;
        return output;
      } catch (error) {
        record.errorCode = (error as NodeJS.ErrnoException).code;
        throw error;
      } finally {
        if (targeted) observations.push(record);
      }
    });
    mkdirSync(owned, { recursive: true });
    const approved = side === 'baseline' ? png : valid();
    const file = join(owned, 'approved.png'); writeFileSync(file, approved);
    const capture = vi.fn(async () => side === 'actual' ? png : valid());
    const outcome = await runAssertion({ screenshot: capture } as unknown as CdpAdapter, { kind: 'screenshotMatches', value: `${prefix}/approved` }).then(
      result => ({ result, error: undefined }), error => ({ result: undefined, error }),
    );
    writeFileSync(join(reports, `independent-a24-inflate-${side}-observation.json`), JSON.stringify({ declaredPixels: 1, allowedFilteredBytes: 5, encodedBytes: png.length, observations, result: outcome.result, error: String(outcome.error), scope: 'Fixed 8MiB extra scan bytes; exact original inflate behavior observed, no OOM or performance benchmark claim.' }, null, 2));
    expect.soft(outcome.error).toBeInstanceOf(Error);
    expect.soft(String(outcome.error)).toMatch(/PNG|图像|image|解码|预算|limit/i);
    expect.soft(capture).toHaveBeenCalledTimes(side === 'baseline' ? 0 : 1);
    // An empty trace supplies no evidence that this IDAT was bounded before expansion.
    expect.soft(observations.length, 'The inflate probe must observe this fixture IDAT').toBeGreaterThan(0);
    for (const inflation of observations) {
      expect.soft(Number.isFinite(inflation.maxOutputLength), 'a 1×1 RGBA Adam7 stream must be bounded before expansion').toBe(true);
      if (typeof inflation.maxOutputLength === 'number') {
        expect.soft(inflation.maxOutputLength).toBeGreaterThan(0);
        expect.soft(inflation.maxOutputLength).toBeLessThanOrEqual(5);
      }
      if (inflation.outputBytes !== undefined) expect.soft(inflation.outputBytes, 'must not expand 8MiB then reject scanlines').toBeLessThanOrEqual(5);
    }
    expect(readFileSync(file)).toEqual(approved); expect(readdirSync(owned)).toEqual(['approved.png']);
  });

  it('accepts a legal 1×1 Adam7 PNG rather than rejecting all interlaced images', async () => {
    mkdirSync(owned, { recursive: true }); writeFileSync(join(owned, 'approved.png'), valid());
    const capture = vi.fn(async () => valid());
    await expect(runAssertion({ screenshot: capture } as unknown as CdpAdapter, { kind: 'screenshotMatches', value: `${prefix}/approved` })).resolves.toEqual({ passed: true });
    expect(capture).toHaveBeenCalledTimes(1);
  });
});
