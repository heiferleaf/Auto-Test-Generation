import { AsyncLocalStorage } from 'node:async_hooks';
import type { VisualRect } from '../cdp/contracts';
import type { FrameTarget, Script, StepTarget } from '../types/step';
import { validateRunnableScript } from '../script/validate';
import { acquireActivity, assertIdle } from './activity';

/** Concrete adapters provide actual target references; none of these references crosses JSON. */
type RunTargets = {
  connection?: object;
  defaultTarget(): object;
  resolveTarget(id: string): object;
  resolveFrame?(ref: FrameTarget): Promise<object>;
  releaseFrames?(): void;
  validate(): void;
  validateTimerTarget(id: string): Promise<void>;
};
type RootRun = { owner: object; targets?: RunTargets; active: boolean; refused?: StepResources };
type StepResources = {
  target?: object;
  readRefusalRect?: (signal: AbortSignal) => Promise<VisualRect | undefined>;
  release?: () => Promise<void>;
};
type Operation = {
  root: RootRun;
  target?: object;
  step?: StepResources;
  verifyTarget?: () => Promise<void>;
  handoff?: { script: Script; fromStepId?: string };
};
type CaptureTargets = () => Promise<RunTargets>;
const providers = new WeakMap<object, CaptureTargets>();
const operations = new AsyncLocalStorage<Operation>();

/** Register once; capture the connection and target index only when a run actually starts. */
export function registerRunTargets(owner: object, capture: CaptureTargets): void {
  providers.set(owner, capture);
}

export function insideRootRun(owner: object): boolean {
  const operation = operations.getStore();
  return operation?.root.owner === owner && operation.root.active;
}

/** An adapter may prepare asynchronously, then pass the same script to one execution layer. */
export async function delegateRun<T>(script: Script, fromStepId: string | undefined, call: () => Promise<T>): Promise<T> {
  const parent = operations.getStore();
  if (!parent?.root.active) throw new Error('内部回放缺少运行上下文');
  const child: Operation = { ...parent, handoff: { script, fromStepId } };
  try { return await operations.run(child, call); }
  finally { child.handoff = undefined; }
}

/** An adapter that reports its own progress is already executing the script.
 * Listeners still need its target context for screenshots, never its right to start a run. */
export function beginRunProgress(owner: object): void {
  const current = operations.getStore();
  if (current?.root.owner === owner) current.handoff = undefined;
}

export async function enterScript<T>(
  owner: object, script: Script, fromStepId: string | undefined, run: () => Promise<T>,
  connect?: () => Promise<void>,
): Promise<T> {
  const current = operations.getStore();
  const delegated = current?.root.active && current.root.owner === owner && current.handoff
    && current.handoff.script === script && current.handoff.fromStepId === fromStepId;
  if (delegated) current.handoff = undefined;
  else assertIdle(owner);
  // The caller can change its draft during connect. Validate before connecting at an
  // external entry and again at the executor, after all asynchronous preparation.
  if (!delegated || !connect) validateRunnableScript(script, fromStepId);
  if (connect) await connect();
  return delegated ? run() : withRootRun(owner, run);
}

/** A new root always acquires its own activity, even inside an observer callback. */
export async function withRootRun<T>(owner: object, run: () => Promise<T>): Promise<T> {
  const release = acquireActivity(owner, 'running');
  let root: RootRun | undefined;
  try {
    const capture = providers.get(owner);
    root = { owner, targets: capture ? await capture() : undefined, active: true };
    return await operations.run({ root }, run);
  } finally {
    if (root) root.active = false;
    try { await root?.refused?.release?.(); }
    finally {
      try { root?.targets?.releaseFrames?.(); } finally { release(); }
    }
  }
}

function operationOf(owner: object): Operation | undefined {
  const operation = operations.getStore();
  if (operation?.root.owner !== owner) return undefined;
  if (!operation.root.active) throw new Error('RUN_CONTEXT_EXPIRED: 运行已经结束，不能继续操作旧界面');
  return operation;
}

