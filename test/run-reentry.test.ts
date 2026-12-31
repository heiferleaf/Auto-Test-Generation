import { expect, it, onTestFinished } from 'vitest';
import { runCli } from '../src/cli';
import { runScript, type StepProgress } from '../src/executor/executor';
import type { KernelAdapter } from '../src/session/kernel-adapter';
import { KernelSession } from '../src/session/kernel-session';
import type { Script, StepProgressEvent } from '../src/types/step';

const draft = (...ids: string[]): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '订单' },
  steps: ids.map(id => ({ id, source: 'agent', type: 'click', target: 'orders', locator: { testId: id } })),
});
const rootConnection = { port: 9222 };

function device() {
  const events: string[] = [];
  const connections: string[] = [];
  const unexpected = () => { throw new Error('意外的适配器操作'); };
  const adapter: KernelAdapter = {
    getConnectionState: () => ({ connected: true, connectedPort: 9222 }),
    connect: async opts => { connections.push('connect:' + opts?.port); },
    disconnect: async () => { connections.push('disconnect'); },
    listTargets: () => [{ id: 'orders', type: 'page', title: '订单', isMain: true }],
    selectTarget: id => { if (id !== 'orders') unexpected(); },
    click: async locator => {
      events.push('click:' + locator.testId);
      if (locator.testId === 'rejected') throw new Error('订单已关闭');
    },
    captureClickScene: async (locator, target) => {
      const scene = `${target}:${locator.testId}`;
      events.push('shot:' + scene);
      return Buffer.from(scene);
    },
    playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId, connectOpts: rootConnection }),
    screenshot: unexpected, locateVisual: unexpected, snapshot: unexpected, query: unexpected, eval: unexpected,
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected,
    startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  return { adapter, events, connections };
}

// 通知方可以忽略回调异常。保留每次启动的真实结局，在整稿结束后断言。
async function attempt(start: () => Promise<unknown>) {
  try {
    await start();
    return 'resolved';
  } catch (error) {
    return String(error);
  }
}
const busy = expect.stringMatching(/SESSION_BUSY/);

it.each(['runScript', 'runCli'])('%s 进度和结果通知不能再次启动同稿或另一稿', async entry => {
  const { adapter, events, connections } = device();
  const script = draft('open', 'confirm');
  const replies: Promise<string>[] = [];
  const onStep: StepProgress = async (id, status) => {
    events.push(id + ':' + status);
    if (id === 'open' && status === 'running') {
      replies.push(attempt(() => runScript(adapter, script)));
      await Promise.resolve();
      replies.push(attempt(() => runCli({ adapter, script: draft('foreign'), connectOpts: { port: 9333 } })));
    }
    if (id === 'open' && status === 'pass') replies.push(attempt(() => runCli({ adapter, script })));
    if (id === 'confirm' && status === 'pass') replies.push(attempt(() => runScript(adapter, draft('foreign'))));
    await Promise.all(replies);
  };
  if (entry === 'runScript') await runScript(adapter, script, onStep);
  else expect(await runCli({ adapter, script, onStep, connectOpts: rootConnection })).toMatchObject({ ok: true });
  expect.soft(await Promise.all(replies)).toEqual([busy, busy, busy, busy]);
  expect.soft(connections).toEqual(entry === 'runScript' ? [] : ['connect:9222']);
  expect.soft(events).toEqual([
    'open:running', 'click:open', 'open:pass', 'confirm:running', 'click:confirm', 'confirm:pass',
  ]);
  const during = connections.splice(0);
  events.length = 0;
  if (entry === 'runScript') await runScript(adapter, script);
  else expect(await runCli({ adapter, script, connectOpts: rootConnection })).toMatchObject({ ok: true });
  expect(events).toEqual(['click:open', 'click:confirm']);
  expect(during).toEqual(connections);
});

