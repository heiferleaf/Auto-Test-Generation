// 步骤级编辑纯函数层（不可变、递归、CFG 树感知）。
// 为后续暴露成 MCP tool 做准备：本模块只产出新 Script/Step，不碰 src/mcp/。
// 编辑保持原稿不变。脚本入口按约定报告找不到的步骤，工作台可保留原稿。

import type { ControlKind, Script, Step } from '../types/step';

/** 唯一 id 生成：依赖 Node/浏览器全局 crypto.randomUUID（项目运行环境均已具备）。 */
function genId(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

/** 深度优先（前序）展平整棵 CFG 树，保留相对顺序。 */
export function flattenSteps(steps: Step[]): Step[] {
  const out: Step[] = [];
  const walk = (list: Step[]): void => {
    for (const s of list) {
      out.push(s);
      if (s.children) walk(s.children);
    }
  };
  walk(steps);
  return out;
}

/** 递归查找 id 对应步骤。 */
export function findStep(steps: Step[], stepId: string): Step | undefined {
  for (const s of steps) {
    if (s.id === stepId) return s;
    if (s.children) {
      const hit = findStep(s.children, stepId);
      if (hit) return hit;
    }
  }
  return undefined;
}

/** 不可变 insertStep。 */
export function insertStep(script: Script, step: Step, atIndex?: number): Script {
  const steps = [...script.steps];
  let at = atIndex ?? steps.length;
  // 支持负数：从末尾数（-1 表示插到末尾之前，即最后一步前）。
  if (at < 0) at = Math.max(0, steps.length + at);
  at = Math.min(at, steps.length);
  steps.splice(at, 0, step);
  return { ...script, steps };
}

/** Removing one outcome of an if must never change the condition for the other.
 * Keep an empty True body only when False still needs its second slot. */
export function removeFromTree(steps: Step[], stepId: string, shots?: Script['shots']): Step[] {
  const drop = (list: Step[]): Step[] => {
    const out: Step[] = [];
    for (const step of list) {
      if (!step || step.id === stepId) continue;
      const children = step.children;
      if (!children) { out.push(step); continue; }
      if (step.control?.kind === 'if' && children[0]?.id === stepId && children.length > 1) {
        const used = new Set(flattenSteps(steps).map(s => s.id));
        for (const key of Object.keys(shots ?? {})) used.add(key);
        let index = 1;
        while (used.has(`${step.id}-empty-${index}`)) index++;
        const empty: Step = {
          id: `${step.id}-empty-${index}`, type: 'repeat', source: 'manual',
          control: { kind: 'sequence', name: 'True' }, children: [],
        };
        out.push({ ...step, children: [empty, ...children.slice(1)] });
      } else {
        out.push({ ...step, children: drop(children) });
      }
    }
    return out;
  };
  return drop(steps);
}

/** Moving a step keeps its images. Deleting a subtree also retires its images. */
export function removeSubtree(script: Script, stepId: string): Script {
  const { shots } = script;
  const remaining = removeFromTree(script.steps, stepId, shots);
  if (!shots) return { ...script, steps: remaining };
  const kept = new Set(flattenSteps(remaining).map(step => step.id));
  return {
    ...script, steps: remaining,
    shots: Object.fromEntries(Object.entries(shots).filter(([id]) => kept.has(id))),
  };
}

/** 不可变 removeStep：递归删除任意深度节点。找不到抛错。 */
export function removeStep(script: Script, stepId: string): Script {
  if (!findStep(script.steps, stepId)) throw new Error(`step not found: ${stepId}`);
  return removeSubtree(script, stepId);
}

/** 不可变 updateStep：递归按 id 深合并 patch。找不到抛错。 */
export function updateStep(script: Script, stepId: string, patch: Partial<Step>): Script {
  if (!findStep(script.steps, stepId)) throw new Error(`step not found: ${stepId}`);
  const deepMerge = (target: Step): Step => {
    const merged: Step = { ...target };
    for (const [k, v] of Object.entries(patch)) {
      const key = k as keyof Step;
      const prev = (target as Record<string, unknown>)[key];
      const next = v as unknown;
      if (
        next && typeof next === 'object' && !Array.isArray(next) &&
        prev && typeof prev === 'object' && !Array.isArray(prev)
      ) {
        (merged as Record<string, unknown>)[key] = { ...(prev as object), ...(next as object) };
      } else {
        (merged as Record<string, unknown>)[key] = next;
      }
    }
    return merged;
  };
  const map = (steps: Step[]): Step[] =>
    steps.map((s) => {
      if (s.id === stepId) return deepMerge(s);
      if (s.children) return { ...s, children: map(s.children) };
      return s;
    });
  return { ...script, steps: map(script.steps) };
}

/** 不可变 moveStep：从任意深度摘除，插入顶层 steps[toIndex]。负数索引从末尾数。 */
export function moveStep(script: Script, stepId: string, toIndex: number): Script {
  const moved = findStep(script.steps, stepId);
  if (!moved) throw new Error(`step not found: ${stepId}`);
  // 先从原树（任意深度）摘除，再插到顶层目标位置。
  const without = (steps: Step[]): Step[] =>
    steps
      .filter((s) => s.id !== stepId)
      .map((s) => (s.children ? { ...s, children: without(s.children) } : s));
  const base = without(script.steps);
  let at = toIndex < 0 ? Math.max(0, base.length + toIndex) : toIndex;
  at = Math.min(at, base.length);
  base.splice(at, 0, moved);
  return { ...script, steps: base };
}

type AvailableId = (base: string, childSuffix?: string) => string;

/** Reserve the new node and any derived branch together, even within a single edit. */
function reserveIds(used: Set<string>): AvailableId {
  return (base, childSuffix) => {
    let id = base;
    let suffix = 1;
    while (used.has(id) || (childSuffix && used.has(id + childSuffix))) id = `${base}-${suffix++}`;
    used.add(id);
    if (childSuffix) used.add(id + childSuffix);
    return id;
  };
}

export function stepIdAllocator(script: Script): AvailableId {
  const used = new Set(Object.keys(script.shots ?? {}));
  for (const step of flattenSteps(script.steps)) used.add(step.id);
  return reserveIds(used);
}

/** 先核对整份选区，再由入口生成组名和标识。只复制包含选中子树的祖先。 */
export function groupSelection(
  script: Script, ids: string[], makeGroup: (picked: Step[], availableId: AvailableId) => Step | undefined,
): { script: Script; groupId: string } | 'missing' | 'branch' | 'scope' | 'id' {
  if (!ids.length) return 'missing';
  const selected = new Set(ids);
  const used = new Set(Object.keys(script.shots ?? {}));
  const picked: Step[] = [];
  const affected = new Set<Step[]>();
  let firstScope: Step | undefined;

  // 普通顺序组继承外层范围。分支、循环和带结束校验的组各自划定新的范围。
  const collect = (steps: Step[], scope?: Step, branches = false, covered = false): 'branch' | 'scope' | undefined => {
    const before = picked.length;
    for (const step of steps) {
      // 选中整组后，后代只登记标识，避免新组与它们或已有配图重名。
      used.add(step.id);
      const pick = !covered && selected.has(step.id);
      if (pick) {
        if (branches) return 'branch';
        if (picked.length && scope !== firstScope) return 'scope';
        firstScope = scope;
        picked.push(step);
      }
      if (!step.children?.length) continue;
      const boundary = branches || step.control?.kind === 'while' || step.expect;
      const conflict = collect(step.children, boundary ? step : scope, step.control?.kind === 'if', covered || pick);
      if (conflict) return conflict;
    }
    if (picked.length !== before) affected.add(steps);
  };
  const conflict = collect(script.steps);
  if (conflict) return conflict;
  if (!picked.length) return 'missing';

  const group = makeGroup(picked, reserveIds(used));
  if (!group) return 'id';
  const replace = (steps: Step[]): Step[] => {
    const out: Step[] = [];
    for (const step of steps) {
      if (selected.has(step.id)) {
        if (step === picked[0]) out.push(group);
        continue;
      }
      out.push(step.children && affected.has(step.children) ? { ...step, children: replace(step.children) } : step);
    }
    return out;
  };
  return { script: { ...script, steps: replace(script.steps) }, groupId: group.id };
}

/** 按原树前序原位编组。脚本入口的选择组同时创建空 Else，工作台可稍后添加。 */
export function wrap(script: Script, stepIds: string[], kind: ControlKind): Script {
  if (!(kind === 'sequence' || kind === 'if' || kind === 'while')) {
    throw new Error(`wrap: 不支持的 kind: ${String(kind)}`);
  }
  if (stepIds.length === 0) throw new Error('wrap: stepIds 为空');
  const result = groupSelection(script, stepIds, (picked, availableId) => {
    const id = availableId(genId('grp'));
    if (kind === 'if') {
      return {
        id, type: 'assert', source: 'manual',
        control: { kind, name: `选择组 ${picked.length}` },
        children: [
          { id: availableId(genId('then')), type: 'wait', source: 'manual', control: { kind: 'sequence' }, children: picked },
          { id: availableId(genId('else')), type: 'wait', source: 'manual', control: { kind: 'sequence' }, children: [] },
        ],
      };
    }
    const control = kind === 'while'
      ? { kind, loopCount: 1, name: `循环组 ${picked.length}` }
      : { kind, name: `顺序组 ${picked.length}` };
    return { id, type: 'wait', source: 'manual', control, children: picked };
  });
  if (result === 'missing') throw new Error(`step not found: ${stepIds.join(', ')}`);
  if (result === 'branch') throw new Error('wrap: 不能直接打包选择组的真假分支');
  if (result === 'scope') throw new Error('wrap: 不能跨分支、循环或带结束校验的组打包');
  if (result === 'id') throw new Error('wrap: 组标识已被占用');
  return result.script;
}

/** 只复制目标到根的路径，保留不能拆组的原因供工作台提示。 */
export function unpackSelection(script: Script, groupId: string): Script | 'branch' | 'empty' | 'missing' {
  const lift = (steps: Step[], parent?: Step): Step[] | 'branch' | 'empty' | 'missing' => {
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i];
      if (step.id === groupId) {
        // 选择组的两个固定位置代表真假分支。直接摊开会把动作放到另一个条件下。
        if (parent?.control?.kind === 'if') return 'branch';
        if (!step.children?.length) return 'empty';
        // 传数组给 concat，避免把大型分组展开成数万个函数参数。
        return steps.slice(0, i).concat(step.children, steps.slice(i + 1));
      }
      if (!step.children?.length) continue;
      const children = lift(step.children, step);
      if (children === 'missing') continue;
      if (typeof children === 'string') return children;
      const updated = steps.slice();
      updated[i] = { ...step, children };
      return updated;
    }
    return 'missing';
  };
  const steps = lift(script.steps);
  return typeof steps === 'string' ? steps : { ...script, steps };
}

