import { expect } from 'vitest';

// Shared refusal checks apply before any change reaches the draft.
export const fault = /(?:Type|Eval|Range|Reference|Syntax)Error|protocol error|timed?[\s_-]*(?:out|limit)|超时|断连|连接失败/i;
export const dispatched = /(?:已经?|可能)(?:发出|发送|派发|写入|提交|触发)|(?:输入后|写入后|结果|回执).{0,12}(?:不符|未确认|无法确认|未知|不确定)|dispatched|unconfirmed|uncertain/i;
export const cancelled = /取消|阻止|拒绝|拦截|cancel|prevented|rejected|veto/i;
export const targetChanged = /(?:焦点|目标|对象|定位|匹配|名称|身份|控件|元素|编辑区|输入框).{0,18}(?:失效|不符|不一致|不匹配|不再|丢失|转移|移走|移至|移到|转到|切换|移除|删除|脱离|替换|已变|变化|变更|改变|冲突|不存在|失去|离开|未找到)|(?:失去|丢失|转移|离开).{0,6}焦点|(?:未找到|找不到|无法定位|无匹配).{0,10}(?:目标|对象|控件|元素)|(?:target|focus|identity|locator).{0,16}(?:lost|changed|moved|shifted|replaced|removed|mismatch|detached)|lost focus/i;
export const capacity = /maxlength|长度限制|长度上限|过长|超长|无法容纳|超出.{0,10}(?:长度|字符|上限)|超过.{0,10}(?:长度|字符|上限)|(?:长度|字符).{0,8}(?:超出|超过|超限)|too long|(?:length|character) limit/i;

// Only the first line describes the failed action. Wrapper text and stack frames
// can contain unrelated advice, including words copied from the draft.
export function hasUnconfirmedWarning(message = ''): boolean {
  const reason = message.split(/\r?\n/, 1)[0].replace(/^.*\bFILL\s*[:：]\s*/i, '');
  if (fault.test(reason)) return false;
  const unknown = /(?:未|无法|未能|不能)确认|不确定|未知|unconfirmed|uncertain/i;
  const outcome = /结果|回执|状态|写入|输入|内容|outcome|result/i;
  const repeat = /重试|重发|重新发送|重复(?:提交|执行|写入|发送)|retry|resend/i;
  const prohibited = /禁止|严禁|请勿|不要|不[会得能可应再]|不自动|do not|will not|never/i;
  let uncertain = false, blocked = false;
  for (const part of reason.split(/[，。；,;!?！？]|但是?/)) {
    const inconclusive = outcome.test(part) && unknown.test(part);
    uncertain ||= inconclusive;
    // A possible success explains the warning. A definite success contradicts it.
    if (/成功|已确认|succeeded/i.test(part) && !inconclusive && !/可能|may have/i.test(part)) return false;
    if (!repeat.test(part)) continue;
    if (prohibited.test(part)) blocked = true;
    else if (/建议|请|可以?|允许|将自动|should|please|may|can/i.test(part)) return false;
  }
  return blocked && uncertain;
}

export function expectUnconfirmed(message = '') {
  expect(hasUnconfirmedWarning(message), message).toBe(true);
}