it('接受通知中拒绝独立启动，仍能经播放适配器和 CLI 完成原稿并保留点击前取证', async () => {
  const { adapter, events, connections } = device();
  const script = draft('open', 'confirm');
  const replies: Promise<string>[] = [];
  const accepted: string[] = [];
  const session = new KernelSession(adapter, (event, data) => {
    if (event !== 'step-progress') return;
    const { stepId, status } = data as StepProgressEvent;
    if (stepId === 'open' && status === 'running') {
      replies.push(attempt(() => runCli({ adapter, script: draft('foreign'), connectOpts: { port: 9333 } })));
    }
  });
  onTestFinished(() => session.dispose());
  const result = await session.playback(script, undefined, 'script', false, undefined, runId => {
    accepted.push(runId);
    replies.push(attempt(() => runCli({ adapter, script })));
    replies.push(attempt(() => runCli({ adapter, script: draft('switch'), connectOpts: { port: 9444 } })));
    replies.push(attempt(() => runScript(adapter, draft('foreign'))));
  });
  expect.soft(await Promise.all(replies)).toEqual([busy, busy, busy, busy]);
  expect.soft(connections).toEqual(['connect:9222']);
  expect(result).toMatchObject({ ok: true });
  expect(accepted).toEqual([expect.stringMatching(/\S/)]);
  expect(session.state).toMatchObject({
    mode: 'idle', run: { id: accepted[0], status: 'passed', steps: { open: 'pass', confirm: 'pass' } },
    script: { shots: {
      open: 'data:image/png;base64,' + Buffer.from('orders:open').toString('base64'),
      confirm: 'data:image/png;base64,' + Buffer.from('orders:confirm').toString('base64'),
    } },
  });
  expect(events).toEqual(['shot:orders:open', 'click:open', 'shot:orders:confirm', 'click:confirm']);
  const during = connections.splice(0);
  expect(await session.playback(draft('next'))).toMatchObject({ ok: true });
  expect(events.slice(4)).toEqual(['shot:orders:next', 'click:next']);
  expect(during).toEqual(connections);
});

it('失败通知不能切入同一适配器的新会话，失败返回后该会话可正常启动', async () => {
  const { adapter, events, connections } = device();
  const session = new KernelSession(adapter, () => {});
  onTestFinished(() => session.dispose());
  const accepted: string[] = [];
  const start = () => session.playback(draft('next'), undefined, 'script', false, undefined, id => accepted.push(id));
  const replies: Promise<string>[] = [];
  const result = await runCli({ adapter, connectOpts: rootConnection, script: draft('open', 'rejected', 'forbidden'), onStep: (id, status) => {
    if (id === 'rejected' && status === 'fail') replies.push(attempt(start));
  } });
  expect.soft(await Promise.all(replies)).toEqual([busy]);
  expect.soft(connections).toEqual(['connect:9222']);
  expect(result).toMatchObject({ ok: false, failedStepId: 'rejected', error: expect.stringContaining('订单已关闭') });
  expect(accepted).toEqual([]);
  expect(events).toEqual(['click:open', 'click:rejected']);
  const during = connections.splice(0);
  expect(await start()).toMatchObject({ ok: true });
  expect(accepted).toHaveLength(1);
  expect(events.slice(2)).toEqual(['shot:orders:next', 'click:next']);
  expect(during).toEqual(connections);
});

it('不同适配器可在同稿运行时完成同稿，内层回调也不能重新占用外层适配器', async () => {
  const a = device(), b = device();
  const script = draft('open');
  const replies: Promise<string>[] = [];
  await runScript(a.adapter, script, async (_, status) => {
    if (status !== 'running') return;
    const result = await runCli({ adapter: b.adapter, connectOpts: rootConnection, script, onStep: (_, inner) => {
      if (inner === 'running') replies.push(attempt(() => runScript(a.adapter, script)));
    } });
    a.events.push('other:' + result.ok);
  });
  expect(await Promise.all(replies)).toEqual([busy]);
  expect(a.events).toEqual(['other:true', 'click:open']);
  expect(a.connections).toEqual([]);
  expect(b.events).toEqual(['click:open']);
  expect(b.connections).toEqual(['connect:9222']);
});

