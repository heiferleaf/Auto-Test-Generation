import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CdpAdapter } from '../src/cdp/adapter';
import { runAssertion } from '../src/executor/assert';

const fixtures = fileURLToPath(new URL('./fixtures/independent-png/', import.meta.url));
const fixture = (name: string) => readFileSync(join(fixtures, name));
const approvedRoot = resolve('scripts/baselines');
let owned: string;
let prefix: string;
const temporary: string[] = [];
beforeEach(() => { prefix = `independent-a24-boundary-${randomUUID()}`; owned = join(approvedRoot, prefix); });
afterEach(() => {
  if (!owned.startsWith(approvedRoot + sep)) throw new Error('Unsafe owned fixture cleanup');
  rmSync(owned, { recursive: true, force: true });
  for (const directory of temporary.splice(0)) {
    if (!directory.startsWith(join(tmpdir(), 'atg-a24-owned-'))) throw new Error('Unsafe temp cleanup');
    rmSync(directory, { recursive: true, force: true });
  }
});
function baseline(name: string, data: Buffer) {
  const file = join(owned, `${name}.png`); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, data);
  return `${prefix}/${name}`;
}
function screenshot(data: Buffer) {
  const capture = vi.fn(async () => data);
  return { adapter: { screenshot: capture } as unknown as CdpAdapter, capture };
}
function temp() { const directory = mkdtempSync(join(tmpdir(), 'atg-a24-owned-')); temporary.push(directory); return directory; }

describe('independent A24 PNG failure boundaries and actual Node entry', () => {
  it('compares decoded alpha samples instead of dropping transparency', async () => {
    const name = baseline('opacity', fixture('red-2x1-stored.png'));
    const { adapter } = screenshot(fixture('red-half-alpha-2x1.png'));
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name })).resolves.toEqual({ passed: false });
  });

  it.each(['red-rgb-2x1.png', 'red-palette-2x1.png'])(
    'accepts equivalent native PNG color representation after decoding: %s', async filename => {
      const name = baseline('rgba', fixture('red-2x1-stored.png'));
      const { adapter } = screenshot(fixture(filename));
      await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name })).resolves.toEqual({ passed: true });
    },
  );

  it.each(['baseline', 'actual'] as const)('rejects a complete %s PNG with a bad CRC', async side => {
    const valid = fixture('red-2x1-stored.png');
    const corrupt = Buffer.from(valid);
    // IDAT's final CRC byte: keep the signature, header and compressed scanline bytes intact.
    corrupt[corrupt.length - 13] ^= 1;
    const name = baseline('bad-crc', side === 'baseline' ? corrupt : valid);
    const { adapter, capture } = screenshot(side === 'actual' ? corrupt : valid);
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name })).rejects.toThrow(/PNG|解码|image/i);
    expect(capture).toHaveBeenCalledTimes(side === 'baseline' ? 0 : 1);
  });

  it('rejects a valid oversized image header before expanding pixels or capturing a target', async () => {
    const name = baseline('huge-header', fixture('oversized-header.png'));
    const { adapter, capture } = screenshot(fixture('red-2x1-stored.png'));
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: name })).rejects.toThrow(/预算|limit|large|尺寸|像素/i);
    expect(capture).not.toHaveBeenCalled();
  });

  it('rejects a baseline directory junction that resolves outside the approved root', async () => {
    const outside = temp(); writeFileSync(join(outside, 'approved.png'), fixture('red-2x1-stored.png'));
    mkdirSync(owned, { recursive: true }); symlinkSync(outside, join(owned, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    const { adapter, capture } = screenshot(fixture('red-2x1-stored.png'));
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: `${prefix}/escape/approved` })).rejects.toThrow(/基线|baseline|path|路径/i);
    expect(capture).not.toHaveBeenCalled();
    expect(readFileSync(join(outside, 'approved.png'))).toEqual(fixture('red-2x1-stored.png'));
  });

  it('keeps nested Windows baseline names compatible without interpreting them as escape paths', async () => {
    baseline('nested/button', fixture('red-2x1-stored.png'));
    const { adapter } = screenshot(fixture('red-2x1-deflated.png'));
    await expect(runAssertion(adapter, { kind: 'screenshotMatches', value: `${prefix}\\nested\\button` })).resolves.toEqual({ passed: true });
  });

  it('loads the actual Node/tsx entry, retains implicit default.png, and reports missing approval without writes', async () => {
    const directory = temp(); mkdirSync(join(directory, 'scripts/baselines'), { recursive: true });
    writeFileSync(join(directory, 'scripts/baselines/default.png'), fixture('red-2x1-stored.png'));
    const assertionUrl = new URL('../src/executor/assert.ts', import.meta.url).href;
    const loaderUrl = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
    const source = `
      import { readFileSync, existsSync } from 'node:fs';
      const { runAssertion } = await import(process.argv[1]);
      const fixtures = process.argv[2];
      let captures = 0;
      const adapter = { screenshot: async () => { captures++; return readFileSync(fixtures + '/red-2x1-deflated.png'); } };
      const same = await runAssertion(adapter, {kind:'screenshotMatches'});
      const different = await runAssertion({screenshot:async()=>readFileSync(fixtures + '/blue-2x1-stored.png')}, {kind:'screenshotMatches'});
      let missingError='';
      try { await runAssertion(adapter,{kind:'screenshotMatches',value:'never-created/approval'}); } catch(error) { missingError=error.message; }
      console.log(JSON.stringify({same,different,captures,missingError,created:existsSync('scripts/baselines/never-created')}));
    `;
    const result = await promisify(execFile)(process.execPath, ['--import', loaderUrl, '--input-type=module', '--eval', source, assertionUrl, fixtures], { cwd: directory, timeout: 10_000, encoding: 'utf8' });
    const observed = JSON.parse(result.stdout.trim());
    expect(observed).toMatchObject({ same: { passed: true }, different: { passed: false }, captures: 1, created: false });
    expect(observed.missingError).toMatch(/基线|baseline/i);
    expect(existsSync(join(directory, 'scripts/baselines/default.png'))).toBe(true);
  }, 15_000);
});
