// @vitest-environment jsdom
// 测试先行（R3）：运行全部 + 步骤运行态 + 高亮自动跟随（P1）。
//
// 需求依据：docs/design/visual-mask-ui-spec.md §2.3.4（"回放"改名"运行全部"）、
//          docs/plan/plan.md 阶段 M3-R3、待做需求 P1（高亮自动跟随当前步骤）。
//
// 本文件为新增独立测试，自带 mock kernel，不修改既有 ui-shell.test.ts / ui-shell-live-recording.test.ts
// 的 mock 契约（CODEBUDDY.md：测试代码权威性，既有基建不得为迁就实现而改）。

import { afterEach, describe, it, expect, vi } from 'vitest';
import type { Locator, Script, Step } from '../src/types/step';
import { SCRIPT_SCHEMA } from '../src/types/step';
import { runCli } from '../src/cli';
import { UiShell, type StepRunStatus } from '../src/ui/shell';
import { bootAppFixture } from './helpers/boot-app-fixture';

/** 构造一个 N 步脚本（click 步，便于按 index 断言）。 */
function makeScript(n: number): Script {
  const steps: Step[] = [];
  for (let i = 0; i < n; i++) {
    steps.push({
      id: `s${i}`,
      type: 'click',
      source: 'manual',
      locator: { name: `按钮${i}` },
    });
  }
  return { schema: SCRIPT_SCHEMA, app: { name: 'RunAll', version: '1.0.0' }, steps };
}

type RunAllKernelOpts = {
  /** 流式回放时，指定第几步失败（0-based）；不传则全部通过。 */
  failAt?: number;
  /**
   * 是否支持进度推送（false 则模拟旧内核：不实现 on/off，只返回汇总结果）。
   *
   * 注意（可运行性审查裁定）：进度**不能**以回调函数入参传给 playback ——
   * UiKernel 会被 WsKernel 跨 WebSocket 实现，函数无法 JSON 序列化，真机必然丢失。
   * 故此处 mock 严格模拟真机形态：playback 单参 + 经 'step-progress' 事件推送进度。
   */
  streaming?: boolean;
};

function makeRunAllKernel(opts: RunAllKernelOpts = {}) {
  const streaming = opts.streaming !== false;
  const locateCalls: Locator[] = [];
  const listeners: Record<string, Set<(d: unknown) => void>> = {};
  const emit = (event: string, data: unknown) => {
    listeners[event]?.forEach((cb) => cb(data));
  };
  const kernel = {
    locateCalls,
    listeners,
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    listTargets: vi.fn((): any[] => [{ id: 'main', type: 'page', title: '主窗口', url: 'app://main' }]),
    selectTarget: vi.fn((_id: string) => {}),
    click: vi.fn(async (_l: Locator) => {}),
    fill: vi.fn(async (_l: Locator, _v: string) => {}),
    select: vi.fn(async (_l: Locator, _o: string) => {}),
    hover: vi.fn(async (_l: Locator) => {}),
    wait: vi.fn(async (_o: any) => {}),
    eval: vi.fn(async (_c: string) => undefined),
    snapshot: vi.fn(async (): Promise<any[]> => []),
    query: vi.fn(async () => undefined),
    screenshot: vi.fn(async (): Promise<Buffer> => Buffer.from('fake')),
    locateVisual: vi.fn(async (l: Locator) => {
      locateCalls.push(l);
      return { x: 1, y: 2, width: 3, height: 4, visible: true, inViewport: true };
    }),
    startRecording: vi.fn(() => {}),
    stopRecording: vi.fn(async () => []),
    /**
     * 单参 playback（与真机 WsKernel 签名一致）；进度经 'step-progress' 事件推送，
     * 模拟 bridge-server 侧 `adapter.playback(script, (id,st) => pushEvent(...))` 的行为。
     */
    playback: vi.fn(async (script: Script) => {
      if (!streaming) {
        const failed = opts.failAt !== undefined ? script.steps[opts.failAt]?.id : undefined;
        return failed ? { ok: false, failedStepId: failed } : { ok: true };
      }
      for (let i = 0; i < script.steps.length; i++) {
        const s = script.steps[i];
        emit('step-progress', { stepId: s.id, status: 'running' });
        if (opts.failAt === i) {
          emit('step-progress', { stepId: s.id, status: 'fail' });
          return { ok: false, failedStepId: s.id };
        }
        emit('step-progress', { stepId: s.id, status: 'pass' });
      }
      return { ok: true };
    }),
    /** 事件订阅/退订：旧内核（streaming=false）不实现，用于验证降级路径。 */
    ...(streaming
      ? {
          on: vi.fn((event: string, cb: (d: unknown) => void) => {
            if (!listeners[event]) listeners[event] = new Set();
            listeners[event].add(cb);
          }),
          off: vi.fn((event: string, cb: (d: unknown) => void) => {
            listeners[event]?.delete(cb);
          }),
        }
      : {}),
    emit,
  };
  return kernel;
}

