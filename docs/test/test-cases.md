# 验收方法与测试清单

> 按需求场景选择可复现的测试入口。历史通过数仅说明对应版本的实测范围。
> 项目约定见 [项目约定](../../AGENTS.md)。日常使用 `npm test` 启动默认回归，真机用例按环境开关启用，
> 真机测试靠 `CODEBUDDY_LIVE=1` / `WORKBUDDY_LIVE=1` 环境变量开启，命令仍是 `npm test -- <文件>`。

## Windows 后台图形测试

默认回归使用 `npm.cmd test`。Windows 上验证应用主动显示、最小化和恢复时，先在 PowerShell 开一个独立的测试进程。下面第一条脚本可单独验证隔离工具。第二组命令请使用本地测试用 Electron 的实际绝对路径，关闭本次 PowerShell 后环境开关即失效。

```powershell
$env:ATG_DESKTOP_LIVE = '1'
npm.cmd run test:desktop -- test/private-desktop.test.ts --maxWorkers=1 --minWorkers=1

$env:ATG_RENDERED_TEXT_ELECTRON = (Resolve-Path '.\node_modules\electron\dist\electron.exe').Path
$env:ATG_WINDOW_CLICK_LIVE = '1'
npm.cmd run test:desktop -- test/desktop-start-visibility.electron.test.ts test/restore-window.electron.test.ts test/window-click-state.electron.test.ts --maxWorkers=1 --minWorkers=1
```

本项目未把 Electron 放进默认依赖。示例路径仅在该处已安装测试二进制时适用。启动器使用独立 Windows 桌面，无须切换当前桌面。启动受阻会返回错误，禁止自动改到用户桌面。三个需要可见窗口的测试会在启动前核对测试进程、直接子进程和输入桌面。隔离工具测试包含参数带空格、标准输出和错误流、内部用例故意失败、启动失败拒绝执行及子进程归属。离屏用例仍保留离屏属性，不能用它代替可见性证明。独立桌面不隔离磁盘、账号、网络和剪贴板，真实软件验收始终另行核实操作权限及数据范围。

## 发现原生下拉选项并完成真实选择

- 运行 `npm test -- test/read-options-contract.test.ts test/select-contract.test.ts`。检查工具发现、参数与返回页约束、空值优先级，以及传输异常和不支持的旧端是否明确失败。
- 设 `READ_OPTIONS_LIVE=1`，分别用 `INDEPENDENT_CHROME_EXE` 或 `INDEPENDENT_ORDER_ELECTRON` 指定程序，运行 `test/read-options.browser.test.ts` 和 `test/select-recorded-labels.browser.test.ts`。从快照中的控件开始，检查跨页重名、组禁用、隐藏项、弹窗、4000 码点边界、录制和定位冲突。观察每个表单实际选项、事件顺序、提交次数和软件回执。读取及失败的前置检查不得产生选择事件。另模拟软件在 change 时回退，脚本必须停在选择步。
- 设 `ATG_RENDERED_TEXT_ELECTRON` 指向 Electron，运行 `test/read-options-guest.electron.test.ts`。比较主页面与独立 webview，覆盖同地址不同内容、同时读取、宿主隐藏和弹窗遮挡。读取后验证原页面仍可用，错误页面不得出现事件。
- 独立给轻量模型一个条数超过快照预览的业务列表，安排同名且归属不同的可选项。只给任务和一次写入授权。核对有没有翻页、不试错地选对归属、取得新回执并留稿。再从空白和已有记录两种初态执行最终稿，用应用事件确认总提交次数。

## 从列表进入动态详情页

`test/frame-business-target.test.ts` 验证整稿校验与工作台互通。启用 `FRAME_BUSINESS_TARGET_LIVE=1`，分别指定 `INDEPENDENT_CHROME_EXE` 或 `INDEPENDENT_ORDER_ELECTRON` 运行 `test/frame-business-target.browser.test.ts`。从没有详情子页的状态出发，至少两轮使用相同稿件，对照应用记录、分支走向及真实配图。故意放入相近编号和隐藏副本，再制造两条可见匹配、移除重建和标识变化。失败要查动作计数、步骤归属与现场来源。同一子页分别在悬停、聚焦、提交后或等待中切换业务行，核实没有误写、误读回执或继续操作。对照未切换时的单次写入。输入框聚焦后转为只读时立即停止，避免等另一条记录恢复可写。用 `test/frame-target-lifetime.test.ts` 模拟获取文档、宿主元素和内容 Frame 时卡住，逐个检查超时、资源回收、跨轮积压和新页恢复。另用未公开夹具考察 Agent 能否从列表开始探查、恢复初态并一次回放。

## 文件导入顺序和失败提示

运行 `npm test -- test/workbench-import-order.test.ts`。从 `app.boot()` 提交本地文件，分别控制主脚本和截图文件读取完成的先后。交叉验证取消、后选失败、同名重选、外部开稿与运行会话替换。检查提示中的原因、脚本卡片及实际导出的步骤和图片，迟到结果返回前不插入额外导出。

## 修改原文件后重新导入

设置 `INDEPENDENT_BROWSER_LIVE=1`、`ATG_CHROME_PATH` 为 Chrome 程序路径，运行 `npm test -- test/workbench-script-retry.browser.test.ts`。在工作台演示模式连续从系统文件选择器选择同一路径，中间改正文件内容。检查错误提示、当前稿节点和实际导出内容。浏览器自行派发变更事件。

## 循环次数的输入与执行

运行 `npm test -- test/loop-count-boundaries.test.ts test/loop-count-editor.test.ts test/loop-count-json.test.ts`。以写入哨兵验证超界次数在运行前被拒绝，独立限时进程验证空循环。通过 `app.boot()` 检查添加、移除条件后是否保留次数草稿及原稿，改正后保存并运行。另查原始 JSON 小数、指数、转义键名、8 MiB 转义文本、JavaScript 调用方直接交给导入函数的 UTF-8 Buffer、业务元数据和工作台文件改正重试。CLI 既有行为要求无效输入在连接前拒绝，并保留文件及语法错误与结构错误的退出码区别。

## 选择组的分支位置

运行 `npm test -- test/misplaced-branch.test.ts`。在未选路径中错放备用操作，在其前面放一笔可观察的写入。通过 MCP 导入、打开、执行，检查字段路径、修正提示、原稿和零写入。再用两版脚本对照单分支、双分支和同名元数据。

## 完整定位与可见性

