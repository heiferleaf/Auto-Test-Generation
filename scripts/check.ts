import { statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import type { Task } from 'vitest';

// Each command reuses the same Vitest configuration and cleanup as npm test.
// Keep each stage independent, with no ordering dependency between files.
const stages = {
  atoms: [
    'click-on-page-contract',
    'fill-on-page',
    'independent-select-identity',
    'select-contract',
    'select-file-preflight',
    'mcp-locator-choice',
    'dom-condition-contract',
    'observation-deadline',
    'page-write-outcome',
    'assert',
  ],
  flows: [
    'replay-contract',
    'group-postcondition',
    'conditional-loop-mcp',
    'script-file-replay',
    'bridge-direct-exclusion',
    'shared-session',
    'loop-count-boundaries',
  ],
  studio: [
    'product-name',
    'target-selection-ui',
    'pick-ui-ownership',
    'workbench-step-pages',
    'spec-workbench',
    'workbench-contended-run',
    'branch-delete-workbench',
    'independent-cfg-append-cost',
    'select-file-ui',
    'studio-manual-actions',
    'studio-manual-checks',
    'studio-recording-inspector',
    'studio-pick-protocol',
    'workbench-import-order',
    'recording-observer-ui',
    'recover-application-race',
    'online-draft-disconnect',
  ],
  electron: [
    'declared-action-conformance.browser',
    'user-transition-coverage.browser',
    'user-task-parity.browser',
    'discovery-studio-replay.browser',
    'native-textarea-commit.electron',
    'form-target-parity.browser',
    'recorded-action-identity.browser',
    'click-prepared-identity.browser',
    'studio-manual-actions.browser',
    'studio-action-pick.browser',
    'studio-detail-pick.browser',
    'studio-manual-checks.browser',
  ],
};

function prepareElectron(): void {
  const configured = process.env.ATG_RENDERED_TEXT_ELECTRON;
  if (!configured?.trim() || !statSync(configured, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('请先将 ATG_RENDERED_TEXT_ELECTRON 设为本机 Electron 可执行文件的路径。本次未运行 Electron 测试。');
  }
  process.env.ATG_RENDERED_TEXT_ELECTRON = resolve(configured);
  process.env.GENERIC_OBSERVATION_LIVE = '1';
}

function* cases(task: Task): Generator<Task> {
  if (task.type === 'suite') {
    for (const child of task.tasks) yield* cases(child);
  } else yield task;
}

async function check(stage: keyof typeof stages): Promise<void> {
  if (!Object.hasOwn(stages, stage)) throw new Error('请选择 atoms、flows、studio 或 electron。');
  if (stage === 'electron') prepareElectron();
  const files = stages[stage].map(name => `test/${name}.test.ts`);
  const { startVitest } = await import('vitest/node');
  const run = await startVitest('test', files, { watch: false, pool: 'forks', minWorkers: 1, maxWorkers: 1 });
  if (!run) throw new Error('未启动 Vitest，未完成本轮检查。');
  try {
    const results = new Map(run.state.getFiles().map(file =>
      [relative(process.cwd(), file.filepath).replaceAll('\\', '/'), file]));
    for (const path of files) {
      const file = results.get(path);
      const tasks = file ? Array.from(cases(file)) : [];
      // Some platform-specific add-ons are optional in the base stages.
      // The dedicated Electron stage must exercise every selected case.
      if (!tasks.some(task => task.result?.state === 'pass' || task.result?.state === 'fail')
        || (stage === 'electron' && tasks.some(task => task.result?.state !== 'pass'))) {
        console.error(`${stage} 未完成必测场景，详见 ${path}`);
        process.exitCode = 1;
      }
    }
  } finally {
    await run.close();
  }
}

check(process.argv[2] as keyof typeof stages).catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