function mountShell(script: Script, kernel: any) {
  const mount = document.createElement('div');
  const shell = new UiShell({ kernel, mount, script });
  shell.render();
  return { shell, mount };
}

describe('R3 运行全部：按钮与入口', () => {
  it('操作栏提供「运行全部」按钮（原"回放"改名），data-action=run-all', () => {
    const k = makeRunAllKernel();
    const { mount } = mountShell(makeScript(2), k);
    const btn = mount.querySelector('[data-action="run-all"]');
    expect(btn).toBeTruthy();
    expect(btn?.textContent).toBe('运行全部');
    // 旧的 "回放" 文案不应再出现在操作栏
    const actions = mount.querySelector('[data-actions]');
    expect(actions?.textContent).not.toContain('回放');
  });

  it('runAll() 调用内核 playback 并返回汇总结果', async () => {
    const k = makeRunAllKernel();
    const { shell } = mountShell(makeScript(3), k);
    const res = await shell.runAll();
    expect(k.playback).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
  });
});

describe('R3 步骤运行态流转', () => {
  it('全部成功时，每步状态最终为 pass', async () => {
    const k = makeRunAllKernel();
    const { shell } = mountShell(makeScript(3), k);
    await shell.runAll();
    expect(shell.getStepStatus('s0')).toBe('pass');
    expect(shell.getStepStatus('s1')).toBe('pass');
    expect(shell.getStepStatus('s2')).toBe('pass');
  });

  it('中途失败时，失败步为 fail，其后步骤保持 pending（不再执行）', async () => {
    const k = makeRunAllKernel({ failAt: 1 });
    const { shell } = mountShell(makeScript(4), k);
    const res = await shell.runAll();
    expect(res.ok).toBe(false);
    expect(res.failedStepId).toBe('s1');
    expect(shell.getStepStatus('s0')).toBe('pass');
    expect(shell.getStepStatus('s1')).toBe('fail');
    expect(shell.getStepStatus('s2')).toBe('pending');
    expect(shell.getStepStatus('s3')).toBe('pending');
  });

  it('运行过程中能观察到 running 中间态（流式而非批处理黑盒）', async () => {
    const k = makeRunAllKernel();
    const { shell } = mountShell(makeScript(2), k);
    const seen: string[] = [];
    shell.onStepStatusChange = (stepId, status) => seen.push(`${stepId}:${status}`);
    await shell.runAll();
    expect(seen).toEqual(['s0:running', 's0:pass', 's1:running', 's1:pass']);
  });

  it('再次 runAll 会先把所有步骤状态重置为 pending', async () => {
    const k = makeRunAllKernel({ failAt: 0 });
    const { shell } = mountShell(makeScript(2), k);
    await shell.runAll();
    expect(shell.getStepStatus('s0')).toBe('fail');
    // 换成全通过的内核再跑，旧的 fail 态不应残留
    (shell as any).kernel = makeRunAllKernel();
    await shell.runAll();
    expect(shell.getStepStatus('s0')).toBe('pass');
  });
});

describe('R3 步骤态渲染', () => {
  it('render 后 CFG 节点带运行态（data-cfg-status）', async () => {
    const k = makeRunAllKernel({ failAt: 1 });
    const { shell, mount } = mountShell(makeScript(3), k);
    await shell.runAll();
    expect(mount.querySelector('[data-cfg-node="s0"]')?.getAttribute('data-cfg-status')).toBe('pass');
    expect(mount.querySelector('[data-cfg-node="s1"]')?.getAttribute('data-cfg-status')).toBe('fail');
    expect(mount.querySelector('[data-cfg-node="s2"]')?.getAttribute('data-cfg-status')).toBe('pending');
    expect(mount.querySelector('[data-cfg-node="s1"]')?.className).toContain('is-fail');
  });

  it('失败时显示失败提醒（含失败步描述），成功时无提醒', async () => {
    const kFail = makeRunAllKernel({ failAt: 0 });
    const { shell, mount } = mountShell(makeScript(2), kFail);
    await shell.runAll();
    const notice = mount.querySelector('[data-run-notice]');
    expect(notice).toBeTruthy();
    expect(notice?.textContent).toContain('按钮0');

    const kOk = makeRunAllKernel();
    const { shell: s2, mount: m2 } = mountShell(makeScript(2), kOk);
    await s2.runAll();
    expect(m2.querySelector('[data-run-notice]')).toBeNull();
  });
});