- `npm test -- test/condition-identity-transport.test.ts` 测损坏响应、未命中、隐藏和可见状态，并在工作台上比较断言、等待和脚本分支。核对查询次数、未执行路径和副作用。
- 设置 `CONDITION_IDENTITY_LIVE=1` 与 `INDEPENDENT_CHROME_EXE`，运行 `test/condition-identity-live.browser.test.ts`。另设 `ATG_RENDERED_TEXT_ELECTRON` 覆盖独立内嵌页。比较长标题、独立可访问名称、结构限定和同页干扰项，以实际点击为准。

## 循环与分支的实际执行顺序

- `npm test -- test/step-trace-contract.test.ts` 核对旧回执、注入适配器和共享工作台的运行归属、真实先后、计数和裁剪。不能用同一次重新读条件来推断上一次结果。
- 设置 `STEP_TRACE_LIVE=1`。用 `INDEPENDENT_CHROME_EXE` 指定 Chrome，或用 `INDEPENDENT_ORDER_ELECTRON` 指定 Electron，运行 `test/step-trace-live.browser.test.ts`。用应用侧点击和回执证明实际分支，分别核对循环内的起点、失败前的执行与未运行的步骤。

## 按真实回执执行后续步骤

- 设置 `RECEIPT_CONDITIONS_LIVE=1` 和 `INDEPENDENT_CHROME_EXE`，运行 `test/receipt-conditions-live.browser.test.ts`。用主页面和同源子页核对提交、显示、登记的实际顺序，再删除提交步骤。另验超过 4000 码点的结果、编辑宿主、隐藏副本、定位缺失和歧义。设置 `INDEPENDENT_ORDER_ELECTRON` 后可在受控 Electron 重复这些检查。
- 设置 `ATG_RENDERED_TEXT_ELECTRON`，运行 `test/receipt-conditions-guest.electron.test.ts`。使用主界面干扰记录和原生内嵌页独立状态，核对选择路径、循环次数、动作后置失败及实际按下和点击。未设置上述开关时真机测试跳过。
- 默认运行 `test/receipt-conditions-transport.test.ts`。在正常匹配、读取异常和迟到响应间对照。仅暴露快照的旧适配器仍能对可见节点做有限判断。
- 对嵌套编辑区分别核对内外层文字，整页不得读到两处输入。两条有效线索指向不同对象时，增加一条缺失线索也不能让脚本走备用分支。错误字段在执行前拒绝，不能在等待期内悄悄扩大范围。

## 应用内文件操作的目标归属

- `npm test -- test/office-action-ownership.test.ts` 在受控文档中解析[文件操作示例](../../examples/workbuddy-office-delivery.md)的真实条件和选择器。除完整文件名外，核对填写和发送的界面、菜单归属、联系人同名干扰、两文件共用面板、按钮名称冲突、分享记录与选中页签的关系。静态页面无法证明目标应用响应了点击。
- 设置 `GENERIC_OBSERVATION_LIVE=1` 与 `INDEPENDENT_CHROME_EXE`，运行 `test/draft-snapshot-fill-mcp.browser.test.ts`，通过公开 MCP 检查实际点击、提交次数及错误时停止的位置。菜单项的计数归属于被点击的菜单。受控页面不会创建云端文件或链接。
- 真机按授权逐组执行，先读目标文件和既有记录，再核对同一文件的结果。上传后要从资料库重开对照内容。分享要分别核对链接创建、记录存在和撤销结果。模板末组只查询记录。结果未确认时保留现场，不重发。

## 读取未知回执

- 默认运行 `test/read-text-contract.test.ts`，验证工具声明、两个 stdio 客户端共享工作台、并发读取、错误对象及读取失败。这里模拟页面布局，不能验证渲染效果。
- `test/read-text-interruption.test.ts` 用独立工作台断开连接并注入无效响应，检查读取失败、无自动重发与重新读取。`test/read-text-resources.test.ts` 模拟内嵌页求值，检查连续定位失败后无异常句柄积累。
- 设置 `READ_TEXT_LIVE=1` 和 `INDEPENDENT_CHROME_EXE` 后运行 `test/read-text-live.browser.test.ts`。主界面与同源子页各自提交一次，用独立观察到的随机回执、事件和另一界面不变证明读到了本次结果。另测编辑及隐藏内容、组合定位、字符截断、焦点、滚动与对象失效。
- 复用上述浏览器用例核对 Electron 时，另将 `INDEPENDENT_ORDER_ELECTRON` 指向受控 Electron 可执行文件。用例覆盖宿主透明后恢复、模态窗口前后同名结果、折叠详情和自定义组件属性的读取副作用。
- 设置 `ATG_RENDERED_TEXT_ELECTRON` 为受控 Electron 可执行路径后运行 `test/read-text-guest.electron.test.ts`。同时检查主界面和客页的默认选择、草稿与事件，避免两个同名结果区读串。真实产品中的上传、分享和其它业务需单独验收。

## 运行矩阵

### 整合回归

- 多窗口录制用真实 DOM 事件，分别延迟读取和回执。核对穿插点击、慢速填写、实时推送、停录回收与断线时已收到的历史。
- 在工作台经运行按钮检查等待中、已通过和未执行的空配图文案。分支组的状态不得出现在未选子卡中。
- 占用端口或发送非法端口，检查启动、连接和停止次数。用两个不同的浏览器端点模拟端口易主，确认关闭只到已验证的进程。跨平台启动替身提前退出或仅暴露后台任务时应拒绝接入。

### 文件选择

另测 Windows 独占读锁、非法引用的数组下标与路径脱敏、派发后丢失回执。锁定未选分支的文件时，前置操作计数必须为零。派发后未收到回执时，选择调用仅一次，运行状态应为结果未确认。

合成夹具文件和同名目录外文件使用不同内容。先经过公开 MCP 导入、打开，在没有目录时仍可查看。执行前验证整稿，未选分支缺文件也应阻止第一步。实际应用读取所选文件的名字、顺序和正文，记录 input、change 事件及提交次数。检查隐藏输入、多选、同名歧义、禁用和错误控件，核对软件内移除后的附件数和后置失败不重发。工作台经应用入口验证展示及导出，产物不得写入宿主绝对路径。

### 视觉判定失败

模拟明确的布尔结果、无截图、空图、缺失配置、服务异常、无法解析或缺少布尔结果。只有明确布尔结果可以选择分支。故障时两侧动作计数都应为零，普通断言保留可读失败原因。默认测试隔离用户配置与外部网络。

### 同一页面上的重复组件

在受控 Electron 内嵌页里同时创建普通按钮与开放组件中的同 ID 按钮，并在列表外放置另一个同类控件。脚本用祖先范围和目标名称打开第二项，分别观察宿主与内嵌页的按下、点击次数。若范围内两个控件同名或仅范围外名称相符，应拒绝派发。

