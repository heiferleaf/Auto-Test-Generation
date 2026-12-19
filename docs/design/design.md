# 测试步骤中台 — M3 软件设计

> 配套：`docs/requirements/requirements.md`（产品目标与用例）、`docs/architecture/architecture.md`（技术选型与模块边界）、`docs/design/visual-mask-ui-spec.md`（工作台交互基线）。
> 本文维护执行契约。2026 年 11 月的独立审查发现部分设计没有满足需求，遗留问题见[复核范围](../audit/2026-11-21-open-requirements.md)。目标与失败归属见[专项设计](target-identity-and-failure-subject-20261106.md)。变更遵循[回放设计](electron-coverage-and-replay.md)和最新工作台时序，遇到冲突以确认的需求为准。

## 从主界面打开详情子页

Script 的叶步骤和 if、while 条件可把 `target` 写成 `{"frameText":"订单 A17"}`，可选的 `timeoutMs` 只限制首次找页。字符串仍表示当前会话的精确编号，省略仍取运行起点的唯一主界面。条件的目标不下传给子步骤。工作台展示并保留业务行，运行时按实际绑定的页面配图。调用单步观察工具时仍使用当前 targetId。详见[运行约束](electron-coverage-and-replay.md#564-按可见业务标识绑定同源详情页)。

---

## 1 现在的 M3 是什么

默认操作归属已通过独立审查、回归和单款 Electron 软件实测。运行时逐步确定界面，观察操作可独立切换，运行会话持续至获取现场。多候选主界面、显式 ID 的跨启动重绑定及其它软件的兼容性见[验证范围](default-operation-context-20261106.md)。

需求主线以 `docs/requirements/requirements.md` §1.1 的 S1–S4 为准：常用的是 Agent 经 MCP 分析/生成/增量维护功能脚本、稳定功能回归，以及辅助两者的工作台理解与高亮；Agent 准备后由用户亲自录制是低频增强，复用前三类能力。录制不是生成/回归的前置；自动监听版本更新和专用建议/修复 Tool 是后续增强，应用更新后的脚本维护本身属于当前主场景。以下既有接口说明不代表四类场景已完整交付。

产品名是 **测试步骤中台**。当前交付叠在同一套内核上，不是三套互不相通的系统：

1. **工作台（CFG 中台）**：本地网页。人在这里看/编控制流图、导入导出脚本、运行全部、在节点旁打开详情。开始录制之后，操作发生在 **真实软件窗口**，不发生在网页截图上。
2. **stdio MCP**：`npm run mcp` 把同一套内核（连接、快照、录制、执行、把脚本推进当前会话）暴露给 Codex 等 MCP 宿主。MCP 是遥控，不是第二套执行器。
3. **Skill**（`.agents/skills/electron-cdp-test`、`.codebuddy/skills/electron-cdp-test`）：教模型走「观察 → 把步骤写进 Script JSON → `script.open` + `actions.execute_steps`」，而不是连调 `page.click` 当产物。

人工录制与 Agent 编写 JSON 共用步骤模型和工作台会话。用户在软件里操作，录制器识别操作归属。Agent 从用户要完成的任务出发，用 `app.list_targets` 和 `page.snapshot` 观察实际界面。唯一可信主界面的步骤可省略 `target`，内嵌页的步骤绑定其当前实际 ID。不同入口实现同一业务效果时归入原功能组，应用变化时据新观察维护同一 Script。

可选的模型视觉断言通过已有 `visionPrompt` 策略提供，需先配置判定能力。脚本版本控制仍为后续插件。

---

## 2 双路径与产物

两条路最终都落到同一份 **Script JSON**：

| 谁 | 怎么得到步骤 | 怎么跑 |
|---|---|---|
| 模型（常用） | `list_targets` + `snapshot`（必要时截图），结合已有脚本分析功能，将真实操作、等待、分支和循环写成可维护 Script | `script.open` 推进当前中台会话，再 `actions.execute_steps`；应用更新后维护相关序列并回归稳定功能 |
| 人（低频录制） | Agent 准备软件和工作台，按录制意图开始捕获，人在真实软件里点/填 | 复用同一 Script、CFG 编辑、MCP 回放或「运行全部」（内核 `playback` → `runCli`） |

录制中的 `fill` 表示用户编辑字段。点击按钮的同步处理过程中，原输入框可以持续保持焦点或重新获得焦点。若按钮此时改变同一字段并通知页面，只回放该点击即可重现结果。用户自己删除到空值仍产生 `fill("")`，点击后继续输入仍要记录新值。点击派发结束后的异步更新可能来自独立编辑，缺少因果依据时保留原有采集语义。验收同时比较脚本动作、业务终态和实际输入事件次数，并以键盘选择、中文输入法提交和缺少标准输入事件的编辑器作对照。

`page.click` / `page.fill` / `page.wait` / `page.waitUntil` 是可选的 **单步探针**：locator 不确定时试一次。它们和脚本步骤用同一套原子（同一 `Step`、同一执行器）。产品路径是把步骤写进 Script，再 open + execute，不是再发明一条「只点不写脚本」的模型。

`script.open` 的行为是调用工作台会话的 `loadScript`（桥 RPC + WS 广播 `load-script`），把这份 JSON 推进 **当前已打开的中台**。工作台顶栏的「导入」按钮仍然保留：人从文件选 JSON 也是同一套 `importScript` 校验。`script.import` 只解析/校验，不推进工作台。三条路径并存，不要把可视化理解成「只能 Import」。

---

## 3 分层（与代码目录对齐）

```
┌──────────────────────────────────────────────────────────┐
│  Codex / MCP 宿主 + Skill（electron-cdp-test）             │
│  stdio MCP：npm run mcp  →  src/mcp/main.ts               │
├──────────────────────────────────────────────────────────┤
│  测试步骤中台网页：src/ui/（app.ts / shell.ts / cfg-view） │
│  真机经 WS 桥：ws-kernel ↔ bridge-server                   │
├──────────────────────────────────────────────────────────┤
│  内核（MCP 与 UI 共用）                                    │
│  CDP 适配 PlaywrightCdpAdapter / 录制 Recorder            │
│  执行器 runScript + 断言 / 脚本 IO importScript            │
├──────────────────────────────────────────────────────────┤
│  目标 Electron（--remote-debugging-port，端口由 launch 返回）│
└──────────────────────────────────────────────────────────┘
```

浏览器跑不了 Playwright，所以真机必须走 Node 桥。演示模式 `?demo=1` 用内存内核看交互，默认打开是连真机。按已确认的共享会话方案，工作台服务持有唯一 `PlaywrightCdpAdapter`；MCP 使用 `WorkbenchAdapter` 经 RPC 调同一服务，持有自己启动的工作台进程句柄，不再构造第二个 CDP 内核。`script.open` 通过该服务推进同一会话。

跨 JSON / WS / CDP 边界：入参一律 `args = args ?? {}`。`targetId: null` 当缺省（当前页），不要把 `null` 当成 id。函数默认参数在 `null` 传到服务端时不会生效。

---

## 4 统一步骤模型（当前契约，不改字段）

所有模式共用 `src/types/step.ts`。schema 可以是 `electron-auto-test/step/v1` 或 `v2`；`io.ts` 兼容扁平 v1。步骤可带递归 `children` 与 `control.kind`（`sequence` / `if` / `while`），这是 CFG 与执行器已经在用的加法扩展，不是新文件格式。

选择组的 `children` 按真、假顺序放置分支。每枝需要多步时放一个顺序组。[错位分支的处理](electron-coverage-and-replay.md#560-在执行前发现错放的分支)在导入及整稿执行前一致生效。

[循环次数](electron-coverage-and-replay.md#561-循环次数与空循环)为非负安全整数。原始脚本文件和 JSON 字符串在转成数字时不能把小数舍入为次数。工作台编辑时保留次数草稿至确认。

叶子类型包括 `click`、`fill`、`select`、`selectFile`、`wait`、`assert`、`hover`、`eval`、`snapshot` 和 `waitUntil`。`repeat` 必须作为带 `children` 的循环组出现。

`selectFile` 使用 `params.files` 保存相对引用。执行宿主先打开整稿涉及的每个测试文件，确认可读后释放句柄，再按业务顺序选择文件。派发回执缺失时停止后续步骤，本轮状态为 `unknown`。详见[文件选择与结果核对](electron-coverage-and-replay.md#510-通过业务附件检验操作覆盖)。

定位 `Locator`：优先 `role` + `name` / `text` / `testId`，脆了再 `css` / `xpath`。回放不要用某一款 App 的 class 当知识。

当点击步骤同时指定 CSS 范围和精确可见文字，并省略 XPath 时，在该范围内核对完整文字及其余已填写的身份条件。只对一个符合条件的可见对象派发点击，截图和对象读取使用同一选择规则。详见[定位时序及反例](electron-coverage-and-replay.md#511-以范围和精确文字点击一个业务对象)。

断言 `kind` 现有：`exists` `visible` `textContains` `titleIs` `urlMatches` `expr` `elementVisibleInViewport` `screenshotMatches` `visionPrompt`。[存在性与可见性](electron-coverage-and-replay.md#559-可见性条件遵守完整查询结果)按真实查询结果判断，精确名称或正文不能用截断预览代替。`textContains` 的 `locator` 可选：有则读取该元素的实际文本，无则读取指定目标的真实页面文本；普通只读段落也必须可读，交互快照的截断文本或辅助名称不能代替它。正文条件要求混合线索一致且区域唯一可见。其它操作的混合定位见 RD-07。任意 `expr` 不具备已证明只读的轮询保证（RD-06）。

可选根字段 `shots`：`stepId → png data URL`。步骤对象本身不加 png。本地导入与连接都不会自动拍摄软件。共享会话打开稿件时，可为缺图的步骤采集当前界面。执行时的配图和失败现场分别标明对应步骤。

`source`：`manual` | `agent` | `repaired` | `recorded`。模型写的步骤用 `agent`。

`target` 是步骤所属界面的运行期标识。执行开始时捕获本次连接的界面。省略标识的界面操作使用唯一可信主界面；需要主界面却无法确定时，在派发前报告失败。显式标识仅作用于当前操作。Agent 根据当前观察填写内嵌界面的标识，人工录制由系统识别操作归属。应用重启后需重新识别显式绑定。具体时序与证据见[默认操作归属](default-operation-context-20261106.md)。

运行态 `pending/running/pass/fail` **不进 Step**，只存在工作台的 Map 里。原因：Step 要导出落盘，瞬时 UI 态混进去会污染脚本文件。

---

## 5 MCP：会话、观察、回放

入口：`package.json` 的 `npm run mcp` → `src/mcp/main.ts`。Codex 项目配置为 `.codex/config.toml`，`command` 为 `npm`、`args` 为 `["--silent", "run", "mcp"]`。打开克隆根目录使用；npm 可从项目子目录向上找到 `package.json`，并在包根执行脚本，因此不用写死 cwd 或本机 Desktop 路径。`--silent` 避免 npm 启动横幅进入协议输出。stdout 只给 JSON-RPC，诊断打 stderr。

Windows 手动入口 `scripts/launch-vscode.cmd`、`scripts/launch-workbuddy.cmd` 与 `scripts/launch-codebuddy.cmd` 按目标名称调用同一启动程序，与 MCP 共用安装发现、端口选择、CDP 就绪及进程归属检查。成功时输出本次实例的实际调试地址，并将控制权交还调用方，应用保持运行供后续 `app.connect` 接入。失败时保留具体原因并返回非零退出码。可分别用 `VSCODE_EXE`、`WORKBUDDY_EXE` 或 `CODEBUDDY_EXE` 指定安装位置，用 `CDP_PORT` 指定端口。

CodeBuddy 通过 `.codebuddy/mcp.json` 在工作区根目录启动同一服务。详细 Codex 接入步骤见 `docs/architecture/architecture.md` §3-C。

Tool 是对已有内核的 1:1 封装（`src/mcp/dispatch.ts` 调 `src/index.ts` 导出的能力），不重写 CDP。

### 5.1 会话（本机拉起，不要让用户自己敲 cmd）

| Tool | 行为 |
|---|---|
| `launch-target` | 读取 `scripts/targets.json` 的平台配置。非 Windows 平台复用 `scripts/launch-target.mjs`。Windows 解析本机 exe 并直接启动独立测试实例；CDP/目标与 browser PID 核实后返回**实际**端口。默认端口占用时递增，显式端口占用则拒绝。若子进程在 CDP 就绪前以 0 退出，说明这次尝试未接入，并提示可连接已有实例的调试端口，或保存工作、完整退出应用后重试。非零退出及信号须带回真实原因。 |
| `target.stop` | 端口仅索引本会话保存的启动句柄；只停止本会话启动的应用，拒绝停止外部连接的应用。 |
| `workbench.start` / `workbench.stop` | 等价 `npm run ui`，返回打印出来的 URL（占用时可能不是 5173）。已在听则复用；stop 不杀外部实例。 |
| `app.connect` / `app.disconnect` / `app.list_targets` | 使用受测软件已授权的调试端口或本次启动返回的端口建立 CDP 连接，列出当前连接的外层 page 与嵌套 webview，使用后可断开连接。 |

### 5.2 观察 + 跑脚本

| Tool | 行为 |
|---|---|
| `page.snapshot` | 可交互节点。可选 `targetId`，默认当前目标。 |
| `page.read_options` | 指定 `targetId` 和 `locator` 检查原生单选项，`offset` 可选。返回控件是否禁用、选项和续读偏移。详见[选项发现与回放](electron-coverage-and-replay.md#565-原生单选下拉框的发现与回放)。 |
| `page.read_text` | 必填 `targetId`，可选 `locator` 限定唯一可见结果区。返回 `{text, truncated}`，排除编辑内容，最多 4000 个 Unicode 码点。详见[读取结果文字](electron-coverage-and-replay.md#555-读取当前软件的结果文字)。 |
| `page.screenshot` | 返回 png base64；可选 highlight / 落盘。不改 Script schema。 |
| `script.import` / `script.export` | 校验解析 / 序列化。 |
| `script.open` | `loadScript` 推进当前工作台会话。 |
| `actions.execute_steps` | 执行整份 Script，遵守步骤的 `target`。`fromStepId` 精确引用旧稿中的步骤 ID。省略或 null 从头执行。空白或不存在的 ID 在派发前报错。可选 `includeProgress: true` 在原结果上附本次 `runId` 和按步骤 ID 记录最后实际状态的 `progress`。`includeTrace: true` 同时返回进度和[最近的步骤顺序、条件结果与累计次数](electron-coverage-and-replay.md#558-本次运行的步骤顺序与判断结果)。 |

### 5.3 可选单步探针（与脚本步骤同一套原子）

`page.click` / `page.fill` / `page.wait` / `page.waitUntil`、`assert.run`、`record.start` / `record.stop` / `record.get_steps`。

`record.stop` 返回对象的 `events` 字段是事件数组。`record.get_steps` 读取当前 MCP 会话最近一次已完成的录制，结果对象的 `steps` 字段是步骤数组。反复读取同一段录制应得到相同的步骤 ID、顺序和参数，使第一次导出的稿件仍能用这些 ID 指向同一动作。本会话成功开始并正常停止新一轮录制时才替换上一批，录得零步也要生效。没有在本会话开启新一轮时，`record.stop` 返回本会话上次完成的结果，首次为空。并用同一工作台的其他 Agent 各自保有结果。用户通过工作台按钮开录时，在工作台停录并保存稿件，需要交给 Agent 时可导出同一份 Script。

正在录制时关闭或更换工作台，或者断开受测软件，本轮采集结果可能缺失。停录只发给成功开录时所用的工作台和软件连接。原连接已失效时应提示失败，上次完成的步骤仍可取回。连接新的工作台或软件后可重新开始录制，由新的一轮产生下一批步骤。

Agent 默认不要替人按录制。人要自己在窗口里点时，告诉他去已连接的真实软件里操作。

**本期未封装（不是插件，是工程剩余）**：`script.update_step`（改步仍走工作台或导出后再 `script.open`）。**以后的插件，不要写进本设计当 v1 Tool**：`agent.suggest_steps`、视觉断言专用 Tool、脚本版本库。

---

## 6 录制、回放、等待

命令行连入已有调试端口录制时，端口本身无法证明应用名称或版本，导出稿使用中性名称，省略未知版本。显式传入可执行文件时，先检查所选端口可用于新实例；待新进程就绪，核实 CDP 服务属于该进程后才开始录制或回放。在别的进程占用端口或无法确认归属时，保留已有应用状态并返回启动失败。已确认的录制以可执行文件名（去除扩展名）标识目标。工作台启动消息只需给出用于连接目标应用的调试端口。

**录制**：`startRecording` 向已枚举、具备注入能力的 CDP target（主 page 与 webview）注入监听，并听 `Target.targetCreated` 处理新目标；这不证明所有 Electron 表面可达。当前顶栏的技术身份显示/录制锁定只是兼容实现，普通用户不必先理解或选择窗口，自动归属契约仍按 RD-09/11 补齐。事件带所在 `target`，停止后写入步骤。空串 fill 是清空，必须保留；同一 target/locator 的连续输入只留最终值。动作对象提升至 button/link/input 等可交互祖先，不把 `presentation` / 屏幕阅读器长文案当 `name`。条件点选保留实际观察 Element，两者只共用 locator 编码，详细时序见 UI §2.3。

**回放**：主窗口走 Playwright **真实指针**（`clickOnPage` / `fillOnPage` 的 `page.mouse`），不是 DOM `element.click()`。原因：许多 Electron 壳只认鼠标，合成 click 会「步骤成功、界面不动」。webview 走 CDP 坐标点击。

**waitUntil** 按 `timeoutMs` 轮询 `runAssertion`，默认间隔 200ms。缺少有效条件在派发前失败。元素出现和可见分别使用 exists 和 visible；整页或指定元素内文本使用 textContains。业务终态须有对应结果。固定延时使用 wait 步骤。脚本省略 timeoutMs 时，执行器、CFG 与表单使用 10000ms。显式设置保持原值，修改其它字段时继续保留缺省字段的省略状态。

常规轮询间隔为 200ms，短预算在时窗中途安排一次复查，为计时器唤醒延迟留出余量。最后一次等待受剩余时间约束。正超时要求在截止时刻或之前取得满足条件的读数，迟到的结果不能放行下一步。已发出的读取沿用适配器自身的超时，结束后再返回本步结果。显式 0ms 只观察一次。

旧稿 `wait.params.key` 与 MCP 的 `page.wait(text, durationMs)` 都等待整页呈现给定的非空文本。`durationMs` 是上限，缺省 10000 ms。精确匹配保留空格和换行，工作台分别展示文本和时限。无文本字段时，`durationMs` 是固定延时。显式空串在整稿校验时失败，单步 MCP 调用报告工具错误。

**textContains** 按[回执条件](electron-coverage-and-replay.md#556-等待断言和控制流的正文来源)核对整页或唯一可见区域的完整正文。输入检查须明确指定富文本宿主，只检查该处的输入，不包含独立嵌套编辑区。定位冲突、歧义和读取异常必须中止，禁止继续执行条件分支。异步提示预先存在于隐藏模板、样式或脚本源码中，或相同提示只出现在邻近区域时，等待应继续。提示对用户呈现后才能推进下一步，超时则停在等待步骤。兼容旧适配器的快照时，只能按节点报告的正文判断，并排除明确报告为隐藏的节点。元素的角色和辅助名称用于定位。

---

## 7 工作台 UI（对照实现，交互细则以 visual-mask-ui-spec 为准）

工作台产品名 **测试步骤中台**。`document.title` 也是这六个字。顶栏可见「已连接 / 未连接」；完整靶机窗口 title 只放 tooltip。

- **没有整页文档滚动**：`html/body/#app` 都是 `overflow: hidden`。CFG 再高也只在栏内 **平移/缩放**，不要冒出页面滚动条。
- **点阵在 CFG 画布上**（`[data-cfg-dots]`），不铺顶栏。页面壳只留跟指针的雾块。
- **浮动层贴节点包围盒**：详情 `[data-detail-anchor=node]`、打包簇 `[data-pack-anchor=bbox]`，按节点盒相对画布重算，不钉画布左上、不占半幅抽屉。
- **详情**：确定与删除同一行等宽。关闭是右上角四分之一椭圆 X（`[data-inspector-close]`，`border-radius: 0 8px 0 100%`），没有「取消」按钮。弹层内 `[data-inspector-scroll]` 可滚；画布本身不用 `overflow: auto`。
- 点节点默认看该步截图（`shots`）；点「编辑」才打开详情。Git 版本面板默认不挂载（`enableVersionPanel` 才出现）。

UI 主链路验收仍走 `test/ui-core-e2e.test.ts` 的 `app.boot()` + `[data-action]`，禁止只用内部 API 冒充用户路径。

---

## 8 内核目录（当前）

```
src/
  types/step.ts          步骤模型与 CONTROL_KINDS / STEP_TYPES
  cdp/adapter.ts         connectOverCDP、录制注入、playback
  cdp/targets.ts         枚举 target；clickOnPage / fillOnPage 真指针
  executor/              runScript / waitUntil 轮询 / 断言
  recorder/              事件 → Step
  script/io.ts           导入导出与 schema 校验
  script/version-store.ts 可选数据层（UI 默认不挂；产品化见需求插件节）
  ui/                    测试步骤中台（serve + 桥 + shell + cfg-view）
  mcp/                   stdio 入口、tool-catalog、dispatch、session
  cli.ts / cli-main.ts   命令行跑脚本（工作台与 MCP 仍复用 runCli）
  index.ts               库导出，避免从内部路径掏 connect/snapshot
```

---

## 8.5 网页靶机（不止 Electron）

本平台靠 **CDP** 控制被测对象，而 CDP 是浏览器通用协议，不是 Electron 专有。因此**任意网页**也是合法靶机，且不需要新内核：`chromium.connectOverCDP('http://127.0.0.1:<port>')` 连 Electron 与连 Chrome 走完全同一条路。

### 怎么用

两条路，都不改代码：

| 方式 | 做法 |
|---|---|
| 连用户自己启动的浏览器 | 用户带 `--remote-debugging-port=<port>` 启动 Chrome，再用 `app.connect { port }` 连上。靶机清单里有预置条目 `chrome`（默认口 9255），也可 `scripts/launch-target.mjs --name chrome --port <端口>` 代劳。 |
| 直接给路径 | `app.connect { port, appPath: "<chrome.exe 完整路径>" }`，装在非默认位置时走这条。 |

平台自己起浏览器的场景（不给路径、由平台拉起并打开 URL）**尚未实现**，见 §9 的待决策项。

### 为什么不需要新适配器

`enumerateTargets` 对 webview 是「有则建、无则跳」，网页上没有 webview 就只枚举 page，不会报错；`mainTarget` 三级回退在只有一个普通网页时行为正确。录制注入脚本（`src/recorder/inject.ts`）全篇只用 DOM / ARIA，不碰 `ipcRenderer` / `contextBridge` / `nodeIntegration`，在网页上可直接工作——故截图、录制、点选三条能力一并可用。

### 已验证的能力（见 `test/integration-webpage.test.ts`）

连接与枚举、`snapshot` 列控件、`fill` 填对输入框、`click` + `waitUntil(textContains)` 验证操作带来的新结果（含纯 `div` 里的无 role 文本）、`selectTarget` 逐层快照、未知 target id 报 `CDP_TARGET_NOT_FOUND` 不静默。

网页和 Electron 使用同一套输入定位规则。具有明确名称的输入框未命中时，保留失败原因。不能改填页面里更宽的输入框。

### 已修的真缺陷：`textContains` 只能看见 snapshot 里的节点

**症状**：页面上明明有那段字，`textContains` 却一直轮询到超时。

**根因**：`textContains` 的判定池原本只有 `adapter.snapshot()` 的节点，而 `SNAPSHOT_COLLECT`（`src/cdp/webview-session.ts`）只挑 `a,button,input,select,textarea,[role],[data-testid],[contenteditable]`——**只收可交互元素**。而"操作产生的新结果"最常见的载体恰恰是不可交互的纯 `<p>`/`<div>`/`<span>` 状态提示。

这不是网页拓展引入的，而是主分支就有的缺陷：平台的 Skill 铁律要求「断言必须验证操作产生的新结果」，而最常见的"新结果"就是一段纯文本提示，所以 Electron 靶机上同样会踩（只是被测壳的控件多带 role，暴露得晚）。

**文本来源**。优先读取渲染后的页面或指定元素正文。已获得明确的渲染器结果时，不再用名称、隐藏节点或其他区域的文字代替。兼容适配器可以提供元素查询、语义快照和 `pageText`。没有语义定位能力时，不能将查找范围扩展到整页。

超时诊断沿用最后一次观察的结果，零超时只读取一次。参见 `test/assert.test.ts` 与 `test/integration-webpage.test.ts`。

---

### 视觉判断和流程控制

明确的布尔值决定分支。没有截图、缺少配置、模型调用失败、非 JSON 响应或缺少布尔结果都属于无法判断。判定器在进程内区分无法判断的结果，保留原有 `passed: false` 与 `reason` 返回格式。流程控制读取这种结果时中止执行，失败归属条件组，两个分支均不得派发。普通断言和有期限的等待仍按既有接口返回失败原因。

## 9 与后续阶段的边界

脚本生成和改版维护由 Agent 使用 Skill 和公开 MCP 完成。自动调度和独立脚本版本库为后续增强。

### 待决策（网页拓展相关的 C 类决策点）

1. **是否让平台自己起浏览器并打开 URL**：需新增 `browser.launch` / `browser.open` 之类的 MCP Tool，或给 `app.connect` 扩一个 `url` 参数。两者都是 schema / 协议变更。注意 `chromium.launchServer()` 不监听 HTTP，`/json` 会 `ECONNREFUSED`——实测可行做法是 `chromium.launch({ args: ['--remote-debugging-port=<port>'] })`。目前是 Tier A：用户自己开好页面，平台连上去测。
