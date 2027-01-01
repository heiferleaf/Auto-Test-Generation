import { expect } from 'vitest';
import { stepFailureDetail } from './step-failure';
import { dispatched } from './textarea-outcome';

export type ActionResult = { ok: boolean; failedStepId?: string; error?: string };

/** 调用方另查实际动作次数。这里核对失败步骤及其拒绝原因。 */
export function expectTargetRefusal(refused: ActionResult, stepId: string) {
  expect(refused).toMatchObject({ ok: false, failedStepId: stepId });
  const reason = stepFailureDetail(refused.error, stepId) ?? '';
  // 只移除明确的未派发说明，保留同一响应中可能另有的派发或结果未确认警告。
  expect(reason.replace(/\b(?:not|never)\s+dispatched\b|未派发/gi, '')).not.toMatch(dispatched);
  expect(reason).not.toMatch(/(?:无法|未能|不能|未)确认.{0,6}结果|(?:可能|已经?)(?:已)?(?:按下|点击|执行|生效|完成)|(?:结果|回执).{0,8}(?:丢失|不明)|may have|outcome unknown/i);
  expect(reason).not.toMatch(/(?:Type|Eval|Range|Reference|Syntax)Error|protocol error|ECONN|EPIPE|disconnected|断连|掉线|断开/i);
  expect(reason).not.toMatch(/(?:连接|传输|通信|协议|请求|RPC|socket|transport|connection).{0,10}(?:失败|错误|超时|关闭|中断|timed?[\s_-]*out|closed|failed|error|lost)/i);
  // 定位等待结束时可能同时报告超时和缺失原因。单独超时不能证明拒绝了错误对象。
  const control = /元素|控件|按钮|输入框|候选|目标|对象|定位|选择器|身份|标题|用途|名称|匹配项|target|element|locator|selector/i;
  const missing = /未找到|找不到|不存在|消失|[移删]除|丢失|替换|失效|冲突|未命中|无可见|(?:无法|未)定位|定位失败|(?:无|未|不|没有|不再)匹配|匹配.{0,8}(?<!\d)0\s*个|改变|变化|变更|已变|不一致|不符|missing|not found|mismatch|no match|changed|detached|removed|replaced|lost/i;
  // “名称未发生变化”不能证明目标失效。同一句中仍可另有真实冲突。
  const negated = /(?:未|没(?:有)?|无|不曾|并非)(?:发生过?|出现|被|有|任何|明显){0,3}(?:变化|改变|变更|替换|[移删]除|消失|丢失|失效|冲突|不一致|不符)|\b(?:unchanged|(?:not|never|no)\s+(?:been\s+)?(?:changed|removed|replaced|detached|lost|missing|mismatch))\b/gi;
  const causes = reason.replace(negated, '').split(/[，。；,;\n]/);
  expect(causes.some(part => !/焦点|focus/i.test(part) && control.test(part) && missing.test(part)), reason).toBe(true);
}
