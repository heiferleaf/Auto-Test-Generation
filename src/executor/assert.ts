// 断言引擎（M1.5）：执行单条断言，返回是否通过。
// 设计依据：docs/design/design.md §6；错误需带明确信息，不静默通过（§8-5）。
// OCP 重构（M1.5）：以策略注册表取代 switch，新增断言 kind 只需追加一项。
// 同时偿还 M1 占位债：visible/titleIs/urlMatches/expr 真实判定，消除"假绿"。

import { stepTargetVerifier } from '../session/run-context';
import { beforeRead, delay } from '../util/observation';
import type { CdpAdapter, VisualCapable } from '../cdp/contracts';
import type { Assertion, AssertionKind, Locator } from '../types/step';
import { judgeOf, UnavailableVisionResult, type AssertionContext as JudgeContext, type VisionJudgeResult } from '../vision/judge';
import { createOpenAICompatibleJudge } from '../vision/openai-compatible';
import { textConditionResult } from '../cdp/text-observation';
import { textConditionSource } from '../cdp/dom-query';
import { screenshotMatches } from './screenshot-assertion';

export class AssertionError extends Error {
  constructor(
    public readonly stepId: string | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'AssertionError';
  }
}

/** 断言结果：passed 为是否通过，reason 为人可读依据（失败时给上层展示）。 */
export type AssertionOutcome = { passed: boolean; reason?: string };

// Polling needs evidence from the last observation. Re-reading after the deadline can report
// another state, and timeoutMs=0 permits only one observation. Direct MCP results stay unchanged.
type AssertionContext = JudgeContext & { describeMismatch?: boolean };
const preview = (s: string): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? flat.slice(0, 160) + '…' : flat || '(空)';
};
// A damaged response is not evidence of absence. Executing an else branch could also write data.
async function queryElement(adapter: CdpAdapter, locator: Locator) {
  const hit = await adapter.query(locator);
  if (adapter.completeElementQuery && hit !== null &&
      (!hit || typeof hit !== 'object' || !('visible' in hit) || typeof hit.visible !== 'boolean')) {
    throw new Error('元素查询响应无效，无法判断是否存在或可见');
  }
  return hit;
}

function observed(passed: boolean, ctx: AssertionContext | null | undefined, explain: () => string): AssertionOutcome {
  return !passed && ctx?.describeMismatch ? { passed, reason: explain() } : { passed };
}

/**
 * 断言策略签名。第三参 ctx 是**可选**的宿主注入位（visionPrompt 需要判定函数）。
 *
 * 为什么加在末尾且可选：现有 handler 与全部调用点（executor / waitUntil / 测试）
 * 都只传两个参数，加必填参数会破坏向后兼容；可选参数让旧策略零改动。
 * ctx 整体可能为 null（跨 WS/JSON 边界 undefined→null），实现内必须 ?? {} 兜底。
 */
export type AssertionHandler = (
  adapter: CdpAdapter,
  assertion: Assertion,
  ctx?: AssertionContext | null,
) => Promise<AssertionOutcome>;

const noLoc = (loc: Locator | undefined): Locator => {
  if (!loc) throw new Error('该断言缺少 locator');
  return loc;
};

// Legacy semantic snapshots must satisfy every provided field; CSS/XPath need real DOM evidence.
const nodeMatches = (
  n: { role?: string; name?: string; text?: string; tag?: string; testId?: string },
  loc: Locator,
): boolean => {
  if (loc.role !== undefined && loc.role !== n.role) return false;
  if (loc.name !== undefined && loc.name !== n.name) return false;
  if (loc.testId !== undefined && loc.testId !== n.testId) return false;
  // Legacy snapshots do not contain CSS/XPath resolution evidence; never infer a hit from a tag.
  if (loc.css !== undefined || loc.xpath !== undefined) return false;
  if (loc.text !== undefined) {
    const t = loc.textExact ? n.text === loc.text : (n.text ?? '').includes(loc.text);
    if (!t) return false;
  }
  return true;
};

const asString = (v: unknown, fallback = ''): string => (v == null ? fallback : String(v));

