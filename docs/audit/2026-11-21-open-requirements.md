# 已知问题与回归范围

## 如何判断功能是否覆盖

以[需求场景](../requirements/requirements.md)为准。每个软件分别核对界面入口、业务动作、脚本组、执行回执和应用内状态。只有入口、截图或一次成功回执时，不推断其余路径已验证。应用版本、权限和前置数据变化后须重新验证。

| 场景 | 可复现入口 | 仍需核实 |
|---|---|---|
| S1 功能分析、成稿、维护 | [操作指南](../../.agents/skills/electron-cdp-test/SKILL.md)、[版本化样品室](../../test/fixtures/versioned-sample-room/README.md)、[维护稿](../../examples/workbuddy.script.json) | 同一能力的直接界面操作和委托内置助手分别取证。复核跨会话目标与中途新建、替换的内嵌页面。[文件选择](../../test/select-file-live.test.ts)已覆盖原生文件输入控件。仅系统选择窗口、目录和手工录制仍未覆盖，具体软件的上传结果需单独确认。 |
| S2 稳定功能回归 | [执行记录](../../test/mcp-execution-progress-receipt.test.ts)、[执行契约](../../test/replay-contract.test.ts) | 进度表只记录每步最后状态。重复写入要核对软件回执和实际次数，丢失响应时先观察结果。 |
| S3 展示和编辑 | [应用入口交互](../../test/ui-core-e2e.test.ts)、[步骤摘要](../../test/workbench-step-summaries.test.ts) | 选中步骤核对真实截图、对象位置、失败现场。手动修改、插入和调整后重跑与导出，用户体验待验收。 |
| S4 人工录制 | [录制回放](../../test/independent-record-replay.test.ts)、[实际客户端准备](../../test/fixtures/workbuddy-expected.md) | 核对录制的对象、动作、业务效果以及停止、导出和重放的一致性。 |

## 当前版本的复核入口

| 场景 | 已核对的结果 | 仍待确认 |
|---|---|---|
| S1 文件交接 | [受控 Chrome 和 Electron](../../test/select-file-live.test.ts) 使用独立样例，核对文件顺序、内容、移除、无效文件时零提交及提交后的失败。 | 目标应用的附件业务结果还需在应用内确认。对话生成文件、直接上传和分享分别记录。 |
| S2 选择与循环 | [同名下拉框](../../test/independent-select-identity.test.ts)检查选中值与事件次数。[队列](../../test/conditional-loop-mcp.test.ts)逐轮判断，核对已处理数量和空队列重跑。 | 末次步骤状态不等同于每轮完整历史。 |
| S2 元素断言 | [Chrome 页面与 Frame](../../test/independent-element-image-scope.test.ts) 和 [Electron 内嵌页](../../test/scoped-exact-click.electron.test.ts) 对比裁剪像素、拒绝冲突线索。 | 同名隐藏副本仍可能导致普通步骤的整页配图缺框，需与元素裁剪区分。 |
| S3 工作台 | [真实工作台入口和本地 WebSocket](../../test/independent-step-evidence-scope.test.ts) 核对编辑、删除、首步失败和再次导出。[特殊步骤名](../../test/independent-shot-map-keys.test.ts)核对新客户端回读。 | 未验证超大图片稿或可选版本插件。使用感受待用户验收。 |
| S4 人工录制 | [录制时序](../../test/recording-history-contract.test.ts)核对重复事件与停录历史。 | 手工录制文件选择后续补齐。 |

## 原始审计和追加问题

下表保留 2026 年 11 月 6 日的历史结论。最初 33 项与后续 10 项合计 34 项有针对性修复、9 项只解决了部分场景。历史状态不计入当前版本的验收。表中用例为复查入口，依赖真实环境的用例要按文件内的开关运行。运行截图、本地会话和调试归档不随代码发布。

