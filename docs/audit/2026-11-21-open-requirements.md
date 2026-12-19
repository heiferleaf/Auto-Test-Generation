# 已知问题与回归范围

## 离交付还差什么

当前已有公开 MCP、操作 Skill、可复用脚本和工作台。下面三项决定能否把一个新软件的功能分析与回归交给 Agent 独立完成。验收时按软件版本、用户权限和可见任务核对，无法观察的入口保留为缺口。

| 交付条件 | 已有证据 | 尚缺的证据 |
|---|---|---|
| 从发现到完成用户任务 | 能用对话生成真实文件，也能单独找到对应文件的操作按钮。 | 除了对话，还要用按钮完成后续任务。以文档应用为例，上传后从个人资料库重开同一份文件，单文件分享后查到对应记录并撤销。两种入口分别验收。 |
| 形成可重跑的脚本 | 时间和元素等待、文本断言、分支和循环均有可执行样例。轻量模型已能在受控应用中读取未知回执、纠正断言。修订稿从空班次生成三笔记录，重复运行没有新增。 | 扩大真实应用和部分成功、结果未知时的验证。整稿的前置保护不能覆盖随意跳过检查的中途运行。 |
| 更换软件、模型后仍能使用 | 在独立 Electron 样例中有版本维护和界面差异测试，真实客户端已有部分路径的运行记录。 | 用无实施上下文的模型独立完成发现、成稿、回放和维护。比较直接操作、内嵌区域和弹窗，记录漏项、权限限制、误报和未走分支。真实客户端更新后的启动与连接也要重新确认。 |

工作台要能让人核对实际走过的步骤、选中对象和失败原因。编辑后重跑、手感与高亮位置保留用户体验验收。人工录制增强、仅特殊组合键或手势触发的功能、外部接收方和第三方后续流程不作为本阶段的交付前置。历史缺陷数量不等于业务功能总量。

## 如何判断功能是否覆盖

以[需求场景](../requirements/requirements.md)为准。每个软件分别核对界面入口、业务动作、脚本组、执行回执和应用内状态。只有入口、截图或一次成功回执时，不推断其余路径已验证。应用版本、权限和前置数据变化后须重新验证。

| 场景 | 可复现入口 | 仍需核实 |
|---|---|---|
| S1 功能分析、成稿、维护 | [操作指南](../../.agents/skills/electron-cdp-test/SKILL.md)、[版本化样品室](../../test/fixtures/versioned-sample-room/README.md)、[维护稿](../../examples/workbuddy.script.json) | 同一能力的直接界面操作和委托内置助手分别取证。同源详情页可按业务行从初态重新打开，独立窗口与原生 webview 仍须重新核实。[文件选择](../../test/select-file-live.test.ts)已覆盖原生文件输入控件。仅系统选择窗口、目录和手工录制仍未覆盖，具体软件的上传结果需单独确认。 |
| S2 稳定功能回归 | [执行顺序](../../test/step-trace-contract.test.ts)、[执行记录](../../test/mcp-execution-progress-receipt.test.ts)、[执行契约](../../test/replay-contract.test.ts) | 进度表只记录每步最后状态，长轨迹只保留末尾及总次数。重复写入要核对软件回执和实际次数，丢失响应时先观察结果。 |
| S3 展示和编辑 | [应用入口交互](../../test/ui-core-e2e.test.ts)、[步骤摘要](../../test/workbench-step-summaries.test.ts) | 选中步骤核对真实截图、对象位置、失败现场。手动修改、插入和调整后重跑与导出，用户体验待验收。 |
| S4 人工录制 | [录制回放](../../test/independent-record-replay.test.ts)、[实际客户端准备](../../test/fixtures/workbuddy-expected.md) | 核对录制的对象、动作、业务效果以及停止、导出和重放的一致性。 |

## 当前版本的复核入口

本轮原生选项与内嵌页修复通过独立测试盲审、实现审查和运行性复核。类型检查与构建通过。默认回归 1863 项通过、1060 项跳过，含工作台主流程 45 项。另开环境运行原生选项组合，Electron 45.4.1 及协议用例 79 项通过，专用浏览器用例在 Chrome 159 组合中运行，后者共 52 项通过。相邻的正文、模态与内嵌页 72 项通过。各组合存在重叠，不累计。真实 CDP 连续四次失败产生的八个对象均已释放，后续选择正常。包含隐藏选项的标签已核对快照和录制，点选在独立 Chromium 中复核。用户体验验收另记。