/** 断言 kind → 判定策略的注册表。扩展新断言只需在此追加一项。 */
export const assertionHandlers: Record<AssertionKind, AssertionHandler> = {
  textContains: async (adapter, assertion, ctx) => {
    const a = assertion ?? {};
    const loc = a.locator;
    const hasLoc = !!(loc && (loc.role || loc.name || loc.text || loc.testId || loc.css || loc.xpath));
    const check = (text: unknown) => observed(typeof text === 'string' && text.includes(a.value ?? ''), ctx, () => {
      const label = hasLoc ? '指定元素文本' : '整页文本';
      return typeof text === 'string' ? label + '为「' + preview(text) + '」' : '取不到' + label;
    });
    const result = await adapter.eval(textConditionSource(a.value ?? '', hasLoc ? loc : undefined));
    if (adapter.readText || (result && typeof result === 'object' && ('readError' in result || 'matchesText' in result))) {
      const reading = textConditionResult(result);
      if (reading.matchesText) return { passed: true };
      return observed(false, ctx, () => {
        if ('input' in reading) return '指定编辑区的输入未匹配';
        if (reading.sample === null) return '未找到指定的可见区域';
        return (hasLoc ? '指定元素文本' : '整页文本') + '未匹配，当前为「' + (reading.sample || '(空)') + '」';
      });
    }
    if (hasLoc) {
      // Older adapters may implement element queries without evaluating renderer expressions.
      beforeRead();
      const hit = await adapter.query(loc!);
      if (hit && typeof hit === 'object' && 'text' in hit && typeof hit.text === 'string') {
        return check('visible' in hit && hit.visible === false ? null : hit.text);
      }
    } else if (typeof result === 'string') return check(result);
    // Older adapters may expose only semantic snapshots. This fallback cannot prove CSS/XPath hits.
    beforeRead();
    const nodes = await adapter.snapshot();
    const value = a.value ?? '';
    // A snapshot can attest to the text of one node, but not to the visual order between nodes.
    const passed = nodes.some(node =>
      node.visible !== false &&
      (!hasLoc || nodeMatches(node, loc!)) &&
      typeof node.text === 'string' && node.text.includes(value)
    );
    if (passed) return { passed };
    // A legacy pageText(selector) can scope a CSS-only locator. Never widen a mixed or
    // semantic locator to the whole page when the adapter cannot express that restriction.
    const cssOnly = loc?.css && !loc.name && !loc.role && !loc.testId && !loc.xpath && !loc.text;
    if ((!hasLoc || cssOnly) && typeof adapter.pageText === 'function') {
      beforeRead();
      return check(await adapter.pageText(loc?.css).catch(() => null));
    }
    return observed(false, ctx, () => '快照中未找到匹配的可见正文');
  },

  exists: async (adapter, assertion, ctx) => {
    const loc = noLoc(assertion.locator);
    const exists = adapter.checkElement ? await adapter.checkElement('exists', loc) : (await queryElement(adapter, loc)) != null;
    return observed(exists, ctx, () => '未找到节点（locator=' + JSON.stringify(assertion.locator) + '）');
  },

  // Prefer serialized current DOM visibility; semantic-only adapters retain a snapshot fallback.
  visible: async (adapter, assertion, ctx) => {
    const loc = noLoc(assertion.locator);
    if (adapter.checkElement) return observed(await adapter.checkElement('visible', loc), ctx, () => '未找到可见节点');
    const hit = await queryElement(adapter, loc);
    if (adapter.completeElementQuery && hit === null) return observed(false, ctx, () => '未找到节点');
    if (hit && typeof hit === 'object' && typeof (hit as { visible?: unknown }).visible === 'boolean') {
      return observed((hit as { visible: boolean }).visible, ctx, () => '节点存在但不可见');
    }
    beforeRead();
    const nodes = await adapter.snapshot();
    const matched = nodes.filter((n) => nodeMatches(n, loc));
    return observed(matched.some((n) => n.visible === true), ctx,
      () => matched.length ? '节点存在但不可见' : '未找到节点');
  },

  titleIs: async (adapter, assertion, ctx) => {
    const title = asString(await adapter.eval('document.title'));
    return observed(title === (assertion.value ?? ''), ctx, () => '当前标题为「' + preview(title) + '」');
  },

  urlMatches: async (adapter, assertion, ctx) => {
    const href = asString(await adapter.eval('location.href'));
    const pattern = assertion.value ?? '';
    // 支持正则（/.../ 或 /.../i）或普通包含比对。
    const reMatch = pattern.match(/^\/(.+)\/([a-z]*)$/);
    const passed = reMatch ? new RegExp(reMatch[1], reMatch[2]).test(href) : href.includes(pattern);
    return observed(passed, ctx, () => '当前 URL 为「' + preview(href) + '」');
  },

  expr: async (adapter, assertion, ctx) => {
    if (!adapter.readExpression) throw new Error('当前适配器不支持只读表达式，未执行条件');
    const result = await adapter.readExpression(assertion.value ?? 'false');
    if (typeof result !== 'boolean') throw new Error('读取只读表达式时返回了无效结果');
    return observed(result, ctx, () => '表达式求值不为真：' + preview(assertion.value ?? ''));
  },

  // 视觉断言：元素整体位于视口内且可见（M2 §3.2/§3.3）。
  // 依赖 VisualCapable.locateVisual；非可视化 adapter 抛明确错误（ISP 兼容）。
  elementVisibleInViewport: async (adapter, assertion) => {
    const visual = adapter as Partial<VisualCapable>;
    if (typeof visual.locateVisual !== 'function') {
      throw new Error('当前适配器不支持可视化定位（需 VisualCapable）');
    }
    if (!assertion.locator) throw new Error('elementVisibleInViewport 缺少 locator');
    const box = await visual.locateVisual(assertion.locator);
    return { passed: box.visible && box.inViewport };
  },

  // Compare decoded dimensions/pixels against an explicitly prepared, read-only baseline.
  screenshotMatches,

  // 截图 + 提示词断言（模型视觉判定）：screenshotMatches 的"多模态增强"版。
  // 形制照 screenshotMatches：先拿截图，再交给判定者；判定者由宿主注入，
  // 内核不绑定任何供应商（需求「以后的插件」原话要求）。
  visionPrompt: async (adapter, assertion, ctx) => {
    const a = assertion ?? {};
    const prompt = (a.value ?? '').trim();

    // 空提示词：调模型也问不出东西，直接失败并说明，别浪费一次调用。
    if (!prompt) {
      return new UnavailableVisionResult('visionPrompt 缺少提示词（Assertion.value 为空）');
    }

    const visual = adapter as Partial<VisualCapable>;
    if (typeof visual.screenshot !== 'function') {
      return new UnavailableVisionResult('当前适配器不支持截图（需 VisualCapable）');
    }

    const buf = await visual.screenshot(
      a.locator ? { element: a.locator } : {},
    );
    if (!buf || buf.length === 0) {
      return new UnavailableVisionResult('截图为空，无法做视觉判定');
    }

    // 判定函数优先级：宿主注入 > 按环境变量/本地配置构造的默认实现。
    // 注入优先是为了让宿主能塞自己的网关或 mock，内核不写死供应商。
    beforeRead();
    const judge = judgeOf(ctx) ?? createOpenAICompatibleJudge();

    let result: VisionJudgeResult;
    try {
      result = await judge.judge({ prompt, image: buf });
    } catch (err) {
      return new UnavailableVisionResult(`visionPrompt 调用失败：${err instanceof Error ? err.message : String(err)}`);
    }

    if (result instanceof UnavailableVisionResult) return result;
    if (typeof result?.passed !== 'boolean') return new UnavailableVisionResult('visionPrompt 缺少布尔判定结果');
    const r = result;
    if (r.passed === true) {
      return { passed: true, reason: r.reason };
    }
    return {
      passed: false,
      reason: r.reason ? `visionPrompt 判定不成立：${r.reason}` : 'visionPrompt 判定不成立',
    };
  },
};