describe('R3 运行跟随与失败现场', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('点击运行全部并成功后，各步显示通过且没有请求失败对象定位', async () => {
    const app = await bootAppFixture();
    await app.load(makeScript(2));
    app.click('run-all');

    await vi.waitFor(() => {
      for (const id of ['s0', 's1']) {
        expect(document.querySelector(`[data-cfg-node="${id}"]`)?.getAttribute('data-cfg-status')).toBe('pass');
      }
    });
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1);
    expect(app.requests.filter(request => ['locateVisual', 'locateHighlight'].includes(request.method))).toHaveLength(0);
    expect(document.querySelector('[data-run-notice]')).toBeNull();
  });

  it('运行中与结束后舞台都不叠 [data-highlight] overlay', async () => {
    const k = makeRunAllKernel();
    const { shell, mount } = mountShell(makeScript(3), k);
    const overlayCounts: number[] = [];
    shell.onStepStatusChange = (_id, status) => {
      if (status === 'running') overlayCounts.push(mount.querySelectorAll('[data-highlight]').length);
    };
    await shell.runAll();
    expect(overlayCounts).toEqual([0, 0, 0]);
    expect(mount.querySelectorAll('[data-highlight]').length).toBe(0);
  });

  it('无 locator 的步骤（如纯 wait）不打断运行', async () => {
    const k = makeRunAllKernel();
    const script = makeScript(1);
    script.steps.push({ id: 'w0', type: 'wait', source: 'manual', params: { durationMs: 10 } });
    const { shell } = mountShell(script, k);
    const res = await shell.runAll();
    expect(res.ok).toBe(true);
    expect(k.locateCalls).toEqual([]);
    expect(shell.getStepStatus('w0')).toBe('pass');
  });

  it('失败现场定位抛错后，工作台仍显示原失败步和回放错误，后续步保持待执行', async () => {
    const app = await bootAppFixture();
    const script = makeScript(3);
    await app.load(script);
    const { WsKernel } = await import('../src/ui/ws-kernel');
    const locate = vi.spyOn(WsKernel.prototype, 'locateVisual').mockRejectedValue(new Error('元素已消失'));
    app.state.playbackResult = { ok: false, failedStepId: 's1', error: '提交操作超时' };
    app.click('run-all');

    await vi.waitFor(() => expect(locate).toHaveBeenCalledWith(script.steps[1].locator));
    await vi.waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-action="run-all"]')?.disabled).toBe(false));
    expect(app.requests.filter(request => request.method === 'playback')).toHaveLength(1);
    const statuses = ['s0', 's1', 's2'].map(id => document.querySelector(`[data-cfg-node="${id}"]`)?.getAttribute('data-cfg-status'));
    expect(statuses).toEqual(['pass', 'fail', 'pending']);
    const notice = document.querySelector('[data-run-notice]')?.textContent;
    expect(notice).toContain('按钮1');
    expect(notice).toContain('提交操作超时');
    const stage = document.querySelector('[data-stage]');
    expect(stage?.getAttribute('data-preview-step')).toBe('s1');
    expect(stage?.querySelector('[data-scene-notice]')?.textContent).toContain('不可定位');
    expect(stage?.querySelector('[data-highlight]')).toBeNull();
  });
});

