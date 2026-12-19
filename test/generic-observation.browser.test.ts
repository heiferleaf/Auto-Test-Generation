import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { it } from 'vitest';

const live = process.env.GENERIC_OBSERVATION_LIVE === '1';
const probe = fileURLToPath(new URL('./helpers/generic-observation-probe.mjs', import.meta.url));

// Use the same tsx loader as the product so renderer callback serialization is also exercised.
it.runIf(live)('discovers and operates neutral form controls on an owned browser', async () => {
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--test', probe], {
    windowsHide: true, timeout: 45_000,
  }).catch((error: Error & { stdout?: string; stderr?: string }) => {
    throw new Error([error.message, error.stdout, error.stderr].filter(Boolean).join('\n'));
  });
}, 50_000);