/**
 * 执行单条断言，返回是否通过。未知 kind 抛出含 /kind/i 的错误。
 * @param ctx 可选宿主注入上下文（如视觉判定函数）；不传时行为与扩展前一致。
 */
export async function runAssertion(
  adapter: CdpAdapter,
  assertion: Assertion,
  ctx?: AssertionContext | null,
): Promise<AssertionOutcome> {
  const a = assertion ?? ({} as Assertion);
  const handler = assertionHandlers[a.kind];
  if (!handler) {
    throw new Error(`未知断言 kind: ${a.kind}`);
  }
  const waitMs = a.waitMs ?? 0;
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new Error('断言 waitMs 必须是非负有限数值');
  if (waitMs > 0) await delay(waitMs, beforeRead());
  beforeRead();
  const outcome = await handler(adapter, a, ctx ?? null);
  beforeRead();
  // Both a successful reply and a false branch must belong to the original record.
  const verifyTarget = stepTargetVerifier(adapter);
  if (verifyTarget) await verifyTarget();
  return outcome;
}

/** Only an actual observation can choose a branch or terminate a conditional loop. */
export async function runControlCondition(adapter: CdpAdapter, assertion: Assertion, ctx?: JudgeContext | null): Promise<AssertionOutcome> {
  const outcome = await runAssertion(adapter, assertion, ctx);
  if (outcome instanceof UnavailableVisionResult) throw new Error(outcome.reason);
  return outcome;
}
