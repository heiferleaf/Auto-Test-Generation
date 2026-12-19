import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Script, Step } from '../src/types/step';

it('distinguishes a conditional bound from a fixed count in the public outline without exposing the predicate data', () => {
  const loop = (id: string, loopCount?: number): Step => ({
    id, type: 'repeat', source: 'agent', control: {
      kind: 'while', loopCount,
      condition: id === 'fixed' ? undefined : {
        kind: 'textContains', locator: { css: '#private-node' }, value: 'PRIVATE_CONTENT',
      },
    }, children: [],
  });
  const script: Script = {
    schema: 'electron-auto-test/step/v2', app: { name: 'Invoice queue' },
    steps: [loop('guarded', 7), loop('default'), loop('zero', 0), loop('fixed', 3)],
  };
  const dir = mkdtempSync(join(tmpdir(), 'conditional-outline-'));
  try {
    const filename = join(dir, 'script.json');
    writeFileSync(filename, JSON.stringify(script));
    const output = execFileSync(process.execPath, [
      '--import', 'tsx', '.agents/skills/electron-cdp-test/scripts/script-outline.ts', filename,
    ], { encoding: 'utf8' });
    expect(output).not.toMatch(/PRIVATE_CONTENT|private-node/);
    const row = (id: string) => output.split(/\r?\n/).find(line => line.includes('"' + id + '"'));
    for (const [id, bound] of [['guarded', 7], ['default', 1], ['zero', 0]] as const) {
      expect(row(id)).toContain('textContains');
      expect(row(id)).toMatch(new RegExp('(上限|至多|最多|≤|<=)\\s*' + bound + '\\b'));
      expect(row(id)).not.toMatch(/×\s*\d/);
    }
    expect(row('fixed')).toContain('while ×3');
    expect(row('fixed')).not.toContain('textContains');
  } finally {
    rmSync(dir, { recursive: true });
  }
}, 15_000);
