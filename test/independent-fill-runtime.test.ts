import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const run = promisify(execFile);

it.runIf(process.env.INDEPENDENT_BROWSER_LIVE === '1')('fills exactly once when production is loaded by the real Node/tsx runtime', async () => {
  const helper = fileURLToPath(new URL('./helpers/independent-fill-runtime.mts', import.meta.url));
  const { stdout } = await run(process.execPath, ['--import', 'tsx', helper], { cwd: process.cwd(), env: process.env, timeout: 30_000 });
  expect(JSON.parse(stdout)).toEqual({ actual: 'after', other: 'untouched', writes: 1 });
}, 40_000);
