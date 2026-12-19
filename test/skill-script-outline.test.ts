import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { SessionSnapshot, SharedRun } from '../src/session/shared-state';
import type { Script } from '../src/types/step';

const directory = mkdtempSync(join(tmpdir(), 'script outline '));
const cli = fileURLToPath(new URL('../.agents/skills/electron-cdp-test/scripts/script-outline.ts', import.meta.url));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

function invoke(...paths: string[]) {
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, ...paths], {
    encoding: 'utf8', timeout: 15_000, windowsHide: true,
  });
  if (result.error) throw result.error;
  return result;
}

function fixture(body: unknown, name = 'input.json') {
  const path = join(directory, name);
  writeFileSync(path, JSON.stringify(body), 'utf8');
  return path;
}

function outline(input: unknown) {
  const result = invoke(fixture(input));
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.split(/\r?\n/);
}

function nodeLine(lines: string[], id: string) {
  const matches = lines.filter(line => line.trimStart().startsWith(`- ${JSON.stringify(id)} |`));
  expect(matches, `Each node must have one identifiable row for ${id}`).toHaveLength(1);
  return matches[0];
}

const branching: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: 'Outline Demo', version: '8.3-beta' },
  steps: [{
    id: 'decision', type: 'wait', source: 'agent',
    control: { name: 'Choose panel', kind: 'if', condition: { kind: 'titleIs', value: 'Demo' } },
    children: [
      { id: 'opened', type: 'snapshot', source: 'manual' },
      { id: 'closed', type: 'snapshot', source: 'recorded' },
    ],
  }],
  shots: { closed: 'data:image/png;base64,UElYRUxT' },
};

function session(script: Script, run?: SharedRun): SessionSnapshot {
  return {
    sessionId: 'outline-session', revision: 5, connected: false, targets: [],
    mode: run?.status === 'running' ? 'running' : 'idle', script, run,
  };
}