it('适配器直接回放并同步报告首步时，进度订阅方不能用原稿和原起点重入执行器', async () => {
  const { adapter, events, connections } = device();
  const script: Script = {
    ...draft(), steps: [{ id: 'pause', source: 'agent', type: 'wait', params: { durationMs: 1 } }],
  };
  const replies: Promise<string>[] = [];
  let active = script;
  let start: string | undefined;
  adapter.wait = async opts => { events.push('wait:' + opts.durationMs); };
  adapter.playback = async (received, progress, fromStepId) => {
    // 使用适配器实际收到的对象，即使会话已复制输入，嵌套调用也有相同的引用和起点。
    active = received;
    start = fromStepId;
    await progress?.('pause', 'running');
    await adapter.wait({ durationMs: 1 });
    await progress?.('pause', 'pass');
    return { ok: true };
  };
  const session = new KernelSession(adapter, (event, data) => {
    if (event !== 'step-progress') return;
    const { stepId, status } = data as StepProgressEvent;
    events.push(stepId + ':' + status);
    if (status === 'running') replies.push(attempt(() => runScript(adapter, active, undefined, start)));
  });
  onTestFinished(() => session.dispose());
  expect(await session.playback(script, 'pause', 'script', false, new Map())).toMatchObject({ ok: true });
  expect.soft(await Promise.all(replies)).toEqual([busy]);
  expect.soft(events).toEqual(['pause:running', 'wait:1', 'pause:pass']);
  expect(connections).toEqual([]);
  expect(session.state).toMatchObject({ mode: 'idle', run: { status: 'passed', steps: { pause: 'pass' } } });
});

it('播放适配器异步准备后仍能把原稿和起点交给 CLI 一次', async () => {
  const { adapter, events, connections } = device();
  const play = adapter.playback;
  adapter.playback = async (...args) => {
    await Promise.resolve();
    events.push('prepared');
    return play(...args);
  };
  const session = new KernelSession(adapter, () => {});
  onTestFinished(() => session.dispose());
  expect(await session.playback(draft('skip', 'open'), 'open')).toMatchObject({ ok: true });
  expect(events).toEqual(['prepared', 'shot:orders:open', 'click:open']);
  expect(connections).toEqual(['connect:9222']);
  expect(session.state).toMatchObject({ mode: 'idle', run: { status: 'passed', steps: { open: 'pass' } } });
});

it('CLI 等待连接时填写值被移除，只能按原值执行一次或在写入前明确拒绝', async () => {
  const { adapter, events, connections } = device();
  const script: Script = {
    ...draft(), steps: [{ id: 'memo', type: 'fill', source: 'agent', locator: { testId: 'memo' }, params: { value: '核对运费' } }],
  };
  let signal!: () => void, release!: () => void;
  const connecting = new Promise<void>(resolve => { signal = resolve; });
  const receipt = new Promise<void>(resolve => { release = resolve; });
  const connect = adapter.connect;
  adapter.connect = async opts => {
    await connect(opts);
    signal();
    await receipt;
  };
  adapter.fill = async (locator, value) => { events.push(locator.testId + ':' + value); };
  const pending = runCli({ adapter, script, connectOpts: rootConnection })
    .catch(error => ({ ok: false, error: String(error) }));
  try {
    expect(await Promise.race([connecting, pending.then(() => 'early')])).toBeUndefined();
    // 允许调用方的对象本身已被冻结，也允许执行器持有独立快照。
    Reflect.deleteProperty(script.steps[0].params!, 'value');
  } finally {
    release();
  }
  const result = await pending;
  expect(connections).toEqual(['connect:9222']);
  if (result.ok) expect(events).toEqual(['memo:核对运费']);
  else {
    expect(events).toEqual([]);
    expect(result.error).toMatch(/\S/);
  }
});
