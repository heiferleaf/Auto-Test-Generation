import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter, ScreenshotOptions } from '../src/cdp/adapter';
import { runAssertion } from '../src/executor/assert';
import { runCli } from '../src/cli';
import type { Script } from '../src/types/step';

// The oracle is the documented literal RGBA pixels in static fixtures, never a production decoder.
const fixtures = fileURLToPath(new URL('./fixtures/independent-png/', import.meta.url));
const png = (name: string) => readFileSync(join(fixtures, name));
const baselineRoot = resolve('scripts/baselines');
let folder: string;
let prefix: string;

beforeEach(() => {
  prefix = `independent-a24-${randomUUID()}`;
  folder = join(baselineRoot, prefix);
});

afterEach(() => {
  // Delete only this case's random, explicitly contained fixture directory.
  if (!folder.startsWith(baselineRoot + sep)) throw new Error('Unsafe test cleanup');
  rmSync(folder, { recursive: true, force: true });
});

function baseline(name: string, data: Buffer): string {
  const path = join(folder, `${name}.png`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
  return `${prefix}/${name}`;
}

function visual(data: Buffer | Error) {
  const screenshot = vi.fn(async (_opts?: ScreenshotOptions) => {
    if (data instanceof Error) throw data;
    return data;
  });
  return { adapter: { screenshot } as unknown as CdpAdapter, screenshot };
}

function clickThenCompare(value: string, actual: Buffer) {
  const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'approval' }, steps: [
    { id: 'submit', source: 'agent', type: 'click', locator: { testId: 'submit' } },
    { id: 'compare', source: 'agent', type: 'assert', expect: { kind: 'screenshotMatches', value } },
  ] };
  const { adapter, screenshot } = visual(actual);
  const connect = vi.fn(async () => {});
  const click = vi.fn(async () => {});
  Object.assign(adapter, { connect, click });
  return { result: runCli({ adapter, script }), connect, click, screenshot };
}

describe('independent A24 screenshot assertion pixel contract', () => {
  it.each(['/', '\\'])('executes a prepared nested Script baseline using %s separators', async separator => {
    const red = png('red-2x1-stored.png');
    const name = baseline('nested/button.with.dot', red).replaceAll('/', separator);
    const matched = clickThenCompare(name, png('red-2x1-deflated.png'));
    await expect(matched.result).resolves.toEqual({ ok: true });
    expect(matched.click).toHaveBeenCalledTimes(1);
    expect(matched.screenshot).toHaveBeenCalledTimes(1);

    const different = clickThenCompare(name, png('blue-2x1-stored.png'));
    await expect(different.result).resolves.toMatchObject({ ok: false, failedStepId: 'compare' });
    expect(different.click).toHaveBeenCalledTimes(1);
    expect(different.screenshot).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(folder, 'nested', 'button.with.dot.png'))).toEqual(red);
  });

  it.each(['../escape', 'NUL', '.'])('rejects unsafe Script baseline %s before the preceding click', async name => {
    const attempt = clickThenCompare(name, png('red-2x1-stored.png'));
    const outcome = await attempt.result.catch((error: unknown) => error);
    expect.soft(attempt.connect).not.toHaveBeenCalled();
    expect.soft(attempt.click).not.toHaveBeenCalled();
    expect(attempt.screenshot).not.toHaveBeenCalled();
    expect(outcome).toBeInstanceOf(Error);
    expect(String(outcome)).toMatch(/基线|baseline/i);
  });

  it('rejects equal-length valid PNGs with different decoded RGBA pixels', async () => {
    const red = png('red-2x1-stored.png');
    const blue = png('blue-2x1-stored.png');
    expect(red.length).toBe(blue.length); // This is the historical false-positive counterexample.
    const name = baseline('equal-length', red);
    const { adapter, screenshot } = visual(blue);
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name })).resolves.toEqual({ passed: false });
    expect(screenshot).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(folder, 'equal-length.png'))).toEqual(red);
  });

  it.each(['red-2x1-deflated.png', 'red-2x1-metadata.png'])(
    'accepts identical known pixels despite different PNG encoding: %s', async filename => {
      const original = png('red-2x1-stored.png');
      const equivalent = png(filename);
      expect(equivalent.equals(original)).toBe(false);
      expect(Math.abs(equivalent.length - original.length) / original.length).toBeGreaterThan(0.05);
      const name = baseline('same-pixels', original);
      const { adapter, screenshot } = visual(equivalent);
      await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name })).resolves.toEqual({ passed: true });
      expect(screenshot).toHaveBeenCalledTimes(1);
    },
  );

  it('rejects different dimensions even when pixel count is equal', async () => {
    const horizontal = png('red-2x1-stored.png');
    const vertical = png('red-1x2-stored.png');
    const name = baseline('dimension', horizontal);
    const { adapter } = visual(vertical);
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name })).resolves.toEqual({ passed: false });
  });

  it('reports a missing existing baseline and never creates files or parent directories', async () => {
    const name = `${prefix}/never-created/approval-required`;
    const { adapter, screenshot } = visual(png('red-2x1-stored.png'));
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name })).rejects.toThrow(/基线|baseline/i);
    expect(existsSync(folder)).toBe(false);
    expect(screenshot).not.toHaveBeenCalled();
  });

  it.each(['baseline', 'actual'] as const)('reports a corrupt %s PNG rather than matching byte lengths', async corrupt => {
    const valid = png('red-2x1-stored.png');
    // Truncate a genuine PNG, preserving its real signature and most chunks.
    const truncated = valid.subarray(0, valid.length - 4);
    const name = baseline('corrupt', corrupt === 'baseline' ? truncated : valid);
    const { adapter } = visual(corrupt === 'actual' ? truncated : valid);
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name })).rejects.toThrow(/PNG|解码|图像|image|截|基线/i);
  });

  it('propagates a capture failure once and preserves the approved baseline', async () => {
    const original = png('red-2x1-stored.png');
    const name = baseline('capture-error', original);
    const { adapter, screenshot } = visual(new Error('owned screenshot target closed'));
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name })).rejects.toThrow(/owned screenshot target closed/);
    expect(screenshot).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(folder, 'capture-error.png'))).toEqual(original);
  });

  it('retains the existing value-as-baseline-name convention and element capture locator', async () => {
    const original = png('red-2x1-stored.png');
    const name = baseline('nested/button.with.dot', original);
    const locator = { testId: 'approved-element', css: '[data-testid="approved-element"]' };
    const { adapter, screenshot } = visual(original);
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name, locator })).resolves.toEqual({ passed: true });
    expect(screenshot).toHaveBeenCalledTimes(1);
    expect(screenshot).toHaveBeenCalledWith({ element: locator });
  });

  it.each(['../outside', '..\\outside', '/absolute', 'C:\\outside', 'nested/../../outside', 'nested\\..\\..\\outside'])(
    'rejects a baseline name that can escape scripts/baselines: %s', async value => {
      // A pre-validation capture must fail, so even the broken baseline writer cannot escape.
      const { adapter, screenshot } = visual(new Error('UNEXPECTED_CAPTURE'));
      await expect(runAssertion(adapter, { kind: 'screenshotMatches', value })).rejects.toThrow(/基线|baseline|路径|path|名称|name/i);
      expect(screenshot).not.toHaveBeenCalled();
    },
  );
});