describe('R3 向后兼容（OCP）', () => {
  const clickStep = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { name: id } });
  const group = (id: string, control: NonNullable<Step['control']>, children: Step[]): Step =>
    ({ id, type: 'repeat', source: 'agent', control, children });
  const branches: Script = {
    ...makeScript(0), steps: [
      group('choose', { kind: 'if', condition: { kind: 'exists', locator: { name: 'ready' } } }, [
        group('then', { kind: 'sequence' }, [clickStep('approve')]),
        group('else', { kind: 'sequence' }, [clickStep('decline')]),
      ]),
      group('zero', { kind: 'while', loopCount: 0 }, [clickStep('repeat-submit')]),
    ],
  };
  const cfgStatus = (mount: Element, id: string) =>
    mount.querySelector(`[data-cfg-node="${id}"]`)?.getAttribute('data-cfg-status');

  it.each([true, false])('summary-only branch success keeps unproven choices and zero-iteration actions pending (ready=%s)', async ready => {
    const base = makeRunAllKernel({ streaming: false });
    const adapter = { ...base, query: async () => ready ? {} : null };
    const kernel = { ...base, playback: (script: Script) => runCli({ adapter, script }) };
    const { shell, mount } = mountShell(branches, kernel);
    expect(await shell.runAll()).toMatchObject({ ok: true });
    expect(base.click.mock.calls.map(([locator]) => locator.name)).toEqual([ready ? 'approve' : 'decline']);
    expect(['approve', 'decline', 'repeat-submit'].map(id => cfgStatus(mount, id))).toEqual(['pending', 'pending', 'pending']);
  });

  it.each([false, true])('aggregate failure identifies the failed leaf while preserving only observed branch progress (progress=%s)', async progress => {
    const base = makeRunAllKernel({ streaming: progress });
    base.click.mockImplementation(async locator => {
      if (locator.name === 'decline') throw new Error('拒绝操作失败');
    });
    const adapter = { ...base, query: async () => null };
    const kernel = { ...base, playback: (script: Script) => runCli({ adapter, script, onStep(id, status) {
      if (progress && id === 'before') base.emit('step-progress', { stepId: id, status });
    } }) };
    const { shell, mount } = mountShell({ ...branches, steps: [clickStep('before'), ...branches.steps] }, kernel);
    expect(await shell.runAll()).toMatchObject({ ok: false, failedStepId: 'decline' });
    expect(base.click.mock.calls.map(([locator]) => locator.name)).toEqual(['before', 'decline']);
    expect(['approve', 'decline', 'repeat-submit'].map(id => cfgStatus(mount, id))).toEqual(['pending', 'fail', 'pending']);
    if (progress) expect(cfgStatus(mount, 'before')).toBe('pass');
  });

  it.each([false, true])('summary-only linear execution from the middle leaves the skipped prefix untouched (fail=%s)', async fail => {
    const base = makeRunAllKernel({ streaming: false });
    base.click.mockImplementation(async locator => {
      if (fail && locator.name === '按钮2') throw new Error('按钮2失败');
    });
    const kernel = { ...base, playback: (script: Script, fromStepId?: string) => runCli({ adapter: base, script, fromStepId }) };
    const { shell, mount } = mountShell(makeScript(4), kernel);
    const result = await shell.runAll('s1');
    expect(result.ok).toBe(!fail);
    expect(base.click.mock.calls.map(([locator]) => locator.name)).toEqual(fail ? ['按钮1', '按钮2'] : ['按钮1', '按钮2', '按钮3']);
    expect(['s0', 's1', 's2', 's3'].map(id => cfgStatus(mount, id))).toEqual(['pending', 'pass', fail ? 'fail' : 'pass', fail ? 'pending' : 'pass']);
  });

  it('旧内核（playback 忽略 onStepResult）仍能 runAll，汇总态据结果回填', async () => {
    const k = makeRunAllKernel({ streaming: false, failAt: 1 });
    const { shell } = mountShell(makeScript(3), k);
    const res = await shell.runAll();
    expect(res.ok).toBe(false);
    expect(res.failedStepId).toBe('s1');
    // 无流式回调 → 依据汇总结果回填：失败步 fail，之前的步视为 pass
    expect(shell.getStepStatus('s0')).toBe('pass');
    expect(shell.getStepStatus('s1')).toBe('fail');
    expect(shell.getStepStatus('s2')).toBe('pending');
  });

  it('保留 playback() 方法向后兼容（不破坏既有调用方）', async () => {
    const k = makeRunAllKernel();
    const { shell } = mountShell(makeScript(1), k);
    const res = await shell.playback();
    expect(res.ok).toBe(true);
  });
});