| 编号 | 问题 | 当时状态 | 处理措施 | 复查入口 |
|---|---|---|---|---|
| A01 | 带 expect 的动作被整步跳过 | 已修复 | 先派发一次动作，再检查 expect。断言轮询不重新提交动作。 | [replay-contract](../../test/replay-contract.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A02 | 选择组条件未切换到组的 target | 已修复 | 在选择组指定的 target 上判断条件，再进入正确分支。 | [replay-contract](../../test/replay-contract.test.ts) |
| A03 | 新增空 Else 分支会作为 wait 执行并报错 | 已修复 | 统一执行器、编辑器和 CFG 的容器判定。空 Else/顺序组执行零次动作。 | [replay-contract](../../test/replay-contract.test.ts) |
| A04 | CSS 定位的可见断言会误报失败 | 已修复 | 通过当前 DOM 真正解析 CSS，读取命中元素的可见状态。 | [dom-condition-contract](../../test/dom-condition-contract.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A05 | XPath 目标不存在仍可断言可见 | 已修复 | 真正解析 XPath。未命中必须返回不存在，不能借其他可见元素通过。 | [dom-condition-contract](../../test/dom-condition-contract.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A06 | Assertion.waitMs 被静默忽略 | 已修复 | 消费 waitMs，等待完成后再读取断言状态。 | [replay-contract](../../test/replay-contract.test.ts) |
| A07 | 导入可接受缺关键字段和重复 id，CLI 另绕过校验 | 已修复 | 导入、CLI、WS、执行器共用结构校验和整树运行预检。执行前拒绝重复 id、缺字段或非法参数。 | [script-entry-contract](../../test/script-entry-contract.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A08 | 一轮录制中的相同点击被全局去重 | 已修复 | 按真实事件次数保留点击，只对同一个 DOM 事件的多根监听重复通知去重。 | [ui-core-e2e](../../test/ui-core-e2e.test.ts)、[recording-shadow-count](../../test/recording-shadow-count.test.ts) |
| A09 | 不同 target 的同名输入被合并 | 已修复 | 输入合并必须同时匹配 target、定位对象和连续顺序。 | [recording-history-contract](../../test/recording-history-contract.test.ts)、[ui-core-e2e](../../test/ui-core-e2e.test.ts) |
| A10 | 删除嵌套步骤无效 | 已修复 | 递归删除选中的嵌套节点，保留其他节点与原数据。 | [recording-edit-contract](../../test/recording-edit-contract.test.ts)、[ui-core-e2e](../../test/ui-core-e2e.test.ts) |
| A11 | 把父组拖到自己的子节点会丢失整组 | 已修复 | 移动前检查祖先关系，拒绝把父组拖入自己的后代。 | [recording-edit-contract](../../test/recording-edit-contract.test.ts) |
| A12 | 连续点运行全部会并发回放同一脚本 | 已修复 | 工作台和内核双重防重入。运行期间原生按钮禁用，共享会话只派发一次。 | [ui-session-contract](../../test/ui-session-contract.test.ts)、[bridge-session-contract](../../test/bridge-session-contract.test.ts) |
| A13 | 录制、点选、运行缺少互斥，未连接运行按钮也未禁用 | 已修复 | 录制、点选、连接与回放共用租约。真实CDP断线释放capture计时器/watch/租约，cycle与epoch阻止旧drain/stop/owner污染新轮，UI退出捕获并保留草稿。 | [independent-runtime-boundary](../../test/independent-runtime-boundary.test.ts)、[independent-runtime-owner](../../test/independent-runtime-owner.test.ts) |
| A14 | WS 断开不清理待办或更新 UI，RPC 无超时 | 部分修复 | 公共WS与webview CDP已补连接/请求/上下文期限、settle once和关闭清理。23条独立生命周期反例及自有WS/Node入口通过。 | [ws-kernel-transport](../../test/ws-kernel-transport.test.ts)、[independent-webview-lifecycle](../../test/independent-webview-lifecycle.test.ts) |
| A15 | 点选回写丢失来源 target | 部分修复 | 点选事件携带来源 targetId 并写回步骤。再用独立 webview 和多窗口验证完整点选回放。 | [ui-core-e2e](../../test/ui-core-e2e.test.ts) |
| A16 | MCP 执行结果没有推进工作台运行状态 | 已修复 | MCP 和工作台调用同一内核，广播同一 runId、进度、终态和失败现场。 | [shared-session](../../test/shared-session.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A17 | 载入新脚本保留旧失败提示和状态 | 已修复 | 导入/清空时清除旧失败提示、选中态、步骤状态与配图引用。 | [ui-shared-session](../../test/ui-shared-session.test.ts)、[ui-core-e2e](../../test/ui-core-e2e.test.ts) |
| A18 | 失败没有红色元素高亮，截图不保证是失败现场 | 部分修复 | 失败结束前取新现场，实际阶段经内部主题传到会话，后置失败用结果对象/整页不猜框，target失败不拍旧界面。旧run不标新稿通过，同Page事务隔离其它框。 | [independent-failure-subject](../../test/independent-failure-subject.test.ts)、[independent-failure-subject-live](../../test/independent-failure-subject-live.test.ts) |
| A19 | 长 webview 标题撑破顶栏 | 已修复 | 限制目标选择器宽度、长名省略与完整tooltip，三种视口实测动作/详情边界与横向尺寸。录制保留目标身份并锁定。 | [independent-ui-design.browser](../../test/independent-ui-design.browser.test.ts)、[ui-core-e2e](../../test/ui-core-e2e.test.ts) |
| A20 | CFG 节点继续展示 CSS 路径且断言标签缺少语义 | 部分修复 | CFG集中展示动作/对象/条件类型/期望值与作用域。完整CSS/XPath留详情，编辑保存与导出往返，未运行分支显示pending。 | [independent-ui-condition-roundtrip](../../test/independent-ui-condition-roundtrip.test.ts)、[independent-ui-design.browser](../../test/independent-ui-design.browser.test.ts) |
| A21 | launch-target 已拉起软件却 300 秒无结果 | 已修复 | 直接启动 exe，CDP 与 browser PID 核实后返回实际端口，不等待 GUI 退出。 | [target-launch-contract](../../test/target-launch-contract.test.ts) |
| A22 | 工作台桥没有鉴权/Origin 限制且监听未限定回环 | 部分修复 | 已限制本机监听、Origin 和 RPC 白名单。后续补明确的会话授权范围，不能把 localhost 当作身份鉴权。 | [shared-session](../../test/shared-session.test.ts) |
| A23 | target.stop 按端口杀进程，没有本会话所有权校验 | 已修复 | 只保存和停止本会话 spawn 的进程句柄，拒绝停止外部借用实例，不按端口反查 PID 杀进程。 | [target-launch-contract](../../test/target-launch-contract.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A24 | screenshotMatches 比较 PNG 字节长度 | 已修复 | 只读显式基线，严格校验PNG结构/CRC/预算和受限解压，再比较完整精度RGBA样本。透明RGB、16位、tRNS、Adam7等由独立56例和review守卫，不自动建基线。 | 需单独核对 |
| A25 | 错误上下文/原因丢失，target 不存在时连 stepId 也丢失 | 已修复 | 保留最内层失败stepId及有限cause链，CLI、MCP和工作台使用同一真实原因。刷新/重连完成不能清除已恢复的终态错误，不重发动作。 | [independent-error-contract](../../test/independent-error-contract.test.ts)、[independent-ui-session](../../test/independent-ui-session.test.ts) |
| A26 | 不存在的 fromStepId 返回成功但没跑步骤 | 已修复 | 起点不存在或位于未进入分支时明确失败，禁止零执行成功。 | [script-entry-contract](../../test/script-entry-contract.test.ts)、[run-from-here](../../test/run-from-here.test.ts) |
| A27 | 部分真机用例未受 LIVE 门控，另一些失败可被吞掉 | 已修复 | 所有 VS Code 真机用例显式门控。去掉吞异常/空数组即通过的验收，业务文件前置缺失要 skip。 | [integration-vscode](../../test/integration-vscode.test.ts) |
| A28 | 任何 HTTP 200 服务都可能被识别为工作台 | 已修复 | 验证 /health 的服务名和协议身份，不复用任意 HTTP 200 服务。 | [workbench-lifecycle-contract](../../test/workbench-lifecycle-contract.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A29 | 显式端口失败时会自动连接其他应用且回报端口不准确 | 已修复 | 候选连接完成目标枚举后原子提交，失败保留旧连接。广播真实connectedPort及应用断开，迟到旧回调不得污染新连接。启动B不会替换已连接A。 | [independent-connection](../../test/independent-connection.test.ts)、[independent-connection-live](../../test/independent-connection-live.test.ts) |
| A30 | 完成状态、阶段边界和审查复杂度描述不能作为现状证据 | 部分修复 | 把历史计划完成、代码存在、测试通过、产品验收分开记录，持续核对新代码与旧文档/复杂度说明。 | 需单独核对 |
| A31 | 未点选的整页文本断言被默认 role=status 限制 | 已修复 | 整页 textContains 不自动附加 status locator。只有用户明确点选时才限定元素范围。 | [ui-core-e2e](../../test/ui-core-e2e.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A32 | webview 语义定位不能匹配原生 button 的文本名称 | 部分修复 | 查询/select/fill的重复Shadow CSS用语义消歧。fill支持唯一role/text并按实际编辑宿主去重，歧义动作前拒绝，派发后错误不重发。真实Node/tsx入口与Chrome反例通过。 | [independent-fill-identity](../../test/independent-fill-identity.test.ts)、[independent-fill-runtime](../../test/independent-fill-runtime.test.ts) |
| A33 | workbench.stop 返回成功但服务仍在监听 | 已修复 | 工作台直接经 Node/tsx 启动，使用保存的进程句柄停止。再检查端点不可达，借用工作台保持运行。 | [workbench-lifecycle-contract](../../test/workbench-lifecycle-contract.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A34 | 清空输入与纯空白输入被丢弃 | 已修复 | 录制、drain、合并、编辑与JSON往返均保留空串/空白。检查实际输入值，不靠trim或保留字过滤。 | [independent-record-replay](../../test/independent-record-replay.test.ts)、[independent-electron-recording](../../test/independent-electron-recording.test.ts) |
| A35 | 富文本输入的首尾空格被裁剪 | 已修复 | 保留contenteditable实际文本（包括浏览器编辑产生的NBSP），回放用原生fill整段替换。不依赖可能被Electron截获的Ctrl+A。 | [independent-browser-fidelity](../../test/independent-browser-fidelity.test.ts)、[independent-electron-recording](../../test/independent-electron-recording.test.ts) |
| A36 | 下拉选择误录为 fill，选项值/文字与编辑语义混淆 | 已修复 | 按§5.5录成select，区分实际value/精确label。label选定option节点后按索引设置，编辑/JSON往返保持方式和空值。 | [independent-record-replay](../../test/independent-record-replay.test.ts)、[independent-electron-recording](../../test/independent-electron-recording.test.ts) |
| A37 | 一次原生表单提交录成两次点击 | 部分修复 | 关联同次click/submit，缓冲已drain也不重复。独立激活保持次数。不把没有submitter的submit伪造Cancel或普通按钮。 | [independent-record-replay](../../test/independent-record-replay.test.ts)、[independent-electron-recording](../../test/independent-electron-recording.test.ts) |
| A38 | 停录返回的全量历史再次当成增量追加 | 已修复 | 按有序事件历史与 stepId 对齐，刷新最终 fill，只追加尚未推送的尾部。 | [recording-history-contract](../../test/recording-history-contract.test.ts)、[ui-core-e2e](../../test/ui-core-e2e.test.ts) |
| A39 | 导出与异步截图竞态、迟到截图污染新稿 | 已修复 | 导出等待在途截图。以代次令牌拒收失效回调，失败保留明确缺图状态。 | [ui-core-e2e](../../test/ui-core-e2e.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A40 | 健康探测过短导致重复启动或撞占用端口 | 已修复 | 有界并行健康探测、保留端口优先级。身份不明但已占用的端口明确拒绝创建新进程。 | [workbench-lifecycle-contract](../../test/workbench-lifecycle-contract.test.ts)、[shared-session](../../test/shared-session.test.ts) |
| A41 | 点击异常后继续备用定位可能多次提交 | 已修复 | 只在派发前选择候选。一旦派发，异常直接上报，不能再换定位补发。 | [click-on-page-contract](../../test/click-on-page-contract.test.ts)、[replay-contract](../../test/replay-contract.test.ts) |
| A42 | 没有条件的 waitUntil 休眠后被判成功 | 已修复 | 允许导入未配置草稿，但整树预检在执行前拒绝。禁止退化为定时 wait。 | [script-entry-contract](../../test/script-entry-contract.test.ts)、[electron-reliability-live](../../test/electron-reliability-live.test.ts) |
| A43 | 零宽EditContext的识别及应用模型替换/清空不一致 | 部分修复 | 固定唯一原host/Document/EC/局部owner，程序选择后仅一次原生全选，再核对身份与焦点后仅一次文本或Backspace。派发后不确定不重发。不写EC交换文本，不用EC全文或owner文本伪造模型认证。真实结果由Script条件检查。 B1新增共享只读视觉区域供query/viewport/截图绘框，保持原host身份文本。readonly/disabled可见但fill仍拒绝。 | 需单独核对 |