export function tryUnwrap(script: Script, groupId: string): Script | undefined {
  const result = unpackSelection(script, groupId);
  if (result === 'missing') return undefined;
  return typeof result === 'string' ? script : result;
}

export function unwrap(script: Script, groupId: string): Script {
  const result = tryUnwrap(script, groupId);
  if (!result) throw new Error(`step not found: ${groupId}`);
  return result;
}

/** 不可变 addElse：给 if 组补 else 空分支（已有时不重复加）。找不到或非 if 抛错。 */
export function addElse(script: Script, groupId: string): Script {
  const found = findStep(script.steps, groupId);
  if (!found) throw new Error(`step not found: ${groupId}`);
  if (found.control?.kind !== 'if') throw new Error(`addElse: 非 if 组: ${groupId}`);
  if ((found.children ?? []).length >= 2) return script; // 已有 else，原样返回。
  const availableId = stepIdAllocator(script);
  const trueBranch = (found.children ?? [])[0] ?? {
    id: availableId(`${groupId}-seq`), type: 'wait' as const, source: 'manual' as const,
    control: { kind: 'sequence' as const }, children: [],
  };
  const elseBranch: Step = {
    id: availableId(`${groupId}-else`), type: 'wait', source: 'manual',
    control: { kind: 'sequence' }, children: [],
  };
  return updateStep(script, groupId, { children: [trueBranch, elseBranch] });
}

/** 不可变 removeElse：删 if 组的 else 分支。找不到或非 if 抛错。 */
export function removeElse(script: Script, groupId: string): Script {
  const found = findStep(script.steps, groupId);
  if (!found) throw new Error(`step not found: ${groupId}`);
  if (found.control?.kind !== 'if') throw new Error(`removeElse: 非 if 组: ${groupId}`);
  const kids = found.children ?? [];
  if (kids.length < 2) return script; // 没有 else，原样返回。
  return removeSubtree(script, kids[1].id);
}

/** 不可变 clearSteps：清空 steps，保留 app/schema 等元信息。 */
export function clearSteps(script: Script): Script {
  return { ...script, steps: [] };
}