// 以下三例由「可运行性审查」角色裁定必须补齐（CODEBUDDY.md §4.1）：
// locateVisual 是真实 CDP 往返，耗时不定，fire-and-forget 的异步渲染存在
// 乱序与迟到两类真实缺陷，必须由测试守住；flatten 索引优化亦需功能不变的守护。
describe('R3 运行不再异步 locateVisual，故无乱序幽灵框', () => {
  it('即使 locateVisual 很慢，运行结束后舞台也没有 overlay', async () => {
    const k = makeRunAllKernel();
    k.locateVisual = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 80));
      return { x: 10, y: 20, width: 30, height: 40, visible: true, inViewport: true };
    }) as any;
    const { shell, mount } = mountShell(makeScript(2), k);
    await shell.runAll();
    expect(mount.querySelectorAll('[data-highlight]').length).toBe(0);
    await new Promise((r) => setTimeout(r, 120));
    expect(mount.querySelectorAll('[data-highlight]').length).toBe(0);
  });

  it('playback 必须以单参调用（禁止把回调函数塞进 RPC 参数位）', async () => {
    // 回归守卫：函数无法跨 WebSocket 序列化，若再把回调放进参数位，
    // 真机上进度必然静默丢失（tsc/单测却会全绿）——见 CODEBUDDY.md §4.1。
    const k = makeRunAllKernel();
    const script = makeScript(2);
    const { shell } = mountShell(script, k);
    await shell.runAll();
    expect(k.playback).toHaveBeenCalledTimes(1);
    // runAll 现以 (script, fromStepId?) 调用（§2.7）；从头跑时第二参为 undefined（2 个参数）。
    expect(k.playback.mock.calls[0].length).toBe(2);
    expect(k.playback).toHaveBeenCalledWith(script, undefined);
  });

  it('运行级监听退订，共享会话的长期监听保持单份且不叠加', async () => {
    const k = makeRunAllKernel();
    const { shell } = mountShell(makeScript(2), k);
    await shell.runAll();
    await shell.runAll();
    await shell.runAll();
    // One permanent subscriber follows external runs; each local run's temporary subscriber is removed.
    expect(k.listeners['step-progress']?.size ?? 0).toBe(1);
    expect(k.on?.mock.calls.filter((c: unknown[]) => c[0] === 'step-progress')).toHaveLength(4);
    expect(k.off?.mock.calls.filter((c: unknown[]) => c[0] === 'step-progress')).toHaveLength(3);
  });

  it('内核不支持 on/off（旧内核）时不崩，降级为汇总回填', async () => {
    const k = makeRunAllKernel({ streaming: false });
    expect((k as any).on).toBeUndefined();
    const { shell } = mountShell(makeScript(2), k);
    const res = await shell.runAll();
    expect(res.ok).toBe(true);
    expect(shell.getStepStatus('s1')).toBe('pass');
  });

  it('进度事件载荷缺字段/为 null 时静默忽略，不崩溃（跨 WS 边界兜底）', async () => {
    const k = makeRunAllKernel();
    const { shell } = mountShell(makeScript(1), k);
    k.playback = vi.fn(async () => {
      k.emit('step-progress', null);
      k.emit('step-progress', undefined);
      k.emit('step-progress', {});
      k.emit('step-progress', { stepId: 's0' }); // 缺 status
      k.emit('step-progress', { status: 'pass' }); // 缺 stepId
      k.emit('step-progress', { stepId: 's0', status: 'pass' }); // 合法
      return { ok: true };
    }) as any;
    const res = await shell.runAll();
    expect(res.ok).toBe(true);
    expect(shell.getStepStatus('s0')).toBe('pass');
  });

  it('步骤含 CFG children 时，高亮仍能按 id 命中嵌套子步骤（守住扁平索引优化）', async () => {
    const k = makeRunAllKernel();
    const script: Script = {
      schema: SCRIPT_SCHEMA,
      app: { name: 'Nested', version: '1.0.0' },
      steps: [
        {
          id: 'loop0',
          type: 'wait',
          source: 'manual',
          control: { kind: 'while', loopCount: 2 },
          children: [
            { id: 'inner0', type: 'click', source: 'manual', locator: { name: '内层按钮' } },
          ],
        },
      ],
    };
    const { shell } = mountShell(script, k);
    // 内核只上报内层子步骤，验证扁平索引能命中 children
    k.playback = vi.fn(async () => {
      k.emit('step-progress', { stepId: 'inner0', status: 'running' });
      k.emit('step-progress', { stepId: 'inner0', status: 'pass' });
      return { ok: true };
    }) as any;
    await shell.runAll();
    expect(shell.getStepStatus('inner0')).toBe('pass');
    expect(k.locateCalls).toEqual([]);
  });
});

describe('Import + 运行全部：禁止零反馈', () => {
  it('playback 抛错时 runAll 仍返回失败并渲染 [data-run-notice]', async () => {
    const k = makeRunAllKernel();
    k.playback = vi.fn(async () => { throw new Error('assertRunnableScript: bad if'); }) as any;
    const { shell, mount } = mountShell(makeScript(2), k);
    const res = await shell.runAll();
    expect(res.ok).toBe(false);
    expect(mount.querySelector('[data-run-notice]')?.textContent).toMatch(/运行失败|bad if/);
  });

  it('playback 返回失败但没有 failedStepId 时仍有 run-notice（不能静默）', async () => {
    const k = makeRunAllKernel();
    k.playback = vi.fn(async () => ({ ok: false })) as any;
    const { shell, mount } = mountShell(makeScript(1), k);
    const res = await shell.runAll();
    expect(res.ok).toBe(false);
    expect(mount.querySelector('[data-run-notice]')).toBeTruthy();
  });
});
