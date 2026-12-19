import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GlobalSetupContext } from 'vitest/node';

declare module 'vitest' {
  interface ProvidedContext {
    reportRoot: string;
  }
}

/** Parent teardown still runs when a suite's own setup or teardown throws. */
export default async function setup({ provide }: GlobalSetupContext) {
  const root = await mkdtemp(join(tmpdir(), 'atg-reports-'));
  const owned = await lstat(root, { bigint: true });
  provide('reportRoot', root);
  return async () => {
    const current = await lstat(root, { bigint: true });
    if (!current.isDirectory() || current.dev !== owned.dev || current.ino !== owned.ino) {
      throw new Error('Temporary report directory replaced, leaving it untouched');
    }
    await rm(root, { recursive: true, force: true, maxRetries: 4 });
  };
}
