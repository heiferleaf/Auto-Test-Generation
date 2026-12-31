# Electron Flow Studio — M3 软件设计

> 配套：`docs/requirements/requirements.md`（产品目标与用例）、`docs/architecture/architecture.md`（技术选型与模块边界）、`docs/design/visual-mask-ui-spec.md`（工作台交互基线）。
> 本文维护执行契约。2026 年 11 月的独立审查发现部分设计没有满足需求，遗留问题见[复核范围](../audit/2026-11-21-open-requirements.md)。目标与失败归属见[专项设计](target-identity-and-failure-subject-20261106.md)。变更遵循[回放设计](electron-coverage-and-replay.md)和最新工作台时序，遇到冲突以确认的需求为准。

## 从主界面打开详情子页

Script 的叶步骤和 if、while 条件可把 `target` 写成 `{"frameText":"订单 A17"}`，可选的 `timeoutMs` 只限制首次找页。字符串仍表示当前会话的精确编号，省略仍取运行起点的唯一主界面。条件的目标不下传给子步骤。工作台展示并保留业务行，运行时按实际绑定的页面配图。调用单步观察工具时仍使用当前 targetId。详见[运行约束](electron-coverage-and-replay.md#564-按可见业务标识绑定同源详情页)。

---

## 1 产品入口与职责

默认操作归属已通过独立审查、回归和单款 Electron 软件实测。运行时逐步确定界面，观察操作可独立切换，运行会话持续至获取现场。多候选主界面、显式 ID 的跨启动重绑定及其它软件的兼容性见[验证范围](default-operation-context-20261106.md)。

需求主线以 `docs/requirements/requirements.md` §1.1 的 S1–S4 为准：常用的是 Agent 经 MCP 分析/生成/增量维护功能脚本、稳定功能回归，以及辅助两者的工作台理解与高亮；Agent 准备后由用户亲自录制是低频增强，复用前三类能力。录制不是生成/回归的前置；自动监听版本更新和专用建议/修复 Tool 是后续增强，应用更新后的脚本维护本身属于当前主场景。以下既有接口说明不代表四类场景已完整交付。

**Electron Flow Studio** 通过以下三个入口使用同一套执行内核。

1. **工作台**是本地网页。普通入口供编辑、运行、录制及查看现场。离线入口可独立查看流程和保存的步骤图，只有本地导入和查看操作。
2. **stdio MCP** 由客户端在项目根目录通过 `npm --silent run mcp` 启动。Agent 可以发现软件、观察和操作、导入导出、回归、获取结果或生成预览链接。脚本回放不依赖用户打开浏览器。
3. **Skill** 指导 Agent 识别用户任务并交付和维护脚本。[主入口](../../.agents/skills/electron-cdp-test/SKILL.md)只按意图选择资料。[CodeBuddy 项目入口](../../.codebuddy/skills/electron-cdp-test/SKILL.md)使用仓库中同一套参考页。功能分析独立于参数，公开 MCP 负责观察、操作与核实。脚本示例采用可直接导入的 JSON。

人工录制与 Agent 编写 JSON 共用步骤模型和工作台会话。用户在软件里操作，录制器识别操作归属。Agent 从用户要完成的任务出发，用 `app.list_targets` 和 `page.snapshot` 观察实际界面。唯一可信主界面的步骤可省略 `target`，内嵌页的步骤绑定其当前实际 ID。不同入口实现同一业务效果时归入原功能组，应用变化时据新观察维护同一 Script。

可选的模型视觉断言通过已有 `visionPrompt` 策略提供，需先配置判定能力。脚本版本控制仍为后续插件。

---

## 2 双路径与产物

两条路最终都落到同一份 **Script JSON**：

| 谁 | 怎么得到步骤 | 怎么跑 |
|---|---|---|
| Agent（常用） | `app.list_targets`、`page.snapshot`、`page.read_text` 确认用户操作和真实结果，结合已有稿维护完整序列 | `actions.execute_steps` 获得本轮回执，可直接交付带配图的稿件 |
| 人（低频录制） | Agent 准备软件和工作台，按录制意图开始捕获，人在真实软件里点/填 | 复用同一 Script、CFG 编辑、MCP 回放或「运行全部」（内核 `playback` → `runCli`） |

录制中的 `fill` 表示用户编辑字段。点击按钮的同步处理过程中，原输入框可以持续保持焦点或重新获得焦点。若按钮此时改变同一字段并通知页面，只回放该点击即可重现结果。用户自己删除到空值仍产生 `fill("")`，点击后继续输入仍要记录新值。点击派发结束后的异步更新可能来自独立编辑，缺少因果依据时保留原有采集语义。验收同时比较脚本动作、业务终态和实际输入事件次数，并以键盘选择、中文输入法提交和缺少标准输入事件的编辑器作对照。

`page.click` / `page.fill` / `page.wait` / `page.waitUntil` 是可选的 **单步探针**：locator 不确定时试一次。它们和脚本步骤用同一套原子（同一 `Step`、同一执行器）。产品路径是把步骤写进 Script，再 open + execute，不是再发明一条「只点不写脚本」的模型。

`script.open` 经桥调用 `loadScript`，广播替换在线工作台稿件。确认没有未保存的冲突再使用。`script.preview` 在独立查看页展示指定的稿件快照，不动已打开的在线稿。输入文件和运行结果的保存见[设计 §5.108 和 §5.109](electron-coverage-and-replay.md#5108-离线查看脚本与逐步核对高亮)。

文件执行使用 `actions.execute_steps({path})`，与传入 `script` 互斥。工作台的轻量 `session.state` 返回连接代次 `connectionGeneration`。按文件执行时通过内部 `playback` 或 `playbackTrace` 的选项传回原代次。未确认软件或切换连接须在执行前停止。旧工作台须更新后使用按文件执行，传入脚本的调用不需要新字段。参见[交接与上限](electron-coverage-and-replay.md#5113-运行回执与图片传输)。

在线工作台按[设计 §5.118](electron-coverage-and-replay.md#5118-同稿并发的执行归属)接收内部事件 `playback-origin { runId, local }`。`local` 只表示请求由当前连接发起。被拒绝的请求不产生运行标识。未发起运行的页面仍可观察共享状态。公开 MCP、回放参数和脚本不存这个字段。

---

## 3 分层（与代码目录对齐）

```
┌──────────────────────────────────────────────────────────┐
│  Codex / MCP 宿主 + Skill（electron-cdp-test）             │
│  stdio MCP：npm run mcp  →  src/mcp/main.ts               │
├──────────────────────────────────────────────────────────┤
│  Electron Flow Studio网页：src/ui/（app.ts / shell.ts / cfg-view） │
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

跨 JSON、WS 和 CDP 时按各工具契约校验。允许省略目标的探针才把 `targetId: null` 当作当前页。`page.read_text`、`page.read_options` 和 `app.restore_window` 需要本次连接的非空白 `targetId`，不得回退到当前页。

---

## 4 统一步骤模型（当前契约，不改字段）

所有模式共用 `src/types/step.ts`。schema 可以是 `electron-auto-test/step/v1` 或 `v2`；`io.ts` 兼容扁平 v1。步骤可带递归 `children` 与 `control.kind`（`sequence` / `if` / `while`），这是 CFG 与执行器已经在用的加法扩展，不是新文件格式。

选择组的 `children` 按真、假顺序放置分支。每枝需要多步时放一个顺序组。删除真枝而保留假枝时，在首位生成独立 ID 的空顺序组（`children: []`），条件为真时直接继续组后步骤。删除末枝直接移除。导出、重新导入和回放都保留这一顺序，详见[删除选择分支](electron-coverage-and-replay.md#567-工作台删除选择分支)与[错位分支校验](electron-coverage-and-replay.md#560-在执行前发现错放的分支)。

[循环次数](electron-coverage-and-replay.md#561-循环次数与空循环)为非负安全整数。原始脚本文件和 JSON 字符串在转成数字时不能把小数舍入为次数。工作台编辑时保留次数草稿至确认。

叶子类型包括 `click`、`fill`、`select`、`selectFile`、`wait`、`assert`、`hover`、`eval`、`snapshot` 和 `waitUntil`。`repeat` 不能用作叶子。新稿用它表示循环组，兼容读取已有顺序组或选择组使用这种类型的脚本。控制方式由 `control.kind` 决定。

`selectFile` 使用 `params.files` 保存相对引用。执行宿主先打开整稿涉及的每个测试文件，确认可读后释放句柄，再按业务顺序选择文件。派发回执缺失时停止后续步骤，本轮状态为 `unknown`。详见[文件选择与结果核对](electron-coverage-and-replay.md#510-通过业务附件检验操作覆盖)。

定位 `Locator` 优先用 `role`、`name`、`text` 和 `testId` 区分对象。指定 CSS 或 XPath 时，多个结构范围取交集，即使只命中一个节点也须核对附带的业务线索。主页面、同源子页和独立内嵌页均遵守该约束。悬停、聚焦或输入前回调使原对象被替换、改名、失去可操作性或变得不唯一时，停止后续操作。允许向可确认归属的唯一隐藏文件控件交接文件，宿主仍须可用。

录制位置恢复沿用原策略。旧点击稿仅给 CSS 和测试标识且 CSS 完全失效时，可用唯一测试标识恢复。仅给 CSS 或附部分文字时要求唯一的可见命中。移入后目标不唯一或操作含义改变即停止。显式 `hover` 始终要求唯一可见且语义一致的对象。

当点击步骤同时指定 CSS 范围和精确可见文字，并省略 XPath 时，在该范围内核对完整文字及其余已填写的身份条件。只对一个符合条件的可见对象派发点击，截图和对象读取使用同一选择规则。详见[定位时序及反例](electron-coverage-and-replay.md#511-以范围和精确文字点击一个业务对象)。

断言 `kind` 现有：`exists` `visible` `textContains` `titleIs` `urlMatches` `expr` `elementVisibleInViewport` `screenshotMatches` `visionPrompt`。[存在性与可见性](electron-coverage-and-replay.md#559-可见性条件遵守完整查询结果)按真实查询结果判断，精确名称或正文不能用截断预览代替。`textContains` 的 `locator` 可选：有则读取该元素的实际文本，无则读取指定目标的真实页面文本；普通只读段落也必须可读，交互快照的截断文本或辅助名称不能代替它。正文条件要求混合线索一致且区域唯一可见。其它操作的混合定位见 RD-07。`expr` 经过[同步只读检查](electron-coverage-and-replay.md#579-读取表达式与执行动作分离)。`CdpAdapter.readExpression` 缺失、读取需要副作用、返回异步结果、界面身份丢失均作为读取失败，停止运行。`eval` 仍为显式动作。

可选根字段 `shots`：`stepId → png data URL`。步骤对象本身不加 png。本地导入与连接都不会自动拍摄软件。共享会话打开稿件时，可为缺图的步骤采集当前界面。执行时的配图和失败现场分别标明对应步骤。

`source`：`manual` | `agent` | `repaired` | `recorded`。模型写的步骤用 `agent`。

`target` 是步骤所属界面的运行期标识。执行开始时捕获本次连接的界面。省略标识的界面操作使用唯一可信主界面；需要主界面却无法确定时，在派发前报告失败。显式标识仅作用于当前操作。Agent 根据当前观察填写内嵌界面的标识，人工录制由系统识别操作归属。应用重启后需重新识别显式绑定。具体时序与证据见[默认操作归属](default-operation-context-20261106.md)。

运行态 `pending/running/pass/fail` **不进 Step**，只存在工作台的 Map 里。原因：Step 要导出落盘，瞬时 UI 态混进去会污染脚本文件。

---

**组结果**。控制结构只调度子步骤。`control.condition` 决定分支或循环是否进入，`expect` 在组正常结束时独立核对一次，包括零次循环。组承载的 `type` 和 `params` 不作为动作或判断条件。普通原子步骤保持原有语义。见[组结果与兼容决策](./electron-coverage-and-replay.md#577-组完成后检查流程结果)。

## 5 MCP：会话、观察、回放

### 从快照选择控件

工具声明共用定位字段定义，明确 `name` 和 `text` 的包含匹配与 `textExact: true` 完整匹配。后者同时约束两项，适合直接使用完整快照名称。保留已有脚本、参数位置和省略时的兼容规则。点击和填写仍按同一执行器处理。遇到语义定位歧义，保留原失败类型和步骤归属。只有包含匹配才提示用完整文字收紧。完整名称也重复时提示核对所属区域或稳定标识。任一路径都不重试、不自动选第一项、不回显无关文本。

入口：`package.json` 的 `npm run mcp` → `src/mcp/main.ts`。Codex 项目配置为 `.codex/config.toml`，`command` 为 `npm`、`args` 为 `["--silent", "run", "mcp"]`。打开克隆根目录使用；npm 可从项目子目录向上找到 `package.json`，并在包根执行脚本，因此不用写死 cwd 或本机 Desktop 路径。`--silent` 避免 npm 启动横幅进入协议输出。stdout 只给 JSON-RPC，诊断打 stderr。

Windows 手动入口 `scripts/launch-vscode.cmd`、`scripts/launch-workbuddy.cmd` 与 `scripts/launch-codebuddy.cmd` 按目标名称调用同一启动程序，与 MCP 共用安装发现、端口选择、CDP 就绪及进程归属检查。成功时输出本次实例的实际调试地址，并将控制权交还调用方，应用保持运行供后续 `app.connect` 接入。失败时保留具体原因并返回非零退出码。可分别用 `VSCODE_EXE`、`WORKBUDDY_EXE` 或 `CODEBUDDY_EXE` 指定安装位置，用 `CDP_PORT` 指定端口。

CodeBuddy 通过 `.codebuddy/mcp.json` 在工作区根目录启动同一服务。详细 Codex 接入步骤见 `docs/architecture/architecture.md` §3-C。

公开工具及其参数由[注册表](../../src/mcp/tool-catalog.ts)定义。`src/mcp/dispatch.ts` 分派会话与内核调用，工作台和 MCP 共用执行器。

### 5.1 会话（本机拉起，不要让用户自己敲 cmd）

| Tool | 行为 |
|---|---|
| `launch-target` | 读取 `scripts/targets.json` 的平台配置。非 Windows 平台复用 `scripts/launch-target.mjs`。Windows 解析本机 exe 并直接启动独立测试实例；CDP/目标与 browser PID 核实后返回**实际**端口。默认端口占用时递增，显式端口占用则拒绝。若子进程在 CDP 就绪前以 0 退出，说明这次尝试未接入，并提示可连接已有实例的调试端口，或保存工作、完整退出应用后重试。非零退出及信号须带回真实原因。 |
| `target.stop` | 按 `port` 查本会话 Windows 启动记录，省略时用上次 `launch-target` 返回的端口。同一记录的并发调用共享一次停止。仅确认原应用主进程退出后才可报告 `stopped: true`。无权停止借用实例。 |
| `workbench.start` / `workbench.stop` | 等价 `npm run ui`，返回打印出来的 URL（占用时可能不是 5173）。已在听则复用；stop 不杀外部实例。 |
| `app.discover` | Windows 上只读查询具体软件名。返回最多十项 `{name, appPath, running, ports}` 和是否截断，详见[按名接入](electron-coverage-and-replay.md#575-以应用名作为日常接入入口)。 |
| `app.connect` / `app.disconnect` / `app.list_targets` | 按已授权端口连接，列出当前页面和内嵌页。断开时保留按端口借用的应用。指定 `appPath` 且省略端口时自动选择空闲端口，显式端口占用时报错。若通过 `appPath` 启动，断开或成功换连时由适配器请求终止此前启动的子进程。 |
| `app.restore_window` | Windows 上已连接且工作台空闲时，传入 `{targetId, maximize?}`。须指定 `app.list_targets` 中唯一普通页面的 ID。缺省或 `false` 只还原最小化窗口，保留正常或最大化布局。`true` 请求最大化。返回 `{state: "normal" \| "maximized", changed: boolean}`。 |

Windows 目录启动保留应用自身的窗口显示设置。遇到常驻引导程序，仅在确认本次直接子进程、独立配置目录、调试端口和实例身份后一并管理。关闭回执、引导程序退出或端口消失均不足以证明应用已退出。标准输入结束（EOF）后释放 MCP 连接并请求停止自建工作台，保留 `launch-target` 启动的应用。需要关闭应用时在会话结束前显式停止。进程核验见[启动和停止时序](electron-coverage-and-replay.md#566-桌面软件更新后的安装与启动)。

恢复窗口拒绝未知字段、非布尔 `maximize`、失效或内嵌页标识、隐藏窗口、归属不清及不支持的平台。仅调整窗口状态，不修改稿件或触发输入。观察和回放均不自动调用恢复。恢复后重新观察，若先前动作结果未确认，先读回同一结果区。

工作台回执 `stopped: true` 只确认自身创建的进程已退出。超时或拒绝时保留控制权供再次停止。启动失败尚未退出的工作台不能被用来执行业务。复用的工作台由原持有者管理。会话结束时不关闭被测应用。详见[退出与清理](./electron-coverage-and-replay.md#578-工作台停止回执)。

### 5.2 观察 + 跑脚本

| Tool | 行为 |
|---|---|
| `page.snapshot` | 可交互节点。可选 `targetId`，默认当前目标。 |
| `page.read_options` | 指定 `targetId` 和 `locator` 检查原生单选项，`offset` 可选。返回控件是否禁用、选项和续读偏移。详见[选项发现与回放](electron-coverage-and-replay.md#565-原生单选下拉框的发现与回放)。 |
| `page.read_text` | 必填 `targetId`，可选 `locator` 限定唯一可见结果区。返回 `{text, truncated}`，排除编辑内容，最多 4000 个 Unicode 码点。详见[读取结果文字](electron-coverage-and-replay.md#555-读取当前软件的结果文字)。 |
| `page.screenshot` | 返回 png base64；可选 highlight / 落盘。不改 Script schema。 |
| `script.import` / `script.export` | 导入默认返回完整 Script，`includeShots:false` 只省略根配图。仅传 `script` 导出返回 `{json}`。加 `path` 保存为新文件。传 `{runId, path}` 只保存当前匹配运行的步骤图，返回路径和按状态分类的步骤 ID。 |
| `script.open` | 载入在线共享稿，会影响其他在线视图。 |
| `script.preview` | 传 `path` 或 `script`，返回独立预览的 `url` 和顶层条数 `steps`。无需连接目标。 |
| `actions.execute_steps` | 传 `script` 或 `path` 执行整稿。按路径读取时跳过历史图传输，遵守步骤的 `target`。`fromStepId` 精确引用起点，后续组仍可执行。只复验一组时传入仅含该组的独立 Script。省略或 null 从头执行。空白或不存在的 ID 在派发前报错。可选 `includeProgress: true` 在原结果上附本次 `runId` 和按步骤 ID 记录最后实际状态的 `progress`。`includeTrace: true` 同时返回进度和[最近的步骤顺序、条件结果与累计次数](electron-coverage-and-replay.md#558-本次运行的步骤顺序与判断结果)。 |

**脚本来源必须唯一。** 在读取文件、解析正文、切换工作台或派发动作前，按调用者实际提供的字段判定来源。导入时 `json` 和 `path` 互斥。打开和执行支持 `script` 中的对象或字符串，旧调用也可直接传顶层 Script，不能与顶层 `steps` 或 `schema` 混用。执行还可单独指定文件。空串、空数组或无效稿不允许退回另一来源。执行选项和 `includeShots` 按各自工具读取，不参与选稿。保留稿件内的自定义元数据。预览仍只取一个来源，导出的 `path` 是写入目的地。拒绝时不返回任一份正文，不改变在线草稿和运行状态。

**交付前检查。** `script.export({script, path?, requireRunnable:true})` 在返回 JSON 或创建文件前，使用与执行器相同的全树检查。手中稿可为对象或 JSON 字符串。省略标志或设为 `false` 时保留原有草稿能力。该布尔参数只属于显式的 `script` 请求，不与 `runId` 混用，不能把顶层旧稿的同名元数据当作开关。字段类型错误或来源冲突时拒绝。新选项在工具清单可见时使用，旧服务仍可按原方式保存。成功响应保持原样。

只检查步骤自身的结构与参数，覆盖未走的分支和循环体，不连接工作台、不访问附件、不判断控件是否实际存在。错误包含定位到步骤的字段路径。如果把动作的定位写在 `params.locator` 而该步没有有效定位，指出应将 `locator` 与 `params` 并列，不回显草稿或输入值。失败不创建文件或副本，可以修正后保存到同一路径。仍按已有约定保护已存在的文件。

### 5.3 可选单步探针（与脚本步骤同一套原子）

`page.click` / `page.fill` / `page.wait` / `page.waitUntil`、`assert.run`、`record.start` / `record.stop` / `record.get_steps`。

从准备、录制到收尾均由同一连接持有本轮录制。工作台可[跟看其它客户端的录制](electron-coverage-and-replay.md#581-由其它客户端开始的录制)。旁观者只接收预览和增量，不能代为停止或断开目标。开录响应和完整停录的判据见[录制确认](electron-coverage-and-replay.md#582-录制准备与结束的确认)。

`record.stop` 返回对象的 `events` 字段是事件数组。`record.get_steps` 读取当前 MCP 会话最近一次已完成的录制，结果对象的 `steps` 字段是步骤数组。反复读取同一段录制应得到相同的步骤 ID、顺序和参数，使第一次导出的稿件仍能用这些 ID 指向同一动作。本会话成功开始并正常停止新一轮录制时才替换上一批，录得零步也要生效。没有在本会话开启新一轮时，`record.stop` 返回本会话上次完成的结果，首次为空。并用同一工作台的其他 Agent 各自保有结果。用户通过工作台按钮开录时，在工作台停录并保存稿件，需要交给 Agent 时可导出同一份 Script。

`record.start` 须确认至少一个界面已能采集。`record.stop` 的 `RECORDING_INCOMPLETE` 表示服务已经结束本轮，但无法确认收齐。此时保留上一完整稿及其步骤 ID，后续空闲停录只取回旧稿。超时或回执丢失时不推定本轮结束。

正在录制时关闭或更换工作台，或者断开受测软件，本轮采集结果可能缺失。停录只发给成功开录时所用的工作台和软件连接。原连接已失效时应提示失败，上次完成的步骤仍可取回。连接新的工作台或软件后可重新开始录制，由新的一轮产生下一批步骤。

Agent 默认不要替人按录制。人要自己在窗口里点时，告诉他去已连接的真实软件里操作。

**本期未封装（不是插件，是工程剩余）**：`script.update_step`（改步仍走工作台或导出后再 `script.open`）。**以后的插件，不要写进本设计当 v1 Tool**：`agent.suggest_steps`、视觉断言专用 Tool、脚本版本库。

---

## 6 录制、回放、等待

命令行连入已有调试端口录制时，端口本身无法证明应用名称或版本，导出稿使用中性名称，省略未知版本。显式传入可执行文件时，先检查所选端口可用于新实例；待新进程就绪，核实 CDP 服务属于该进程后才开始录制或回放。在别的进程占用端口或无法确认归属时，保留已有应用状态并返回启动失败。已确认的录制以可执行文件名（去除扩展名）标识目标。工作台启动消息只需给出用于连接目标应用的调试端口。

**录制**：`startRecording` 向已枚举、具备注入能力的 CDP target（主 page 与 webview）注入监听，并听 `Target.targetCreated` 处理新目标；这不证明所有 Electron 表面可达。当前顶栏的技术身份显示/录制锁定只是兼容实现，普通用户不必先理解或选择窗口，自动归属契约仍按 RD-09/11 补齐。事件带所在 `target`，停止后写入步骤。空串 fill 是清空，必须保留；同一 target/locator 的连续输入只留最终值。动作对象提升至 button/link/input 等可交互祖先，不把 `presentation` / 屏幕阅读器长文案当 `name`。条件点选保留实际观察 Element，两者只共用 locator 编码，详细时序见 UI §2.3。

**回放**。普通页和同源子页通过 Playwright 移动真实指针，独立内嵌页通过 CDP 派发。脚本 `hover` 只移入并复核，不按下。点击首次移入后若对象仍在移动，短时只读采样，稳定后最多修正一次移入并再次核对。位置原本稳定时不增加固定等待。持续移动、遮挡或移入未确认时不得按下。按下后丢失回执按结果未确认处理。详见[短暂位移动画](electron-coverage-and-replay.md#570-短暂位移动画中的点击)。

独立内嵌页的操作、正文和截图须能确认宿主可见、尺寸有效且未被模态框阻挡。归属不明时停止，不能把读取失败当作空正文、条件为假或改拍后台页面。重连后重新枚举并核实业务内容，[多个内嵌文档的重连处理](electron-coverage-and-replay.md#572-重新连接时的内嵌业务页)仍待验证。

[版本示例](electron-coverage-and-replay.md#571-真实脚本的发现回读与维护)按当前连接回填标识。涉及写入时，逐组构造只含该阶段的 Script，核对前置、执行一次并读回结果。不能用 `fromStepId` 限制结束位置。出现中断先查原记录和权限，在授权范围内独立执行恢复阶段。

**waitUntil** 按 `timeoutMs` 轮询 `runAssertion`，默认间隔 200ms。缺少有效条件在派发前失败。元素出现和可见分别使用 exists 和 visible；整页或指定元素内文本使用 textContains。业务终态须有对应结果。固定延时使用 wait 步骤。脚本省略 timeoutMs 时，执行器、CFG 与表单使用 10000ms。显式设置保持原值，修改其它字段时继续保留缺省字段的省略状态。

常规轮询间隔为 200ms，短预算在时窗中途安排一次复查，为计时器唤醒延迟留出余量。最后一次等待受剩余时间约束。正超时要求在截止时刻或之前取得满足条件的读数，迟到的结果不能放行下一步。已发出的读取沿用适配器自身的超时，结束后再返回本步结果。显式 0ms 只观察一次。

旧稿 `wait.params.key` 与 MCP 的 `page.wait(text, durationMs)` 都等待整页呈现给定的非空文本。`durationMs` 是上限，缺省 10000 ms。精确匹配保留空格和换行，工作台分别展示文本和时限。无文本字段时，`durationMs` 是固定延时。显式空串在整稿校验时失败，单步 MCP 调用报告工具错误。

`page.wait` 和 `page.waitUntil` 按工具声明读取毫秒数字。`page.waitUntil.timeoutMs` 缺省为 10000 ms，与脚本 `waitUntil` 保持一致。区分缺省与显式无效值，拒绝错误参数后不得调用软件。固定等待由驱动根据单调时钟的剩余时间定时，每次最多 2,147,483,647 ms。计时回调不能直接判定期限已到，同一次等待只保留一个定时器。文字和条件等待继续读取真实状态。

**textContains** 按[回执条件](electron-coverage-and-replay.md#556-等待断言和控制流的正文来源)核对整页或唯一可见区域的完整正文。输入检查须明确指定富文本宿主，只检查该处的输入，不包含独立嵌套编辑区。定位冲突、歧义和读取异常必须中止，禁止继续执行条件分支。异步提示预先存在于隐藏模板、样式或脚本源码中，或相同提示只出现在邻近区域时，等待应继续。提示对用户呈现后才能推进下一步，超时则停在等待步骤。兼容旧适配器的快照时，只能按节点报告的正文判断，并排除明确报告为隐藏的节点。元素的角色和辅助名称用于定位。

---

## 7 工作台视图

工作台标题为“Electron Flow Studio”。当前连接状态只用于普通入口。离线查看使用独立的脚本读取和展示路径。用户看到“离线查看”，可以查看流程、缩放和选择步骤，不提供目标连接、执行、录制或点选。以下涉及运行及编辑的规则仅适用于普通入口。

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
  ui/                    Electron Flow Studio（serve + 桥 + shell + cfg-view）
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
