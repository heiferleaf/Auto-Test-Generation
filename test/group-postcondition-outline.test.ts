import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { Assertion, Script } from '../src/types/step';

it('identifies the decision and the expected outcome separately on each group row without printing their contents', () => {
  const text: Assertion = { kind: 'textContains', locator: { css: '#PRIVATE_PANEL' }, value: 'PRIVATE_RECEIPT' };
  const title: Assertion = { kind: 'titleIs', value: 'PRIVATE_TITLE' };
  const draft: Script = {
    schema: 'electron-auto-test/step/v2', app: { name: '订单' },
    steps: [
      { id: 'choice', type: 'assert', source: 'agent', control: { kind: 'if', condition: title }, children: [], expect: text },
      { id: 'loop', type: 'repeat', source: 'agent', control: { kind: 'while', condition: text, loopCount: 3 }, children: [], expect: title },
      { id: 'empty', type: 'wait', source: 'agent', control: { kind: 'sequence' }, children: [], expect: text },
    ],
  };
  const dir = mkdtempSync(join(tmpdir(), 'group-outline-'));
  const input = join(dir, 'steps.json');
  try {
    writeFileSync(input, JSON.stringify(draft));
    const result = spawnSync(process.execPath, [
      '--import', 'tsx', '.agents/skills/electron-cdp-test/scripts/script-outline.ts', input,
    ], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
    if (result.error) throw result.error;
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout + result.stderr).not.toContain('PRIVATE_');
    for (const { id, control, expect: outcome } of draft.steps) {
      const rows = result.stdout.split(/\r?\n/).filter(row => row.trimStart().startsWith('- "' + id + '" |'));
      expect(rows).toHaveLength(1);
      if (control?.condition) expect.soft(rows[0], id).toContain('条件=' + control.condition.kind);
      expect.soft(rows[0], id).toMatch(new RegExp('(?:期望|后置|expect)[^|]*' + outcome!.kind, 'i'));
    }
  } finally {
    try { unlinkSync(input); } finally { rmdirSync(dir); }
  }
}, 20_000);