/** A preview and its action bind their targets separately, but belong to the same leaf attempt. */
export async function withStepAttempt<T>(owner: object, run: () => Promise<T>): Promise<T> {
  const operation = operationOf(owner);
  if (!operation?.root.targets) return run();
  const step: StepResources = {};
  try { return await operations.run({ ...operation, step }, run); }
  catch (error) {
    // Keep only the refused command until the owner has captured its failure.
    if (step.readRefusalRect && !operation.root.refused) operation.root.refused = step;
    throw error;
  } finally {
    if (operation.root.refused !== step) await step.release?.();
  }
}

/** Only the owning adapter supplies and reads its local resources. No handles cross the bridge. */
export function currentStepResources<T extends StepResources>(owner: object): Partial<T> | undefined {
  const current = operationOf(owner);
  if (current?.step) current.step.target ??= current.target;
  return current?.step as Partial<T> | undefined;
}

/** Do not combine evidence from a previous page with a fresh screenshot. */
export async function readRefusalRect(owner: object): Promise<VisualRect | undefined> {
  const current = operationOf(owner);
  const refused = current?.root.refused;
  if (!current?.target || refused?.target !== current.target || !refused.readRefusalRect) return;
  const read = refused.readRefusalRect;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sample = async () => {
    await current.verifyTarget?.();
    controller.signal.throwIfAborted();
    return read(controller.signal);
  };
  try {
    const deadline = new Promise<undefined>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(undefined); }, 1500);
    });
    return await Promise.race([sample(), deadline]);
  } catch { return undefined; }
  finally { clearTimeout(timer); }
}

/** A fresh scope per leaf/condition prevents explicit targets from leaking into subsequent steps. */
export async function withStepTarget<T>(
  owner: object, id: StepTarget | undefined, needsRenderer: boolean, run: () => Promise<T>,
): Promise<T> {
  const operation = operationOf(owner);
  const targets = operation?.root.targets;
  // Object bindings must never become an implicit click on an older adapter's current page.
  if (typeof id === 'object') {
    if (!operation || !targets?.resolveFrame) throw new Error('当前适配器不能按业务标识定位同源子页');
    targets.validate();
    const resolve = targets.resolveFrame;
    const binding = { ...id };
    const target = await resolve(binding);
    targets.validate();
    const verifyTarget = async () => {
      targets.validate();
      if (await resolve(binding) !== target) throw new Error('详情页已变化，停止本次操作');
      targets.validate();
    };
    return operations.run({ ...operation, target, verifyTarget }, run);
  }
  // Alternative adapters keep their existing behavior; physical binding belongs to their implementation.
  if (!operation || !targets) return run();
  if (needsRenderer || id !== undefined) targets.validate();
  const target = id !== undefined ? targets.resolveTarget(id) : needsRenderer ? targets.defaultTarget() : undefined;
  // A pure timer performs no renderer access that could otherwise reject a retired frame.
  if (!needsRenderer && id !== undefined) {
    await targets.validateTimerTarget(id);
    targets.validate();
  }
  return operations.run({ ...operation, target, verifyTarget: undefined }, run);
}

/** Hover, focus or an asynchronous reply can change the record without replacing its controls. */
export function stepTargetVerifier(owner: object): (() => Promise<void>) | undefined {
  return operationOf(owner)?.verifyTarget;
}

/** Reconnecting creates a new transport. Replies from the old one cannot reserve its slots. */
export function runConnection(owner: object): object {
  return operationOf(owner)?.root.targets?.connection ?? owner;
}

/** Adapter methods read this request's reference instead of the observation cursor. */
export function currentRunTarget<T extends object>(owner: object): T | undefined {
  const operation = operationOf(owner);
  if (!operation?.root.targets) return undefined;
  operation.root.targets.validate();
  if (!operation.target) throw new Error('RUN_NO_RENDERER_SCOPE: 此操作没有绑定软件界面');
  return operation.target as T;
}

/** Explicit selection within a run is local; observation outside a run retains its original cursor. */
export function selectRunTarget(owner: object, id: string): boolean {
  const operation = operationOf(owner);
  if (!operation?.root.targets) return false;
  operation.root.targets.validate();
  operation.target = operation.root.targets.resolveTarget(id);
  return true;
}