使用两个独立组件，各自具有相同 CSS 标识的打开按钮。通过项目 MCP 读取快照并以脚本点击第二项。分别按可访问名称、测试标识和精确可见文字核对第二个对象。应用只应记录第二项收到一次按下与点击，截图只框住第二项。只指定歧义 CSS、两者同名、指定已失效的名称或悬停后改名时，失败步骤须可定位，两个对象均不得收到按下。另核对唯一 CSS 和同一文档内的旧稿。真实浏览器用例在 `GENERIC_OBSERVATION_LIVE=1` 下运行 `test/discovery-card-mcp.browser.test.ts`。

### 有上限的条件循环

通过 MCP 导入、打开、执行同一脚本。用可消耗的待办队列核对每轮先查再执行、假值退出、达到上限停止、零次跳过和后续动作。记录每次真实提交，区分未执行、条件读取失败、子动作失败。未选分支中存在无效条件时，前序动作也不能派发。另从工作台按钮添加、修改、移除条件，确认导出及重新导入后次数和条件与用户所选一致。

默认回归运行 `test/conditional-loop-mcp.test.ts`、`test/conditional-loop-editor.test.ts`。真实浏览器设置 `CONDITIONAL_LOOP_LIVE=1`，必要时用 `INDEPENDENT_CHROME_EXE` 指定浏览器。两项待办、上限四次时，首次运行接收两次可信点击，空队列重跑零次提交。

### 按测试层级运行

| 层级 | 默认 `npm test` | 真机（LIVE） |
|---|---|---|
| 单元 / 集成前基础层（1–12 号文件） | ✅ 全跑 | — |
| `webview-cdp` 的 mock 部分 | ✅ 全跑 | 其真机用例需 `CODEBUDDY_LIVE=1` |
| 集成 / 系统 / 录制（13–17 号文件） | 运行离线契约检查，跳过各自的真机部分 | 依目标和夹具启用 `CODEBUDDY_LIVE` 或 `WORKBUDDY_LIVE` |

**目录约定**
- `test/fixtures/`：预期结果说明文件（`*-expected.md`），被集成测试读取作对照契约。
- `test/reports/` 供部分显式启用的真机检查或诊断使用。默认回归无需预建此目录，不向其中写入。

---

## 1. 单元测试（默认全跑，不依赖靶机）

### `test/cdp.test.ts` — CDP 适配层接口契约
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| listTargets 返回 page+webview | 验证 `listTargets()` 覆盖两类目标 | 结果同时含 `type==='page'` 与 `type==='webview'` |
| selectTarget 切换 webview | 调用 `selectTarget('wv1')` | adapter 调用记录含 `'select:wv1'` |
| 真实连接冒烟（`describe.skip`） | 永久跳过的占位，未用环境变量 | 默认不执行 |

### `test/assert.test.ts` — 断言引擎各 kind（M1 执行器）
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| textContains 命中 | snapshot 含 `'Welcome Dashboard'` | `r.passed===true` |
| textContains 未命中 | snapshot 仅 `'Login'` | `passed===false` |
| exists 命中 | `query` 返回非空 | `passed===true` |
| 未知 kind 抛错 | `kind:'unknown'` | `rejects.toThrow(/kind/i)` |

### `test/visual.test.ts` — M2 可视化接口 + 视觉 kind 注册
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| screenshot 返回非空 Buffer | mock 适配器截图 | `Buffer.isBuffer` 且 `length>0` |
| screenshot 选项透传 | 传 element/target/fullPage | 实际入参与期望值完全相等 |
| locateVisual 返回视觉位置 | 调 `locateVisual` | 含 `{x,y,width,height,visible}`，`visible` 为布尔 |
| 两个视觉 kind 已注册 | `elementVisibleInViewport` / `screenshotMatches` | 均为 function，可调用 |
| runAssertion 分发视觉 kind | 传视觉 kind | 返回含 `passed` 的结果，不抛未知 kind |
| SerializedNode 携带 rect/visible | 编译期契约 | `n.rect?.width===1`、`n.visible===true` |

### `test/assert-real.test.ts` — 真实断言判定（消除"假绿"，M1.5）
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| titleIs 命中/不匹配 | `eval('document.title')` 分别返回 `'Demo Login'`/`'Other'` | `passed` 依次为 `true`/`false` |
| urlMatches 正则命中 | `href` 含 `/home`，`value:'/home$/'` | `passed===true` |
| urlMatches 包含比对 | `href` 含 `'login'`，`value:'login'` | `passed===true` |
| expr 真/假 | `eval` 返回 `1+1===2` / `1>2` | `passed` 为 `true`/`false` |
| visible 命中且可见 | 节点 `visible:true` | `passed===true` |
| visible 命中但隐藏 | 节点 `visible:false` | `passed===false` |
| visible 无匹配节点 | snapshot 为空 | `passed===false` |

### `test/path.test.ts` — Windows 路径归一化回归护栏
> 捕获 `new URL().pathname` 产出 `/D:/` 伪 POSIX 路径 + cwd 拼接导致双重盘符 ENOENT 的 bug。
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| 标准绝对路径 | `resolveAssetPath` | 以 `/` 或 `盘符:` 开头，不匹配 `/[A-Za-z]:/` 与双重盘符 |
| 可创建并写入 | dirname 后 mkdirSync+writeFileSync | 不报 ENOENT，`existsSync` 为真、读回内容正确 |
| basename 正确 | — | 返回 `'codebuddy-expected.md'` |

### `test/model.test.ts` — 步骤模型与脚本导入/导出（M1 验收 §8-2）
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| 合法 click 步骤字段 | 构造 step | 含 `id/type/locator.name/source` 且正确 |
| 断言步骤携带 value | `textContains` | `expect.kind==='textContains'`、`value==='Welcome'` |
| 步骤可带 target | 指向 webview | `step.target==='webview-settings'` |
| 导出→导入往返一致 | `exportScript`→`importScript` | `toEqual(sample)` |
| 非法 schema 抛错 | `importScript` 坏数据 | 抛 `/schema/i` |
| 缺 steps 抛错 | `importScript` 无 steps | 抛 `/steps/i` |

### `test/recorder.test.ts` — M3 录制采集器（Recorder）
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| 单事件→单 Step | record 一个 click | 字段与模型一致（type/target/source/locator） |
| 累积顺序 | click→fill | 类型数组 `['click','fill']`，fill 值 `'你好'` |
| size / reset | — | `size===2`，`reset()` 后 `size===0` 且 `toSteps()` 空 |
| buildScript 合规 | — | `schema===SCRIPT_SCHEMA`、含 `app.name/version/note` |
| assert 事件补丁 | assert 事件 | `params.assertion` 含 `{kind:'exists', locator}` |