| 场景 | 已核对的结果 | 仍待确认 |
|---|---|---|
| S1 / S2 [原生下拉选项](../test/test-cases.md#发现原生下拉选项并完成真实选择) | Electron 45.4.1、Chrome 159 和独立 Chromium 153 复审覆盖同名、隐藏项、禁用、录制定位与拒绝误写。两张同址原生内嵌页并发读取时各得本页内容，透明、缩放至零或被弹窗遮挡时拒绝读写。真实 VS Code 用临时配置打开设置，自动保存有 4 项，切换为 onFocusChange 再重开核对，恢复 off 后再重开核对。冲突定位未修改自动保存和默认格式化工具。 | 原生单选。自绘菜单仍按实际界面操作。跨域子页没有暴露给 MCP，仅验证其渲染器拒绝读写。其他发行版的 webview 宿主和导航标识需要另验。 |
| S1 轻量模型选择并入账 | 无实施上下文的轻量模型仅用 Skill 和 13 次工具调用（含发现工具），两次读选项，未试选外派或停用项。首次整稿在受控 Electron 中完成“总部 / 市内交通”，核对 QF-25 回执后收紧断言。在另一全新实例复验最终稿 6 步通过，再跑首步拒绝，独立记录只有一对 input/change 和一次提交。 | 样例要求空历史，回执流水从 6101 起。真实业务应按目标记录变化核实，不能将这一条脚本的保护视为通用去重。 |
| S1 / S2 默认界面 | [运行前后的窗口变化](../../test/live-default-scope.browser.test.ts)在 Chrome 159 核对 8 种情况。新窗尚在等待第一个响应时即拒绝无目标提交，主界面实收零次。受控 Electron 45.4.1 另测明确指向原窗口、临时窗口关闭后恢复、主页面与原生内嵌页交替操作。[无原生清单](../../test/independent-fallback-identity.test.ts)时另核对页面身份。 | 仅运行开始时固定归属。新会话和已失效对象仍需重新观察。 |
| S1 / S2 / S3 从初态打开详情页 | [整稿回放](../../test/frame-business-target.browser.test.ts)与[工作台互通](../../test/frame-business-target.test.ts)覆盖新建同源子页、重连、精确业务行、点选、截图与失败。悬停、聚焦、同框重载或回执换单后停止。[超时测试](../../test/frame-target-lifetime.test.ts)用未完成的读取检查资源释放。 | 只在单一可信主界面查找可见同源 iframe。真实 VS Code 验证关闭引导后打开资源管理器、读到未打开文件夹，拒绝把主界面这行文字当子页。未在其他实际客户端证明相同的详情回放。 |
| S1 轻量模型初态成稿 | 无实施上下文的轻量模型通过公开 MCP 和操作指南，在陌生 Electron 收件台中区分两张同名详情的 WX-73 和 WX-730。共 24 次调用。第一次执行请求的嵌套 JSON 传参被截断，校验拒绝。修正后只签收 WX-73 一次。读回流水后补全断言，另一全新实例按最终稿通过 5 步，再跑在历史为空的前置断言处停止，应用账本仍为 1 条。 | 样例从空历史、固定流水起点运行。换成真实软件时须按本次新增回执判断，脚本需自行写防重条件。尚未证明未知软件的全部功能均能发现。 |
| S1 同源子页面 | [公开工具回放](../../test/independent-same-origin-frame-live.test.ts)验证局部高亮、填写、延迟结果、点击及主界面恢复。跳转跨源后，刷新前后均拒绝旧稿。Chrome 159 和 Electron 45.4.1 均验证旧目标计时失败时阻止后续提交。原生内嵌页和空白同源子页可分别提交。 | 并行负载下，Electron 和 Chrome 都曾出现子页截图可见性等待超时。保留原时限，两端各复验动态录制与同源操作 19 项通过。高负载时仍可能拿不到步骤图。导航中的操作及多客户端差异仍须分别核对。 |
| S1 / S2 / S3 组件内定位 | Chrome 159 与受控 Electron 45.4.1 分别通过 [47 项组合操作和配图测试](../../test/combined-action-target.browser.test.ts)，对照重复标识、同名异角色、主子页异位、预拍与实收操作。独立检查透明输入、焦点迁移、标签改绑与富文本嵌套后，核对原值、事件次数和失败步骤。 | 限普通页与可访问子页的本次样例。单独的 HTML 表单 `name` 能被旧查询识别时，仍须核实是否有相符的可访问名称。 |
| S1 文件交接 | [受控 Chrome 和 Electron](../../test/select-file-live.test.ts) 使用独立样例，核对文件顺序、内容、移除、无效文件时零提交及提交后的失败。 | 目标应用的附件业务结果还需在应用内确认。对话生成文件、直接上传和分享分别记录。 |
| S2 选择与循环 | [同名下拉框](../../test/independent-select-identity.test.ts)检查选中值与事件次数。[队列](../../test/conditional-loop-mcp.test.ts)逐轮判断，核对已处理数量和空队列重跑。 | 末次步骤状态不等同于每轮完整历史。 |
| S2 元素断言 | [Chrome 页面与 Frame](../../test/independent-element-image-scope.test.ts) 和 [Electron 内嵌页](../../test/scoped-exact-click.electron.test.ts) 对比裁剪像素、拒绝冲突线索。 | [语义定位](../../test/independent-observation-states-live.test.ts) 可排除同名隐藏副本。多个独立可见项或未消歧的结构定位仍拒绝画框。 |
| S2 同名操作 | [实际点击与工作台配图](../../test/independent-visible-click-live.test.ts)核对透明副本、启用等待、悬停换对象和禁用。多个可见同名按钮零按下、零写入。 | 没有 CSS 的 XPath 点击在本次预拍与派发间锁定对象，实测同名替换、禁用、菜单操作改名、表单提交值或目的地属性改变时均零派发。其他定位方式没有统一的跨预拍保证。 |
| S3 工作台 | [真实工作台入口和本地 WebSocket](../../test/independent-step-evidence-scope.test.ts) 核对编辑、删除、首步失败和再次导出。[特殊步骤名](../../test/independent-shot-map-keys.test.ts)核对新客户端回读。 | 未验证超大图片稿或可选版本插件。使用感受待用户验收。 |
| S4 人工录制 | [录制时序](../../test/recording-history-contract.test.ts)核对重复事件与停录历史。Chrome 159、Electron 45.4.1 各通过 [12 项动态子页用例](../../test/dynamic-same-origin-recording.browser.test.ts)，含提交后立即关闭、外层一并移除、同名结果页拒绝旧步骤、重载后继续录制、停录与新一轮输入。 | [失联测试](../../test/recording-connection-loss.browser.test.ts)在 Chrome 159 核对断开 5 秒、保留浏览器侧连接后刷新、调试暂停恢复和仅重连时，主子页均无新增读值。未交付暂存已清空。[迟到安装](../../test/independent-record-stop-order.test.ts)另用模拟时钟核对。断开可能丢失未送达的最后编辑。未验操作系统休眠与手工文件选择。 |

### 公开 MCP 的整稿复验

| 环境 | 业务结果 | 证据边界 |
|---|---|---|
| 受控 Electron 45.4.1 | [样品室](../../test/fixtures/versioned-sample-room/README.md) 两份完整稿分别完成 11 步、14 步。每版登记和盘点各一次，旧版补发交接联一次，新版登记冷藏一次。双向错版零写入，同班次重跑均在空班次检查停止。 | 共六次回放。用 [独立判据](../../test/fixtures/versioned-sample-room/verify.cjs) 核对事件和可见列表。此处为受控的两个软件版本。 |
| 受控 Electron 45.4.1 · 订单 | 原生内嵌页先入列，主页面仍获得唯一主标记。显式进入内嵌页后，下一步省略目标能回到唯一主页面。两页分别核对延迟文本、启用状态和入账，唯一可见项一次按下、一次点击、一次写入。 | 原生目标列表漏掉了同源 iframe。补列后，公开 MCP 已验证三个界面可独立操作，子页面截图为 600 × 420，移除重建后旧稿被拒绝。 |
| Windows · VS Code 1.145.0 | 隔离配置中执行三步搜索面板稿。用鼠标打开搜索，另读快照并断言搜索面板可见。关闭回执未确认，约 2.8 秒收到主进程退出，退出码为 0。 | 单次退出没有触发强制终止。此前曾用旧逻辑触发终止，也曾有两次未确认退出，原因未完全查明。 |
| Windows · WorkBuddy 5.11.3 | 从[维护稿](../../examples/workbuddy.script.json)取定时任务搜索组。两轮各 10 个叶步骤通过。另一个 MCP 会话确认无匹配、清空后恢复列表、返回空白新建页。 | 第二轮正常关闭请求满 6 秒未确认退出，启动器对持有的句柄请求终止一次，收到实际退出后返回成功。两轮均复查无残留进程和监听。未确认应用使用了临时数据目录，仅搜索、清空和导航，无任务写入。 |

以上整稿复验未覆盖 CodeBuddy 真机、云端分享及手工录制文件选择。软件内业务、成员权限和持久副作用按每次实际执行分别确认。

WorkBuddy 5.11.3 的[产物示例与恢复方法](../../examples/workbuddy-office-delivery.md)分段验证。早期任务从等待产物开始连续通过 24 步，能打开 Word、PPT 及各自分享菜单。新任务提交一次并取得两份交付卡。本地合成文件的 Word 数据、PPT 三页内容和页序正确，主界面选中 Word，另查到匹配的独立页面标题。等待“查看所有产物”稳定时超时。页面报告隐藏时，截图、点击分享及重启后的任务导航也曾超时。独立 Electron 45.4.1 同进程遮挡下 18 次操作均收到一次可信按下及点击，未复现该停滞。当时使用的 30 步稿未全程通过。正文在软件内可读以及图片生成仍未验证。

[资料库与分享样例](../../examples/workbuddy-personal-library-and-link.script.json)的早期版本含 44 个叶步骤，按授权单独提取组执行。个人资料库查到旧合成文件、位置和代号摘要。未核实库内重开、单文件链接创建、记录和撤销，未发送给联系人。末组仅查询记录。个人资料库不能代表任意知识库。[公开 MCP 受控用例](../../test/draft-snapshot-fill-mcp.browser.test.ts)验证当前错误文案、重复结果、错误位置、相似代号和无关弹窗。夹具的上传与复制仅核对控件动作，不能证明业务结果。Chrome 159 的草稿和产物用例共 56 项通过。用公开 MCP 分别导入 30 步、44 步模板及单独提取的 8 步资料库查询稿。原尺寸重启后仍能识别任务，但后台页面等待稳定失败，未重发生成、上传或复制。服务按本次持有的句柄停止，后两次成功启动的测试实例均未确认正常退出，随后启动器终止所持进程，已复查进程与监听消失。

WorkBuddy 5.11.3 复测时，直接进入旧任务后，“查看所有产物”和指定文件列表的检查通过。打开已清理的旧文件后，预览检查按预期没有通过。另一个新任务由公开 MCP 一次提交。独立检查新文件确认 Word 数据为 12、9、3，PPT 有三页，标题与代号正确。等待时界面切到了旧任务，另一个 MCP 会话按任务名返回本次合成任务，不能记为全程独立回放。八步通过后，“查看所有产物”在鼠标移入阶段超时。另查到本次 Word 的独立页面标题、页签和文件工具栏，未读到正文。页面报告隐藏，分别执行上传和分享时，按钮都已定位，移入超时且未按下。因此本轮没有执行入库或创建链接。

受控测试将停绘但仍接收指针的页面与没有移动回执的页面分开。[点击测试](../../test/stalled-paint-click.browser.test.ts)核对真实按下与业务回执次数，子页停绘正例使用单步点击。[自动配图测试](../../test/stalled-frame-evidence.browser.test.ts)用同一断言前后相反的结果核对本次子页、观察清理和恢复后的状态。无法确认移动时应在按下前停止。没有证明任意后台窗口都能继续操作。

最后一次受控实测中，Chrome 159 的两组点击、配图及相邻用例共 101 项通过，Electron 45.4.1 共 233 项通过。此前并行运行时曾出现子页正常配图超时和模拟停绘时真实移入无回执。分别复验再整组通过，原有 4 秒限制未放宽。后台页面若连真实移入都未确认，脚本仍会停在按下前。

### 文件操作示例的复验边界

修订后的生成稿和后续操作稿分别有 31 和 45 个叶步骤。[归属测试](../test/test-cases.md#应用内文件操作的目标归属)的 58 项通过，公开 MCP 的 Chrome 受控套件共 56 项通过。两份稿件在有草稿、同名渠道、不同文件按钮共用菜单、同一面板有多个标题或按钮名称互相矛盾时须停止。单文件面板支持的两种布局见[示例指南](../../examples/workbuddy-office-delivery.md)。搜索输入框若在获得焦点后才恢复历史值，模板的前置检查不能保证保留该值。

本次找到 WorkBuddy 5.13.2 的运行实例，未开调试端口。上述修订未连接该实例复验。上传、重新打开、创建链接和撤销仍缺少完整真机证据。

### Agent 盲测与重跑

在 2.0 样品室以值班员身份独立写稿。每组只获取配套 Skill、公开 MCP 返回和测试数据。运行器负责启动、连接和清理。另用 [verify.cjs](../../test/fixtures/versioned-sample-room/verify.cjs) 对照实际事件与可见记录。各组均完成来件登记、盘点、冷藏登记。

| 模型与指导 | 首轮 | 同班次第二轮 |
|---|---|---|
| gpt-5.6-luna · 初版 | 3 组、10 个叶步骤通过，三笔记录。盘点和温度只检查页面中出现的词或数字。 | 10 步再次通过，累计六笔，防重失败。 |
| gpt-6.3-astra · 初版 | 4 组、24 个叶步骤通过，另测取消盘点，核对结果区三笔记录。 | 在空班次断言停止，累计三笔。 |
| gpt-5.6-luna · 修订版，新上下文 | 7 个顶层节点，14 个实际叶步骤。检查空态，在页面正文核对三条完整回执文字，数量由独立判据核对。 | 在空班次断言停止，独立判据核对仍为三笔。 |

每组各一次独立写稿，不能用于估计稳定成功率。针对轻量模型的反例，Skill 将防重复写入的条件、能区分写入前后的断言、在获准的样例上复跑移到了操作流程前。工作流指引不替代执行稿本身的保护。

追加的 2.0 样品室实验中，gpt-6-luna 首次只看到六个可见控件。观察器核对到一笔来件登记。公开 MCP 的控件快照不包含记录正文，另用 `page.waitUntil` 对完整回执做 `textContains` 核对成功。第二个新上下文在初始观察后关闭了客户端，未产出脚本。两次均未独立完成。另一轮 gpt-5.6-luna 从空班次开始，多次运行含提交的探索程序，结束时实际记录为同一来件 5 笔、盘点 2 笔、冷藏 0 笔。模型写出了三组草稿，但没有执行整稿。重复发生在探索期间，不能归为执行器自动重试。操作指南随后补充查询静态结果、恢复会话和隔离写入的方法。

增加 `page.read_text` 后，在受控 Electron 45.4.1 的 2.0 样品室重新盲测。新上下文 gpt-5.6-luna 只获得公开工具、Skill、测试数据和权限。客户端保持连接，仅转发工具请求。限 30 次调用和 10 分钟。实测 14 次调用，含列工具及 3 次读正文，首次到末次发起相隔约 101 秒。模型独立发现、编写并运行 3 组 12 个叶步骤，来件、盘点和温度登记各一笔，独立核对操作和结果均 3/3。相同班次复跑停在空态检查，新增零笔。另在空白实例移除盘点组的提交动作，打开对话框后“盘点”二字已出现，剩余步骤全部通过，业务记录为零。初稿的断言判不通过。Skill 据此要求依据执行后实际新增的完整回执修订交付稿，并单独验证修订稿。

调整 Skill 后再用独立上下文的同型号轻量模型、相同样品室和预算。19 次调用中含列工具和 4 次读正文，首次到末次发起相隔约 202 秒。首次整稿在盘点回执处超时。模型读回实际状态，从冷藏登记续跑，提交结果均为一笔，已知可达、发现、成稿、独立确认均为 3 项。它依据实际回执修订并重新导入展示。首次尝试计为需恢复。两轮均未向模型补充定位或软件答案。

独立验收将第二轮模型的最终稿交给新实例，3 组 11 个叶步骤通过，事件和可见结果各为三笔。同班次重跑在首步 `register-ready` 停止，新增零笔。再次取空班次，单独运行删去各自提交动作的来件、冷藏、盘点三组，均在各自回执处失败，独立核对零写入。脚本以空班次为前置。随意从写入步骤开始会跳过该保护。以上样例不能证明其它软件或多轮的成功率。

在隔离配置的 VS Code 欢迎页，公开 MCP 读整页和指定正文区域均取得 911 个字符，已显示的打印功能介绍通过原有文本等待。此项仅验证阅读和等待。

[读取回执](../test/test-cases.md#读取未知回执)的五个测试文件共 77 项通过，含 Chrome 159 和 Electron 45.4.1 原生内嵌页。另在同版本 Electron 重跑浏览器场景 29 项通过。独立复审用 Chromium 153 核对重复定位失败不留异常句柄、自定义属性的模拟提交为零。嵌套 150 层普通页面查找不存在的文字时，样式读取从 23561 次降到 761 次以内。子页面宿主可见性依赖浏览器的 `checkVisibility`，未验缺少此接口的旧内核。

### 文件晚到和读取错误

[工作台导入顺序测试](../test/test-cases.md#文件导入顺序和失败提示)复现了旧文件或配图覆盖新稿、旧错误污染新提示以及文件读取失败时无提示。修复后工作台应用入口的 14 项受控时序检查通过。主文件或截图文件读取异常会保留原稿、显示原因。收到新选择或外部新稿后，不再应用旧读取结果。空选择不会撤销此前正在读取的文件。另以 Chrome 文件选择器核对直接重选和导出后重选。

### 改正原文件后重试导入

工作台原先能通过手工派发事件的模拟测试。Chrome 159 的[文件选择器测试](../test/workbench-script-retry.browser.test.ts)复现了同路径选择只收到取消事件的问题。清空控件选择后，错误文件保留旧稿，原地改正再选能够更新步骤、消除提示，导出次数为 2。此项覆盖工作台导入脚本，受测应用内的附件选择另测。

### 循环次数与重绘

[输入边界测试](../test/test-cases.md#循环次数的输入与执行)覆盖工作台编辑和文件导入、CLI、MCP 字符串与对象。输入超界、转换成整数的小数和下溢到零的指数都会在相应入口报错。原稿可恢复，修正后可运行。脚本对象在到达工具前若已被取近似值，工具无法还原输入者的原文。8 MiB 转义文本可以导入，CLI 保留文件、语法和运行错误的退出码。

在受控 Electron 以公开 MCP 验证超界次数在前置写入之前被拒绝。无条件空循环直接通过，带条件空循环实际求值两次。再执行轻量模型的五件收件台修订稿并重跑，软件记录仍为五次有效操作。独立限时子进程还核对了安全整数上界的空循环。非空循环仍然逐轮执行，业务上限须按任务设置。

### 分支写在错误位置

轻量模型曾将备用路径单独放在 `elseChildren`。在受控 Electron 中通过公开 MCP 独立重现，旧版报告成功，轨迹只有条件为假，待办仍有 5 件。修复后同一错误脚本的导入、打开和执行均指出应改用 `children[1]`。应用零写入。修正后回放，实际将 Q-37 转交物流一次，剩余 4 件。另用[工作台桥测试](../test/test-cases.md#选择组的分支位置)核对原稿保留和未选路径。

### 长标题和状态变化

[精确匹配测试](../test/test-cases.md#完整定位与可见性)复现了旧稿把带撤销后缀的记录当成原记录，以及单个结构候选绕过名称核对的问题。按真实查询判断后，主页面、同源子页和独立内嵌页各 17 项通过。测试检查放行、拦截、等待后登记和实际点击，覆盖截断边界、隐藏状态、同页干扰按钮、CSS 或 XPath 配合精确标题和名称。传输与兼容检查 28 项通过，含旧式适配器判定、损坏响应停止和真实未命中不回退。

### 用实际执行顺序核对循环

[执行回执与运行轨迹](../test/test-cases.md#循环与分支的实际执行顺序)覆盖交替分派、上限退出、判断失败和丢失回复。旧版遇到同样的末态和次数时无法还原先后。轨迹现在随当前执行返回。直连与共享工作台 26 项通过，受控应用另外 6 项通过。错误起点不会触发写入，发送后断线未重发。VS Code 欢迎页用公开 MCP 执行两轮只读脚本，每轮各一次真判断和假判断，随后分别检查预期文字，8 条记录与路径一致。

两次独立的 gpt-5.6-luna 实验只向模型提供操作 Skill 和公开 MCP。受控 Electron 收件台初始有 5 件待办，正确结果为配送、发票、发票、配送、发票分别转交物流或财务。第一次脚本连续做两个判断，4 轮完成 5 件，第三轮跨了两个对象。在 Skill 加入互斥分支指导后，另一位模型的首稿仍放错了备用分支，先处理了 1 件。修订稿在全新实例运行 5 轮，2 件转物流、3 件转财务，应用记录显示 5 次可信点击，零错单。两份稿件各自从空队列重跑均无新增。第二份稿件的“成功”等待可命中之前的记录，单靠它不能证明每件都成功。这里只核实了这批数据的实际记录和操作顺序，不能据此推断其它软件或未知类型也能一次写对。

### 等到实际结果再继续

在[回执条件测试](../test/test-cases.md#按真实回执执行后续步骤)中，旧版曾在结果尚未出现时把草稿当成回执，也会在定位冲突时走备用分支写入。修复后，提交后无回执只提交一次，不登记。两条有效线索冲突并带一条缺失线索时，两个分支均未写入。另测独立嵌套编辑框、长正文和损坏的读取响应。受控 Electron 45.4.1 的主界面和子页 50 项、独立内嵌页 26 项，以及模拟传输的 11 项均通过。隔离的 VS Code 欢迎页由公开 MCP 读出 1109 个字符，整页等待、区域等待和两步稿通过，错误文案按预期超时。

另取无实施上下文的 gpt-5.6-luna，通过公开 MCP 分析样品室 2.0 值班业务。首末请求相隔 169 秒，共 21 次工具调用，包含 3 次读正文。首次执行时两处猜测的回执文案有误，分段恢复后 3 项业务各写入一次。最终稿在新实例完整执行 3 组 11 步，事件计数与可见记录均为 3。原班次重跑停在首步，未重复写入。另在空班次逐组删掉提交动作，各组都在对应的回执检查失败，事件与新增记录均为零。此轮只验证同一版本值班员权限内的三项业务。

### 版本维护与误报

另三次独立维护尝试给轻量模型 1.0 旧稿、2.0 软件和值班员测试数据，每次最多五批、二十次业务工具调用。第一次遇到接入和导入路径问题，稿件还存在 JSON 转义错误。第二次生成合法脚本，但使用错误的导入参数。第三次在新实例中沿用了旧页面标识，随后也传错导入参数。三次均未独立完成回放。批量运行器额外提供的脚本文件简写仅代填 script 参数，可能干扰了后两次导入，不能据此推算原生客户端成功率。

验收者仅修正第二次的导入调用，再通过公开 MCP 打开和执行原稿。九个叶步骤都通过，但软件只产生登记和盘点两笔记录，缺少保存冷藏温度的业务动作。独立核验发现实际两笔、预期三笔。操作指南据此增加了导入参数、逐个提交入口和业务回执的核对方法。验收者同样复跑第三份稿件，打开盘点界面后试图操作被遮挡的温度按钮，工具拒绝了点击。仅登记来件一笔，再跑被空班次断言拦截，记录仍为一笔。以上限受控样品室、同一文档内观察。完整的轻量模型维护能力仍待复验。

后续在 Chrome 159 隔离页面加载同一 2.0 样品室，采用实际 stdio MCP，只转发公开工具及原始参数，运行器预先连接。每轮预算为 32 次调用、10 分钟。首轮轻量模型使用 22 次调用，探索期间单独提交了盘点，交付稿只查盘点回执。现场三笔齐全且同班次重跑未新增，但独立空班次从头执行只写入一笔来件，随后因缺少盘点回执停止。按可复用要求判不通过。操作指南据此区分完整交付稿和现场续跑，要求从独立初态验证实际写入。

同条件第二轮换用新上下文，模型调用 17 次，新稿保留三项完整操作。但它没有收起探索时打开的模态盘点单，登记按钮被遮挡。模型的执行未成功。独立核验者另读一次快照并确认原现场零笔写入。将同一稿件原样载入全新实例后，三项各执行一次。同状态重跑被空班次前置拦截，仍为三笔。**独立初态的稿件可用，模型自主完成探索到回放的能力仍未通过。** 指南补充了弹层恢复方法，效果待新一轮验证。两轮均未重载测试页面，限浏览器受控样例。

第三轮在 [原生模态操作范围](../design/electron-coverage-and-replay.md#547-原生模态对话框与当前可操作范围) 和操作指引更新后复测。新上下文的轻量模型 gpt-5.6-luna 只获得公开 stdio MCP、Skill、原稿与授权数据。工具清单、探索、导入、打开、执行和核对共 15 次调用，未重载界面。模型自主收起盘点单，交付三组 14 步，登记 A-17、盘点 A 架和登记 4 °C 各一次。独立核验对照可见记录和应用事件，原现场和全新实例各通过一次，同状态重跑都在空班次检查停止，仍各三笔。**本样例首次自主完成维护和回放**。这是 Chrome 159 受控样例的一次成功，不代表轻量模型普遍成功率、真实客户端覆盖率或权限外功能。

在受控 Electron 45.4.1 上再次从 1.0 维护到 2.0。新上下文的 gpt-5.6-luna 通过项目 stdio MCP 共调用 17 次，未重载。旧稿改为登记、盘点、冷藏三组 15 步。原现场和新实例各执行一次，分别生成三条正确业务记录，原状态重跑均在空班次检查处停止。两项提交前检查使用脚本的 `expr` 读取可见正文，写入均由界面控件触发。独立判据同时核对真实事件和可见记录。试验仅覆盖给定角色和受控数据，不推断权限外功能或其它软件的完成率。

对应的 [观察](../../test/modal-observation.browser.test.ts)、[操作](../../test/modal-operation.browser.test.ts) 与 [附件](../../test/select-file-live.test.ts) 覆盖背景误写、同名对象、叠层、焦点转移、父子页、隐藏文件输入、关闭恢复和只读截图。另在独立 Chromium 渲染器的真实 CDP 连接验证内嵌目标路径。Chrome 159 下，20 和 200 个背景候选的宽选择器点击从约 567 和 3020 毫秒降至 84 和 105 毫秒。单机对照仅用于判断逐候选跨进程查询成本。未覆盖系统窗口、封闭组件、跨源宿主和所有自绘遮挡。合成事件无法证明应用接受可信输入。

### 重复标识下的轻量模型实测

在隔离 Electron 45.4.1 中，两个区域各有两个同名核验按钮，同一区域内复用标识。两个新上下文的 gpt-5.6-luna 只获得任务、公开 stdio MCP 与 Skill。第一轮导出 5 步，第二轮加入备注后导出 6 步。两轮都曾误判首次提交的回执文案，读回现场后继续。另从空班次执行各自的最终稿，按下与点击都仅命中入库二号、复核一号各一次，同一班次重跑未新增写入。第二轮仅二号备注发生一次输入，一号原值保持不变，但模型误报为空白。操作结果通过，首次断言和原值报告仍有偏差。操作指南已补充核对方法，效果待复验。

### 独立实现复核

| 问题 | 当前证据与处理 |
|---|---|
| 重复组件、悬停改绑与聚焦换编辑区 | 先复现 B 可见但 A 收到点击，以及透明字段被改写。独立复核标签文字、标签内独立按钮和嵌套编辑宿主。Chromium 153 中对照 1、100、1,000 个重复组件，预拍、点击、输入、输入未命中的批量查询次数分别保持 2、4、2、1。计数仅指 `evaluateAll`，渲染端仍需遍历候选。另一次并行验证中，8 项浏览器输入检查的挂钩超时，该次套件判失败。保持原时限重跑 8 项通过。 |
| 窗口顺序变化后，旧稿提交到另一窗口 | [回退身份测试](../../test/independent-fallback-identity.test.ts)复现同名窗口误写。改按页面身份跟踪，在全部异步读取后排除已关闭页面。模拟重排、关闭、重建和读取期间关闭已复验。 |
| 同一视口断言在探针与整稿结果不同 | [视口测试](../../test/independent-viewport-mcp.test.ts)核实工作台转发。受控 DOM 和 Chrome 中交替更换同名对象顺序及位置，两个入口结果一致。 |
| 未连接先录制会妨碍后续连接 | [连接恢复](../../test/independent-capture-connection.test.ts)覆盖断线拒绝、跨客户端恢复与已完成稿件保留。独立 Chrome 159 和真实 stdio、WS、工作台入口串联复验，重连后四次真实点击产生四步和四张配图。 |
| 独立内嵌页派发后断线 | [写入回执](../../test/independent-guest-unknown.test.ts)核对真实事件、后继动作和会话终态。独立 Chrome 159 直连内嵌页适配器，分别模拟断线和空回执，读取、求值动作、输入、按下和释放共十例。未见重发。未据此推断全部 Electron 软件。 |
| 停录后仍扫描文档 | [观察器启停](../../test/independent-record-idle.test.ts)在 jsdom 中每轮停录后更新十二次，另在 Chrome 159 新页面两轮停录后各更新二十次，均未新增录制扫描或轮询。重启发现停录时新增的嵌套开放根。已注入旧代码的文档须安全重载。给已挂载宿主静默附加开放根且未触发文档变更时，非跨根事件仍可能漏录。 |
| 逐条追加引发全图重绘 | [平铺录制](../../test/independent-cfg-append-cost.test.ts)从工作台入口模拟 36 次点击、7 次同框输入，录制增量阶段累计创建卡片由 925 张降到 37 张，停录整树重绘另计。两版均得到 37 步、37 张图和 36 条连接，末项选中、输入值一致。卡片构造累计线性，脚本复制和选中查询仍可能累计平方级。 |

测试自身的漏判和误判风险另见[复核清单](../test/test-cases.md#测试本身的复核)。这些结论不会把局部通过扩展为全应用覆盖。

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
