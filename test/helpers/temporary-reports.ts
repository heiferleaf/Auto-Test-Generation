import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, inject } from 'vitest';

/** Give each suite a separate directory even when multiple workers use the same report names. */
export function temporaryReports(): string {
  const path = join(inject('reportRoot'), randomUUID());
  beforeAll(() => { mkdirSync(path); });
  return path;
}
