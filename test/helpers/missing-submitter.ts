// “提交按钮未响应”表示控件存在，不能解释为什么这次根本没有可录制的提交动作。
const missingSubmitControl = [
  /(?:没有|无|缺少|缺失|不存在|找不到|(?:未能?|无法)(?:发现|找到|识别到?|检测到|确定))(?:可(?:以)?|能(?:够)?)?(?:被)?(?:识别|记录|录制|复现|回放)?的?提交(?:按钮|控件|者)/,
  /提交(?:按钮|控件|者)(?:不存在|缺失|未找到|为空|无法识别|不可识别)/,
  /提交(?:没有|未|无法)关联到?(?:可(?:以)?(?:识别|记录|录制|复现|回放)的?)?(?:提交)?(?:按钮|控件)/,
  /(?:\bno|without|missing) (?:recordable )?submit(?:ter| button| control)\b|submit(?:ter| button| control) (?:is )?(?:missing|absent|not found)/i,
];

export function reportsMissingSubmitter(message: string): boolean {
  return /录制(?:不完整|未完成|不全)|未收齐|未完整录制|RECORDING[_ ]INCOMPLETE/i.test(message)
    && missingSubmitControl.some(pattern => pattern.test(message));
}