### `test/cli.test.ts` — CLI 入口（runCli）
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| 成功路径 | 正常 stub 跑 demo 脚本 | `res.ok===true` |
| 失败路径 | click 抛错 | `res.ok===false` 且 `res.failedStepId==='s2'` |

### `test/executor.test.ts` — 步骤执行器（runScript，M1 验收 §8）
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| fill+click 映射 | mock adapter 跑步骤 | `calls` 等于 `['fill:admin','click']`（顺序与映射正确） |
| assert 失败抛结构化错误 | assert 失败 | `rejects.toMatchObject({stepId:'s1'})` |

### `test/editor.test.ts` — M3 ScriptEditor 不可变编辑 + 录制回放闭环
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| insert 不改原对象 | insert 到位置 | 原 `steps` 仍长 2，新序 `['s1','s3','s2']` |
| remove 按 id | — | 剩余 `['s2']` |
| update 合并补丁 | 改值 | 新值 `'root'`，原对象仍为 `'admin'`（不可变） |
| move 重排 | — | `['s2','s1']` |
| load 校验非法 JSON | `load('{ not json')` | 抛 `ScriptError` |
| roundTrip 等价 | 导出→导入 | `back` `toEqual(base)` |
| 录制脚本可回放 | Recorder→runCli | `res.ok===true` |
| 编辑后仍可回放 | 插入 fill 前置 | `res.ok===true` 且 `steps` 长 2 |

### `test/webview-cdp.test.ts` — M2 方案 C：webview 内层 context 可达
| 用例 | 测试内容 | 期待结果 | LIVE |
|---|---|---|---|
| 列出 contexts 并识别内层 UI | 推送 ctx1(默认)/ctx3(内层) | `findUiContext()===3` | 否 |
| evaluate 转发内层 | — | 返回值 `'你好'` 且 `capturedCtx===3` | 否 |
| 填写富文本 | 应用允许、取消、重定向焦点或在微任务中改写 | 允许时只编辑指定对象一次。拒绝或改写时返回失败。 | 否 |
| 原始 target 建 WebviewCdpTarget | 带 webSocketDebuggerUrl | entries 长 2、类型 page/webview | 否 |
| Electron 原生内嵌页编辑 | 自有实例，宿主有焦点，内嵌页存在两个编辑区 | 替换、清空、恢复的值均严格读回，可信输入各一次。邻居和宿主零写入。 | `ATG_RENDERED_TEXT_ELECTRON` |

### `test/targets.test.ts` — CDP target 分类（iframe→webview 偏差修正）
| 用例 | 测试内容 | 期待结果 |
|---|---|---|
| page 保持 | `type:'page'` | `'page'` |
| iframe 归 webview | `type:'iframe'`（真机偏差点） | `'webview'` |
| worker/other 透传 | `type:'worker'` | `'worker'` |
| 无 type 回退 | 缺 type | `'page'` |

---

## 2. 集成 / 系统 / 录制测试（LIVE 门控）

> 真机用例连接已启用调试端口的目标应用。使用项目 MCP 的 `launch-target` 时以返回的端口为准。未开启对应 LIVE 变量时仅运行离线用例。
> 可用跨平台入口 `node scripts/launch-target.mjs --name codebuddy --port 9222` 或 `--name workbuddy --port 9233` 准备独立实例。

### `test/integration-codebuddy.test.ts` — CodeBuddy 真机（端口 9222）
| 用例 | 测试内容 | 期待结果 | LIVE |
|---|---|---|---|
| 步骤1 连接+枚举多 webview | 连 9222 | `targets.length>0`、`pages.length>=1` | 是 |
| 步骤2 主窗快照非空 | `snapshot()` | 节点数 `>0` | 是 |
| 步骤6 标题断言 | `document.title` | 含 `'codebuddy'` | 是 |
| 步骤4 截图非空白且落盘 | `screenshot({savePath})` | 字节 `>0` 且 `existsSync` 真 | 是 |
| 步骤5 侧栏可见且在视口 | `locateVisual({name:'侧栏'})` | `visible===true` 且 `inViewport===true` | 是 |
| 契约自查 | 读 `fixtures/codebuddy-expected.md` | 文件非空且含 `'预期'`（默认跑） | 否 |

### `test/integration-workbuddy.test.ts` — WorkBuddy 公开 MCP 真机
| 用例 | 测试内容 | 期待结果 | LIVE |
|---|---|---|---|
| 识别目标 | 主窗口身份、品牌和新建任务控件 | 错误软件和只有同名标题的窗口不能通过操作前检查 | 否 |
| 从维护稿选组 | 从当前 WorkBuddy 稿提取定时任务组 | 保留该组的全部步骤；缺少该组时报错 | 否 |
| 解析端口 | 默认值、有效覆盖值和非法端口 | 默认连接 9233，显式值使用实际端口，非法输入在连接前报错 | 否 |
| 主窗口截图 | 用标准输入输出 SDK 连接项目 MCP，调用 `page.screenshot` | PNG 有可见颜色变化，落盘内容与返回的图像一致 | 是 |
| 定时任务搜索 | 默认在具备已暂停分组的账号上回放完整搜索流程 | 无匹配提示出现在结果区，清除后列表和新建任务页恢复 | 是 |
| 更多操作（交互专项） | 设置 `WORKBUDDY_MENU_INTERACTION=1` 后检查展开、错误起点和收起 | 验证指定菜单的可见状态，此用例只覆盖菜单交互 | 是 |
| 旧版内嵌编辑器 | 在有该界面的实例上设置 `WORKBUDDY_EMBEDDED_EDITOR=1` | 已枚举的 webview 中能读取可见输入框 | 是 |

运行命令和各场景的起始条件见[WorkBuddy 真机测试说明](../../test/fixtures/workbuddy-expected.md)。

### `test/integration-recording.test.ts` — M3 真机录制监听
| 用例 | 测试内容 | 期待结果 | LIVE |
|---|---|---|---|
| fill+click 被捕获并回放 | 注入受控元素→`startRecording`→`fill/click`→`stopRecording` | `events.length>0`、含 fill+click、`fillEv.locator.name==='rec-input'`、`value==='你好'`；经 `runCli` 回放 `res.ok===true` | 是 |

