# 可见编辑器的区域、等待与高亮

本批修复真实VSCode暴露的零宽EditContext宿主：输入已正确执行，但对应可见编辑区没有步骤框，元素可见/视口断言也错误地失败。沿用现有Script/MCP/WS及类型字段，不更改已验收的73a输入实现。

## 正常执行时序

1. 按现有locator规则解析实际元素。普通非零元素保持原矩形；不把普通段落、按钮内文字或输入框扩大成祖先区域。
2. 零宽且具有原生EditContext的宿主，只有唯一实际匹配、同DOM/Shadow树的最近role=code祖先可见且有真实尺寸时，采用该编辑区域的视觉矩形。多个不同宿主不能凭同名、同owner或同矩形合并；找不到可信区域保持不可用。
3. 原host的role/name/text/tag/testId不变，不借owner文字或EC缓冲冒充应用模型。观察不聚焦、不选取、不派发输入；可见性与可编辑性分离，readonly/disabled仍可见，但fill继续拒绝。
4. query.rect/visible、locateVisual和截图绘框共享同一只读视觉规则；视口断言按整个视觉区计算，部分在视口内不算整体可见。截图框沿用现有绘制、截图及清理流程，导出和离线查看保留PNG本身。

仅新增EC投影要求唯一宿主，不全局改变其它query基数；hidden/inert/aria-hidden及实际隐藏的composed祖先不能被外层可见区域掩盖。跨Shadow外层只检查限制，不到外树寻找owner。同一大code多个EC的代理/独立编辑器关系不凭数量猜测，本批不声称支持所有此类结构。

## 实施与测试先行

最小边界：新增私有只读renderer helper，修改 `src/cdp/dom-query.ts` 和 `src/recorder/inject.ts`；不改 `src/cdp/targets.ts`、公共接口或旧测试。独立测试先保留66项首红、DPR仿真问题及启动级DPR2复核，永久68项覆盖正反例、文本来源、普通对象兼容、无输入副作用和真实PNG/DPR。输入的50项独立反例继续保留。

技术交付须通过类型检查、相关原生反例、必要回归及未参与实施者的代码review；真实Code视觉效果、步骤查看和编辑手感给用户明确操作清单，状态标为待用户验收。用户反馈中的可复现问题再补回归。

本批不增加截图期间owner替换的短期身份交接、Node capture能力、额外WS方法或历史图证书；这些原有时间一致性限制继续登记，不把当前观察称为先前动作同DOM对象的严格证明。独立分析原文在 `test/reports/editcontext-visual-owner-design-20261106/`，其中B2/B3扩展不作为本批开发门槛。默认操作归属及跨启动绑定另行处理。
