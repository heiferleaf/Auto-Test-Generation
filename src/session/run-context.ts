import { AsyncLocalStorage } from 'node:async_hooks';
import type { FrameTarget, StepTarget } from '../types/step';
import { acquireActivity } from './activity';

/** Concrete adapters provide actual target references; none of these references crosses JSON. */
type RunTargets = {
  defaultTarget(): object;
  resolveTarget(id: string): object;
  resolveFrame?(ref: FrameTarget): Promise<object>;
  releaseFrames?(): void;
  validate(): void;
  validateTimerTarget(id: string): Promise<void>;
};
type RootRun = { owner: object; targets?: RunTargets; active: boolean };
type StepResources = { release?: () => Promise<void> };
type Operation = { root: RootRun; target?: object; step?: StepResources; verifyTarget?: () => Promise<void> };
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

/** CLI, executor and the shared session borrow the same root lease through their internal call chain. */
export async function withRootRun<T>(owner: object, run: () => Promise<T>): Promise<T> {
  if (insideRootRun(owner)) return run();
  const release = acquireActivity(owner, 'running');
  let root: RootRun | undefined;
  try {
    const capture = providers.get(owner);
    root = { owner, targets: capture ? await capture() : undefined, active: true };
    return await operations.run({ root }, run);
  } finally {
    if (root) root.active = false;
    try { root?.targets?.releaseFrames?.(); } finally { release(); }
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
  finally { await step.release?.(); }
}

/** Only the owning adapter supplies and reads its local resources. No handles cross the bridge. */
export function currentStepResources<T extends StepResources>(owner: object): Partial<T> | undefined {
  return operationOf(owner)?.step as Partial<T> | undefined;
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