### `test/integration-dynamic-webview.test.ts` — M3 动态 target 自动注入
| 用例 | 测试内容 | 期待结果 | LIVE |
|---|---|---|---|
| 监听激活 + 注入覆盖全部已枚举 target | 独立浏览器级 CDP 监听 `Target.targetCreated`；`startRecording` 后检查 | `targetCreatedCount>0`（监听在跑）、`before.length>0`、每个已枚举 target `eval('!!window.__recInstalled')===true`、能录到主 target 的 click（`target` 非空） | 是 |

### `test/system-record-replay.test.ts` — M3 系统闭环
| 用例 | 测试内容 | 期待结果 | LIVE |
|---|---|---|---|
| 多 target 录制捕获主 page 交互 | 注入受控元素→录制 fill/click | `events.length>0`、含 fill+click、`fillEv.locator.name==='rec-input'`、`value==='你好系统测试'`、`fillEv.target` 非空 | 是 |
| 导出→导入→回放全链路 | 录制→`exportScript`→`importScript`→`runCli` | `reloaded.steps.length===script.steps.length`、回放 `res.ok===true` | 是 |

---

## 3. 汇总表

| 文件 | 用例数 | LIVE | 主题 |
|---|---|---|---|
| `cdp.test.ts` | 3（1 skip 占位） | 否 | CDP 适配层接口契约 |
| `assert.test.ts` | 4 | 否 | 断言引擎各 kind |
| `visual.test.ts` | 7 | 否 | M2 可视化接口 + 视觉 kind 注册 |
| `assert-real.test.ts` | 9 | 否 | 真实断言判定（消除假绿） |
| `path.test.ts` | 3 | 否 | Windows 路径归一化回归 |
| `model.test.ts` | 6 | 否 | 步骤模型 + 脚本导入/导出 |
| `recorder.test.ts` | 5 | 否 | Recorder 采集器 |
| `cli.test.ts` | 2 | 否 | CLI 成功/失败返回 |
| `executor.test.ts` | 2 | 否 | 步骤执行器映射 + 断言失败抛错 |
| `editor.test.ts` | 8 | 否 | ScriptEditor 编辑 + 录制回放 |
| `webview-cdp.test.ts` | 8（1 项独立 Electron） | 部分 | M2 方案 C webview 内层 |
| `targets.test.ts` | 4 | 否 | CDP target 分类偏差修正 |
| `integration-codebuddy.test.ts` | 6（5 LIVE + 1 自查） | 是 | CodeBuddy 真机 + 可视化 |
| `integration-workbuddy.test.ts` | 7（3 离线、2 默认真机、2 专项） | 是 | WorkBuddy 主界面截图与定时任务搜索；菜单交互、旧版 webview 分别按需启用 |
| `integration-recording.test.ts` | 1 | 是 | M3 真机录制→回放 |
| `integration-dynamic-webview.test.ts` | 1 | 是 | M3 动态 target 监听与注入 |
| `system-record-replay.test.ts` | 2 | 是 | M3 系统闭环 |

本节记录早期 17 个文件的测试清单。当前离线回归通过 `npm test` 执行，真机分组与启动条件见各软件对应的用例说明。

### 预览与执行的界面和对象一致性

在主页面和内嵌页放置同名按钮，先读取内嵌页，再通过共享会话向已连接工作台打开未执行稿。查看省略目标与明确指定内嵌页的两步截图，核对画面、观察游标及未执行状态。增加第二个主页面后，未指定目标不得猜测或套用最近观察画面。通过工作台修改步骤后也须遵守同一条规则。延迟首步返回，保存第二步的新定位，再核对导出图对应新定位且后续未编辑的步骤仍可补图。分别在截图返回前后删除步骤，导出稿不含该步或它的截图。纯计时步骤即使被旧版工作台列入截图计划，执行期间也不请求画面。

给标题、地址和表达式断言或等待附带一个旧控件定位，核对页面预览和成功、失败配图均不框该控件。用有定位的元素条件和带后置检查的动作作对照，检查有效的框仍存在。

### 同名下拉框

两个区域内设置同名可见原生下拉框，分别记录实际选项、input 和 change。仅按名称或宽 XPath 选择时应失败且两边不变。用结构定位第二个控件后只改变该控件。另测同名隐藏副本与重复操作，确保从不把每次调用的事件对重复派发。

### 截图断言选择对象

在主页面、同进程 iframe 和原生 Electron 内嵌页内分别放两枚同名按钮，颜色可辨。原生页面另测 CSS 与 XPath 指向不同对象、宽 XPath 加唯一测试标识。给定第二个按钮的结构范围和共同语义，解码元素截图核对像素，并用其中一个对象的图验证另一个对象不能误通过。省略结构范围、指定不存在的范围或相互矛盾的线索均不能取得其他对象或整窗图。保留唯一匹配和已有精确定位对照。

### 导入历史图后运行编辑稿

载入多个带不同图片的步骤，编辑后一个目标并删除另一项。让第一步失败，使后几步未执行。通过共享会话核对实际发出的运行稿、恢复后的当前截图、再次导出稿。被删图不存在，改过的定位只有新图或缺图，保留步骤的图仍在。另以 note、app、schema、steps、createdAt、__proto__ 等合法编号对照普通编号，分别核对整稿、侧车、未带图脚本和服务端回读。

### 公开工具说明与可执行示例

从实际 MCP 列表读取截图、停录、取步骤的说明，按说明传目标和高亮条件，核对实际收到的对象字段。读取停录事件和转换后的步骤，用步骤数组组成完整脚本再导入。工具名称、示例参数与实际结果对象均要匹配。

### 正常退出需要时间的客户端

控制已核验的浏览器端点立即答复或关闭后断开连接，模拟主进程在请求发出 4 秒后才正常退出，应等待真实退出且不调用终止。另测正常退出期限耗尽、一次终止发出后第 4 秒才确认退出、终止回报已发但进程始终未退出。跟踪关闭次数、句柄调用次数和结果，保留已退出、端点易主、无法接入的短路径。真实应用核对停机前后的进程与监听端口。

### 同名控件的可见状态

用相同角色、可访问名称和不同正文的两个按钮，互换隐藏与可见项的顺序。用断言、读框、等待期间插入和截图检查指向，验证隐藏状态文字不会使检查通过，所有观察零点击。只留隐藏项时检查存在、不可见且不画框。再比较多个可见项与显式 CSS、XPath 多匹配时拒画。另测折叠祖先、透明插槽和共享多层祖先的一批同名按钮。逐步增大按钮数量和祖先深度，对比样式读取次数。

### 快照与单对象的可用状态

