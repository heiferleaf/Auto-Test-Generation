import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdirSync, writeFileSync } from 'node:fs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const sourceRoot = resolve(process.env.SOURCE_ROOT ?? root);
export const evidenceRoot = join(root, 'test/reports/rd03-rd05-tests', process.env.RD0305_RUN ?? 'observed');
export const sourceModule = (path: string) => join(sourceRoot, path).replaceAll('\\', '/');
export function evidence(name: string, value: unknown): void {
  mkdirSync(evidenceRoot, { recursive: true });
  writeFileSync(join(evidenceRoot, `${name}.json`), JSON.stringify(value, null, 2));
}