describe('offline script outline Skill CLI', () => {
  it('uses only each node’s directly reported progress even after the whole run passes', () => {
    const lines = outline(session(branching, {
      id: 'finished', kind: 'script', status: 'passed', result: { ok: true },
      steps: { decision: 'pass', opened: 'pass' },
    }));
    expect(nodeLine(lines, 'decision')).toContain('进度=pass');
    expect(nodeLine(lines, 'opened')).toContain('进度=pass');
    expect(nodeLine(lines, 'closed')).toContain('进度=无逐步证据');
    expect(lines.join('\n')).not.toContain('UElYRUxT');
  });

  it('preserves group order, depth, named controls, both alternatives and zero loop count', () => {
    const tree: Script = {
      ...branching,
      steps: [
        {
          id: 'flow', type: 'wait', source: 'agent', control: { kind: 'sequence', name: 'Main flow' },
          children: [
            ...branching.steps,
            {
              id: 'loop', type: 'repeat', source: 'manual',
              control: { kind: 'while', name: 'No attempts', loopCount: 0 },
              children: [{ id: 'inside', type: 'hover', source: 'repaired' }],
            },
            {
              id: 'empty', type: 'wait', source: 'manual',
              control: { kind: 'sequence', name: 'Empty group' }, children: [],
            },
          ],
        },
        {
          id: 'atomic', type: 'fill', source: 'recorded', control: { kind: 'sequence' },
          locator: { css: '[type=password]' }, params: { value: 'PRIVATE_ACTION_VALUE' },
        },
      ],
    };
    const lines = outline(tree);
    const report = lines.join('\n');
    expect(report).toContain('Outline Demo');
    expect(report).toContain('8.3-beta');
    expect(report).not.toMatch(/PRIVATE_ACTION_VALUE|\[type=password\]|UElYRUxT/);

    const ids = ['flow', 'decision', 'opened', 'closed', 'loop', 'inside', 'empty', 'atomic'];
    const rows = ids.map(id => nodeLine(lines, id));
    const indexes = rows.map(row => lines.indexOf(row));
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    for (const row of rows) expect(row).toContain('进度=无逐步证据');
    const [flow, choice, thenStep, elseStep, loop, inside, empty, atomic] = rows;
    expect(flow).toContain('sequence');
    expect(flow).toContain('Main flow');
    expect(choice).toMatch(/\bif\b/);
    expect(choice).toContain('Choose panel');
    expect(loop).toMatch(/while\s*×\s*0\b/);
    expect(loop).toContain('No attempts');
    expect(empty).toContain('sequence');
    expect(empty).toContain('Empty group');
    expect(inside).toMatch(/\bhover\b/);
    expect(inside).toContain('repaired');
    expect(atomic).toMatch(/\bfill\b/);
    expect(atomic).toContain('recorded');
    expect(thenStep).toMatch(/\bsnapshot\b/);
    expect(thenStep).toMatch(/\bmanual\b/);
    expect(lines.slice(indexes[1] + 1, indexes[2] + 1).join('\n')).toMatch(/\bthen\b/i);
    expect(lines.slice(indexes[2] + 1, indexes[3] + 1).join('\n')).toMatch(/\belse\b/i);

    const depth = (row: string) => row.length - row.trimStart().length;
    expect(depth(choice)).toBeGreaterThan(depth(flow));
    expect(depth(loop)).toBe(depth(choice));
    expect(depth(empty)).toBe(depth(choice));
    expect(depth(thenStep)).toBeGreaterThan(depth(choice));
    expect(depth(elseStep)).toBe(depth(thenStep));
    expect(depth(inside)).toBeGreaterThan(depth(loop));
    expect(depth(atomic)).toBe(depth(flow));
  });

  it('reads flat v1 drafts with no declared version, leaving action parameters opaque', () => {
    const draft: Script = {
      schema: 'electron-auto-test/step/v1', app: { name: 'Legacy App' },
      steps: [
        { id: 'inspect', type: 'eval', source: 'agent', params: { code: "console.log('PRIVATE_EVAL_MARKER')" } },
        { id: 'unconfigured', type: 'click', source: 'manual' },
      ],
    };
    const result = invoke(fixture(draft));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Legacy App');
    expect(result.stdout + result.stderr).not.toContain('PRIVATE_EVAL_MARKER');
    const lines = result.stdout.split(/\r?\n/);
    expect(nodeLine(lines, 'inspect')).toMatch(/\beval\b/);
    expect(nodeLine(lines, 'unconfigured')).toContain('进度=无逐步证据');
  });

  it('describes the effective object of each action or condition without disclosing its locator or text', () => {
    const uuidScript: Script = {
      schema: 'electron-auto-test/step/v1', app: { name: 'Outline Demo' },
      steps: [
        {
          id: 'ffdbb8b2-9c9a-4897-af21-018bac6e008a', type: 'click', source: 'recorded',
          locator: { role: 'button', name: 'PRIVATE_BUTTON_NAME' },
        },
        {
          id: 'e2ba0f22-16f6-4130-bf12-f423cf467639', type: 'assert', source: 'agent',
          expect: { kind: 'textContains', value: 'PRIVATE_PAGE_TEXT' },
        },
        {
          id: 'beac28f5-b741-40a3-8150-50fccc2c45be', type: 'assert', source: 'agent',
          expect: { kind: 'textContains', locator: { testId: 'PRIVATE_PANEL_ID' }, value: 'PRIVATE_PANEL_TEXT' },
        },
        {
          id: '35b461fd-be43-4337-b527-b8cf95ff0346', type: 'waitUntil', source: 'manual',
          locator: { role: 'button', name: 'PRIVATE_DISTRACTOR' },
          params: { assertion: { kind: 'textContains', value: 'PRIVATE_WAIT_TEXT' } },
        },
      ],
    };
    const lines = outline(uuidScript);
    const [click, page, panel, wait] = uuidScript.steps.map(step => nodeLine(lines, step.id));
    expect(click).toMatch(/\bclick\b/);
    expect(click).toContain('对象=button');
    expect(click).toContain('定位=role+name');
    for (const row of [page, wait]) {
      expect(row).toContain('对象=整页');
      expect(row).toContain('条件=textContains');
      expect(row).not.toMatch(/对象=button|定位=role/);
    }
    expect(panel).toContain('对象=元素');
    expect(panel).toContain('定位=testId');
    expect(panel).toContain('条件=textContains');
    expect(lines.join('\n')).not.toContain('PRIVATE_');
  });

  it('ignores overlapping probe IDs and also handles a workbench draft before the first run', () => {
    const probe: SharedRun = {
      id: 'one-off', kind: 'probe', status: 'failed', result: { ok: false, failedStepId: 'closed' },
      steps: { opened: 'pass', closed: 'fail' },
      failure: { stepId: 'closed', pngBase64: 'U0VDUkVU', error: 'PRIVATE_PROBE_DIAGNOSTIC' },
    };
    for (const run of [probe, undefined]) {
      const lines = outline(session(branching, run));
      for (const id of ['decision', 'opened', 'closed']) {
        expect(nodeLine(lines, id)).toContain('进度=无逐步证据');
      }
      expect(lines.join('\n')).not.toMatch(/U0VDUkVU|PRIVATE_PROBE_DIAGNOSTIC/);
    }
  });

  it('reports running and fail on their own rows, ignoring an unreported failure screenshot', () => {
    const live = outline(session(branching, {
      id: 'live', kind: 'script', status: 'running', steps: { decision: 'running', opened: 'running' },
    }));
    expect(nodeLine(live, 'opened')).toContain('进度=running');
    expect(nodeLine(live, 'closed')).toContain('进度=无逐步证据');
    const failed = outline(session(branching, {
      id: 'stopped', kind: 'script', status: 'failed', result: { ok: false, failedStepId: 'opened' },
      steps: { decision: 'fail' },
      failure: { stepId: 'opened', pngBase64: 'U0VDUkVU', error: 'PRIVATE_FAILURE_DIAGNOSTIC' },
    }));
    expect(nodeLine(failed, 'decision')).toContain('进度=fail');
    expect(nodeLine(failed, 'opened')).toContain('进度=无逐步证据');
    expect(nodeLine(failed, 'closed')).toContain('进度=无逐步证据');
    expect(failed.join('\n')).not.toMatch(/U0VDUkVU|PRIVATE_FAILURE_DIAGNOSTIC/);
  });

  it('distinguishes a text wait from a timer even when the text wait declares a time budget', () => {
    const draft: Script = {
      schema: 'electron-auto-test/step/v1', app: { name: 'Wait desk' },
      steps: [
        { id: 'until-text', type: 'wait', source: 'manual', params: { key: 'PRIVATE_WAIT_KEY' } },
        { id: 'timed', type: 'wait', source: 'recorded', params: { durationMs: 60 } },
        { id: 'bounded-text', type: 'wait', source: 'agent', params: { key: 'PRIVATE_WAIT_KEY', durationMs: 0 } },
      ],
    };
    const lines = outline(draft);
    for (const id of ['until-text', 'bounded-text']) {
      const line = nodeLine(lines, id);
      expect(line).toContain('条件=等待文本');
      expect(line).toContain('对象=整页');
      expect(line).not.toContain('定时等待');
    }
    expect(nodeLine(lines, 'timed')).toContain('定时等待');
    expect(nodeLine(lines, 'timed')).not.toContain('等待文本');
    expect(lines.join('\n')).not.toContain('PRIVATE_WAIT_KEY');
  });

  it('rejects a run status encoded as a singleton array even when its text reads passed', () => {
    const validRun: SharedRun = {
      id: 'ended', kind: 'script', status: 'passed', steps: { opened: 'pass' }, result: { ok: true },
    };
    const input = { ...session(branching), run: { ...validRun, status: ['passed'] } };
    const result = invoke(fixture(input));
    expect(result.status, result.stdout).not.toBe(0);
    expect(result.status).not.toBeNull();
    expect(result.stderr).toMatch(/status|状态|运行记录/);
    expect(result.stdout).not.toMatch(/\bpassed\b|进度=pass/);
  });

  it.each([
    ['standalone script', branching],
    ['workbench session with no run', session(branching)],
  ])('does not claim a run as a source of evidence for a %s', (_label, input) => {
    const lines = outline(input);
    const header = lines.filter(line => !line.trimStart().startsWith('- ')).join('\n');
    expect(header).not.toMatch(/(?:进度|状态)(?:取自|来自|依据)(?:这次|本次|此次)运行/);
    expect(header).not.toMatch(/^运行\s+[^\n]*\|\s*(?:script|probe)\s*\|/m);
    for (const id of ['decision', 'opened', 'closed']) {
      expect(nodeLine(lines, id)).toContain('进度=无逐步证据');
    }
  });

  it('rejects malformed JSON, unsupported documents and duplicate step IDs with an explanation', () => {
    const malformed = join(directory, 'broken.json');
    writeFileSync(malformed, '{ invalid', 'utf8');
    const invalidScript = { ...branching, steps: [...branching.steps, ...branching.steps] };
    const badInputs = [
      malformed,
      fixture({ unrelated: true }, 'unrelated.json'),
      fixture(invalidScript, 'duplicates.json'),
      fixture({ ...branching, schema: 'unrecognized/format' }, 'schema.json'),
    ];
    for (const path of badInputs) {
      const result = invoke(path);
      expect(result.status).not.toBeNull();
      expect(result.status).not.toBe(0);
      expect(result.stderr.trim()).not.toBe('');
      expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
    }
  });

  it('rejects a second input file so a session cannot attribute progress to another draft', () => {
    const draft = fixture(branching, 'one.json');
    const unrelated = fixture(session({ ...branching, app: { name: 'Other App' } }, {
      id: 'unrelated', kind: 'script', status: 'passed', steps: { closed: 'pass' },
    }), 'another.json');
    const result = invoke(draft, unrelated);
    expect(result.status).not.toBeNull();
    expect(result.status).not.toBe(0);
    expect(result.stderr.trim()).not.toBe('');
    expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
  });
});