用原生禁用按钮、ARIA 禁用的原生和自定义按钮、禁用字段组里的按钮、首个图例中的例外和普通可用按钮，逐项对照快照与单项查询的可见和启用值。同时检查没有点击事件。

### 按角色和名称点击时排除透明副本

在浏览器的不同位置放置同名、正文和业务结果不同的按钮。分别让透明副本在前、在后，另测全部可见、只有透明项。由公开 MCP 运行完整点击脚本，独立核对收到的可信指针按下和点击、实际写入的业务文字与工作台保存的点击配图。歧义或无可见候选时零按下、零写入，工作台终态不留错误配图。悬停后切换对象或出现第二个可见同名项时，确认悬停已发生但没有按下。初始禁用的对象在等待期内恢复时，应能完成一次操作。等待期间替换对象、悬停后祖先声明 ARIA 禁用，即使值使用大写也不得按下。

### 内嵌页先于主页面出现

用原生内嵌页在前的真实 Electron 和可控的目标列表，比较公开清单标记与默认读取到的对象。复查首个页面无法绑定、探测后续页面时首个页面关闭、多个普通页面、仅内嵌页、目标刷新等情形。检查标记唯一且不改变顺序，核对内嵌页原有会话释放。

### 公开工具访问同源子页面

主页面、同源和跨源子页面各放一份相同操作。先确认原生目标列表缺少这两个子页面，再由公开工具列举、刷新并核对唯一可操作的同源子页面。核对局部截图尺寸与框位、填写内容、延迟结果、可信按下与点击。用无目标步骤核对主页面，同时确认另外两份表单无写入。移除子页面、原位置重建同名同址对象，旧 ID 读取及提交均应失败，新 ID 可读取。同一 Frame 导航为跨源内容时，刷新前后的旧稿均不能向它提交。

[真实 Chrome](../../test/independent-same-origin-frame-live.test.ts) 通过 `SAME_ORIGIN_FRAME_LIVE=1` 与 `INDEPENDENT_CHROME_EXE` 运行。[受控探测](../../test/independent-frame-discovery.test.ts) 中让一个 Frame 永不应答，验证其它目标能及时返回、多次刷新只占一个在途请求、迟到结果不回填。交替提供和省略原生清单，检查重建对象不会复用旧 ID。

## 连接、动作回执和录制成本

- [连接恢复](../../test/independent-capture-connection.test.ts)与[排空顺序](../../test/recording-history-contract.test.ts)核对拒绝发生在写入会话之前。换客户端或重新连接后，分别检查点选不触发业务、录制只触发一次、上轮稿件未被抹掉以及停止时的在途事件。
- [内嵌界面](../../test/independent-guest-unknown.test.ts)用本地 WS 对端按实际请求中断。分别检查只读、按下前、按下后、释放后和选择变更时的真实事件、错误、会话终态与后继动作。传输故障覆盖断线、在线无回复、空响应和缺失远程求值结果。以有类型的空返回值和明确拒绝作对照。另用[传输生命周期](../../test/independent-webview-lifecycle.test.ts)检查输入、超时和迟到响应。
- [空闲开销](../../test/independent-record-idle.test.ts)用页面自有监听和定时器作对照，跨两轮检查根节点扫描和点击次数。[工作台录制](../../test/independent-cfg-append-cost.test.ts)从操作入口核对平铺追加、已挂载节点复用、输入合并、选中、逐步配图和最终稿。统计的是 DOM 挂载量，不代表全部录制耗时。
- 这些用例使用受控页面，部分路径经过真实本地 WS 和 stdio。不能据此推断其它渲染器的转发行为或所有软件的运行成本。

## 原生内嵌界面与子页发现

[Electron 订单](../../test/scoped-exact-click.electron.test.ts)在原生内嵌页出现、移除及主界面尚有同源子页时核实可操作目标、局部截图与提交次数。子页名称和文档标题可以不同，不能按同名标题认定业务身份。[发现边界](../../test/independent-frame-discovery.test.ts)覆盖慢响应、恢复、同名替换和临时句柄释放。

## 开录后出现的同源子页

[仓库订单录制](../../test/dynamic-same-origin-recording.browser.test.ts)开启 `GENERIC_OBSERVATION_LIVE=1`，同源访问另开 `SAME_ORIGIN_FRAME_LIVE=1`。用 `INDEPENDENT_CHROME_EXE` 指定 Chrome，或设置 `INDEPENDENT_ORDER_ELECTRON` 指向 Electron 可执行文件以改用隔离的隐藏窗口。开始录制，打开订单，立即点击子页按钮，再返回主界面归档。逐条比较真实回执、录制事件、步骤稿和导入回放结果。核对停录后不再读输入框，新一轮无旧值。分别在预先观察过子页和直接点击的场景保存。核对立即关闭、两层一起移除、跳转到同名按钮页面、主窗口重载后的实际提交、两份稿件中的原对象和顺序。反复打开后验证列表收回旧对象。换成同名子页或跨源文档后，用旧稿操作必须失败且各方无新回执。

## 同源子页的显式计时

[显式计时回归](../../test/independent-same-origin-frame-live.test.ts)先完成一轮计时和提交，不刷新清单即同名替换或导航到跨源文档。旧稿应在计时处失败，三处表单均无新增操作。另测无目标计时。

## 录制失联与组合定位

[录制失联](../../test/recording-connection-loss.browser.test.ts)启用 `RECORD_STOP_LIVE=1`。[组合定位](../../test/combined-action-target.browser.test.ts)使用 `GENERIC_OBSERVATION_LIVE=1` 与 `INDEPENDENT_CHROME_EXE`，另设 `ATG_RENDERED_TEXT_ELECTRON` 则改用独立 Electron，分别执行。

- UC-05 保持应用打开，先空闲超过 5 秒，核对真实输入仍能录入。切断控制连接后 5 秒，分别在主页面与同源子页输入、失焦，独立观察读值次数和定时器，预期均为零。重连仅收集新一轮动作。断线前确认存在尚未送达的事件，断线后它们应被清除。迟到的首次安装不能开录。切断控制端并保留浏览器侧套接字，刷新后主、子页不应恢复读值或轮询。另核对正常停录的最后编辑。
- UC-03、UC-09 两个组件使用同一标识，前插同标识异名项后仍应只命中指定名称的对象。核对实际操作对象、次数、回执和停止位置。相同线索有多个可见对象、名称失配或悬停改名时均须零派发。仅有透明输入框、聚焦后改名时零写入，另有同名可见输入框时仅可写入可见项。核对标签在悬停或聚焦期间改绑、富文本子节点进入新编辑区域后不会触发错误对象。区分普通页面、同源子页和独立内嵌页的覆盖范围。

主页面、同源子页分别以相同 XPath 查找订单。在仅匹配 B 时，保存的配图、真实按下、点击和业务回执均指向 B。让 A 也具有完全相同的可见文字和名称，要求错误指向本步骤、无候选误标、零按下且无回执。检查失败现场图、错误说明及其框。另测预拍后同名对象替换、悬停改名和清空可选角色、名称后的唯一匹配。对照菜单图标所属操作改名、输入式按钮改字、提交按钮改变目的地或提交值、唯一的目标禁用而同名候选在先。

对话交付的文件已失效但有同名页签、工具栏时，检查真实预览状态并在打开分享菜单、上传前失败。对照正常交付、可见的其他文件与无关会话文字。个人资料库只操作本区域的搜索框，验证完整文件名、位置和本次代号摘要。重复匹配时停止，不能点入同名文件或把单条命中说成已打开。把同名链接放在资料库之外，把同名结果放在备注弹窗里，确认两者都无法让查询成功。搜索层未关时，不能切换任务或触发分享。

在隔离环境运行 `test/stalled-paint-click.browser.test.ts` 和 `test/stalled-frame-evidence.browser.test.ts`。Chrome 设置 `INDEPENDENT_CHROME_EXE` 和 `GENERIC_OBSERVATION_LIVE=1`。Electron 设置 `INDEPENDENT_ORDER_ELECTRON` 指向测试程序。两者均另设 `STALLED_FRAME_EVIDENCE_LIVE=1` 启用配图用例。

停绘点击分别核对动画帧是否推进、页面是否仍可查询和真实鼠标能否触发业务。检查接收元素、可信按下与点击次数、回执和失败步骤。稳定的可用对象应仅操作一次，持续移动、被遮挡或禁用时应零按下。将真实鼠标移入回执也停滞的情况单列，确认步骤在按下前失败，页面恢复且移入回执迟到后仍无按下。另查普通前景滚动、悬停换对象、主页面和同源子页。对子页高于窗口但操作对象完整可见的场景，验证能直接点击。独立检查固定定位和缩放容器内的按钮是否四角可命中，验证停绘时仍能操作。唯一 CSS 对象或其所在内嵌页悬停后变透明，验证实际变透明且没有收到按下。区分停帧模拟与真实客户端，软件后续业务结果需另行核对。

将同源子页面的动画和定时器一起暂停，分别核对能通过和应失败的元素断言。解冻之前就应返回原结果，子页内高亮已移除，可见性观察已停止，恢复后不得再产生额外动作。

工作台刷新时，测试用新的页面与连接判断恢复是否完成。旧连接的查询和固定睡眠时间不能证明新页面已经就绪。先核对目标步骤与运行按钮，再以刷新前后的同一步失败标记、相同失败原因、一次回放请求和一次模拟保存为准。用新连接回复独有的标题证明页面已处理本次查询。

## 独立窗口变化

[默认目标复验](../../test/live-default-scope.browser.test.ts)使用独立 Chrome 和 stdio MCP。仅观察过 A 时另开 B，包括 B 的首次请求仍在等待响应的情况。多窗口省略目标应在按下前停止。核对两窗的真实按下、点击、业务记录和后继步骤。分别验证显式 A、B 和纯计时。先列出两个窗口再关闭 B，下一轮应恢复原 A。另在执行中途打开 B 和请求观察，确认进行中的动作仍归 A，同稿再次启动时按新现场拒绝。设置 `GENERIC_OBSERVATION_LIVE=1` 和 `INDEPENDENT_CHROME_EXE` 启用。

## 原生模态和操作对象

对照 [UC-02](../requirements/requirements.md) 和 [设计 §5.47](../design/electron-coverage-and-replay.md)。在独立 Chromium 设置 `GENERIC_OBSERVATION_LIVE=1` 和 `INDEPENDENT_CHROME_EXE`，运行 `npm.cmd test -- test/modal-observation.browser.test.ts test/modal-operation.browser.test.ts test/select-file-live.test.ts --maxWorkers=1 --minWorkers=1`。附件组另有受控 Electron 开关。统计时将关闭开关的测试单列。

- [观察](../../test/modal-observation.browser.test.ts)对照真实指针命中、快照和单对象结果。背景可以可见，同时应标为未启用。对照并排面板、普通对话框、层叠次序、关闭恢复和宿主对子页的影响。
- [操作](../../test/modal-operation.browser.test.ts)走公开 MCP。在前后两层设置同名、异名和仍然歧义的控件。检查实际字段、回执、事件顺序和次数、框体开关、失败步骤及后继步骤。覆盖在悬停、聚焦和输入期间新出现的弹窗。拒绝动作不能靠暂时关闭弹窗实现，也不能把按下前失败误报为已提交。
- [文件](../../test/select-file-live.test.ts)用合成附件区分前后两个上传控件。核对文件名、内容、输入与变更事件，确认失败时没有继续发布。用非模态和关闭后的正常交接排除一律拒绝。
- 模型复核用同一份旧稿和新版本的空班次，先验证自主探索及整稿执行，再核对交付稿能否从全新初态完成同一批业务。两次各自检查重复执行前后的业务记录。仅凭工具成功或步骤全部变绿无法证明没有漏掉写入。

### 默认回归的诊断记录

由 [Vitest 全局准备与收尾](../../test/helpers/report-lifecycle.ts) 创建本次运行专用的系统临时目录，[用例辅助函数](../../test/helpers/temporary-reports.ts) 为每个实际运行的套件分配子目录。关闭测试工作进程后统一回收。清理前核对原目录身份，发现替换则保留新路径并报错。显式指定 `DEFAULT_CONTEXT_RUN` 时按原约定保留指定的诊断结果。

复验时分别用两个进程和两个线程并发写入同名文件，一侧完成，另一侧故意失败。成功侧读回自己的内容，原有用户文件保持不变。再分别令 `beforeAll`、`afterAll` 抛错，检查根目录被回收。另以同名替代目录验证拒绝误删。强制终止测试主进程可能跳过收尾。

[录制事件归属](../../test/independent-runtime-owner.test.ts)通过另一条工作台连接检查仅收到一次来自本次会话的正确录制事件，并在停录后复查历史和推送次数。去掉推送、重复发送或改成旧目标时均须失败。该案例没有模拟旧客户端迟到的全部事件。

### 浏览器测试配置的归属

[独立 Chrome 夹具](../../test/owned-chrome-profile.test.ts)覆盖普通和带缩放的两种入口。默认验证启动同步抛错、子进程就绪前退出，以及原路径被新目录替代。检查原始错误、目录和相邻文件，重新使用旧路径再停止也不能删新文件。设置 `INDEPENDENT_CHROME_EXE` 后另跑两项真实 Chrome 正常退出。实测 Chrome 159 共八项通过。

两个入口共用一套资源管理。连接前复查目录归属，用该浏览器自己的 WebSocket 路径建立连接。关闭后核对进程和端口，再按启动时的目录身份回收。退出未确认时保留目录并报告，后续可以再次停止。

## 测试本身的复核

独立审计只读需求和测试，筛查了与 Git 版本 `9a000cd` 同一范围的 220 份测试文件和 51 份配套代码。下表是深入阅读后识别的可漏判场景。它们限定测试能支持的结论，不单凭这些推演认定软件已经发生同类故障。

| 范围 | 现有证据的局限 | 后续必须排除的反例 |
|---|---|---|
| 实例退出 | [真机收尾](../../test/electron-reliability-live.test.ts) 中访问失败不能证明退出 | 调试端口关了但主进程仍在。用独立进程身份与退出信号确认。 |
| 业务稿 | [搜索与维护稿](../../test/integration-workbuddy.test.ts) 中组名、起点和终点未必能排除空跑 | 检查进入列表、筛选、无匹配和恢复的顺序。脚本换成等待时必须失败。 |
| 取消提交 | [周报观察](../../test/helpers/workbuddy-flow-observer.ts) 受过滤与折叠影响 | 记录被隐藏不能证明零创建。用独立计数验证，否则标记未知。 |
| 恢复 | [草稿续跑](../../test/draft-snapshot-fill-mcp.browser.test.ts) 不能从任意失败 ID 恢复 | 发送后断线先查状态。只恢复已确认可重复的观察步骤，检查只写入一次。 |
| 重载 | [样品室核验](../../test/fixtures/versioned-sample-room/verify.cjs) 读取当前文档记录 | 刷新会重置账本。跨重载测试要用文档外观察器，或中止当轮判定。 |
| 进度 | [线性回执](../../test/independent-summary-deadline.test.ts) 不能将后步失败当成前步已运行的充分证据 | 后段预检失败时前步零派发，刷新后仍无成功记录。 |
| 目标身份 | [可见性](../../test/independent-observation-states-live.test.ts) 中需区分普通隐藏副本与失效的原生编辑区域 | 控制原始宿主可见性，分别增加隐藏副本和可见同名项，按真实可交互对象判定。 |
| 截图 | [图片检查](../../test/helpers/live-window-screenshot.ts) 的文件存在与非单色只证明得到图像 | 旧图和其它窗口也能通过。使用当前文档特有标志、区域和框位复核。 |
| 录制次序 | [录制整稿](../../test/independent-electron-recording.test.ts) 的最终字段与次数不保证提交时正确 | 独占空会话，先切换到不同稿再导入。核对完整顺序和提交瞬间的内容。 |
| 录制遗漏 | [停录](../../test/recording-coverage-ui.test.ts) 的空数组替身不能证明已有步骤被保留 | 在非空多步录制中引入一个无法记录的动作，核对提示、保留顺序及导出。 |

## 轻量模型与跨应用验收

每次原子交付记录改变的任务与受影响路径，每次集成用合并后的版本重跑完整任务并检查组间衔接。以实际应用和版本、角色、操作方式为单位记录试验，复用同一份稳定的任务定义。无法开展的检查写明原因。

1. 预先用独立用户路径确定已知可达任务集合、测试样例、禁止动作、可观察终态、允许的写入次数、失败情形及允许的调用和时间预算。可参照官方用户指南，不能仅用待测模型自己找到的任务作分母。记录未核实入口。应用或模型对照时保持相同任务、初态、数据和预算。
2. 轻量模型使用全新上下文。探索与成稿分开计分。用一份全新、符合脚本前置的测试数据独立回放交付稿，再在同一状态复跑，分别检查首次效果和重复写入。缺少独立初态时，明确整稿尚未验证。仅提供目标、权限、操作 Skill、公开 MCP、样例数据，维护任务另给旧稿。隐藏应用源码、测试、判据、答案和其它模型的操作记录。新功能要求自行发现再成稿。把需要人工提示或借其它工具才完成的任务单列。核对脚本能导入、展示、执行，更新旧稿时保留未变化的业务。
3. 使用不同界面结构，含同名对象、延迟结果或操作后新增入口。分别跑直接界面和应用内委托。用独立观察者对照对象身份、动作先后、分支、真实回执和写入次数。删除关键动作后仍能通过、改点别处、重复提交、无依据报告完成均判失败。需要重载时，证据必须能跨重载保存或检测到重载并将本轮判无效。
4. 按任务记录已知可达、已发现、已成稿、独立验证成功各自数量和遗漏名称。给出已验证成功数除以已知可达数，以及核实正确数除以声称成功数。分母为零或范围未知时给出事实，不给百分比。统计调用总数、无状态变化的重复读取、失败重试、人工提示、耗时及每个成功任务的调用成本。对照同负载基线说明差异。无预算或对照时只列实测值。
5. 用可重复的隔离样例在同一业务状态再执行，核对新增写入为零。模拟提交后丢失回执，禁止自动重发。对固定可达任务，漏项判覆盖不通过，错报或额外写入判正确性不通过，超过预设预算判效率不通过。缺少预算与可比基准时效率未验证。不同布局只能说明布局差异，跨应用通过至少需要两个独立 Electron 软件的实际结果。不同样本和多轮分别记录，单次成功不能证明稳定性。原子阶段按改动覆盖，集成还需完整串联、换版本维护以及跨应用验证。结果写入现有验收文档，移除调试材料。

### 普通页面回退身份

[同名窗口回放](../../test/independent-fallback-identity.test.ts)模拟原生枚举不可用，按各自接收的实际操作计数。重排后仍应只提交原窗口。关闭、同名重建时，无论是否刷新都拒绝旧标识并保留其它页面的可用性。若首个页面在读取后续页面标题时关闭，发布的主标记只属于仍存活的普通页面。无需目标的步骤仅在可确认的唯一主页面提交。

### 探针与脚本中的视口判断

[视口断言对照](../../test/independent-viewport-mcp.test.ts)建立两个同名按钮，交替改变顺序和屏内位置。使用同一个定位器单独断言并执行整稿，分别与真实布局比较。可见与离屏两种结果均不应派发点击。默认测试使用真实 stdio、WS 和受控 DOM。设置 `GENERIC_OBSERVATION_LIVE=1` 和 `INDEPENDENT_CHROME_EXE` 可验证浏览器布局。
