# Auto-Test-Generation

> 面向 **Electron 桌面客户端** 的测试自动化平台。底层用 CDP 控制真实软件，对外以 **Skill + MCP** 提供能力，支持 **Agent 驱动** 与 **脚本回放** 两种模式。

[![npm test](https://img.shields.io/badge/tests-vitest-blue)](https://github.com/heiferleaf/Auto-Test-Generation)
[![typecheck](https://img.shields.io/badge/typecheck-tsc-green)](https://github.com/heiferleaf/Auto-Test-Generation)

**交付物是可复用的 Script JSON。** Agent 通过 MCP 发现功能并写出脚本。工作台展示同一份脚本、实际执行路径和对应界面。

## 怎样判断功能有无遗漏

先按用户能办的事列出各状态下的对象、操作和结果，再与 MCP 的发现、执行和回读逐项对照。只用快照本身作清单，会看不到被漏掉的对象。见[保证的适用条件、推导和反例](docs/design/interaction-completeness.md)。

## 录制失败会影响 Agent 吗

**有时会。** 两条路径都要找到正确的对象，执行软件能响应的动作，并核对结果。页面找不到、选错文件或软件不响应时，两条都要复查。漏收事件和停录丢失则要检查录制器。Agent 还可能在功能可用时漏掉入口或写错判断条件。

**发现以零遗漏为目标，交付要求已知功能逐项可执行。** Agent 应主动找到大部分用户任务，用户可补充遗漏。对每个已知任务，包括用户后来补充的任务，必须让交付脚本在约定起点通过 MCP 真实执行并核对结果。确认任务存在却执行失败，就要修复。不能从功能列表删除它，也不能让人手动补做。见[真实失败、修复和剩余限制](docs/audit/2026-11-21-open-requirements.md#录制失败与-agent-路径的关系)。

---

## ✨ 特性

- **真机驱动**：通过 CDP 连上带调试端口的桌面软件（CodeBuddy / WorkBuddy / VS Code 等），操作真实界面，不是模拟。
- **双模式互通**：用户手动录制 ⇄ Agent 生成脚本，产物同构，可互相改写。
- **统一脚本模型**支持顺序、选择、循环、等待和断言。导入时校验结构，执行前再检查完整稿件，包括未选择的分支。
- **MCP 工具集**提供 26 个 [stdio 工具](src/mcp/tool-catalog.ts)，供 Agent 启动软件、观察界面、展示和执行脚本。
- **可视化工作台**展示脚本结构、步骤状态、可用的对象高亮和失败现场。配图缺失时保留提示。
- **Agent 自证可用 SOP**：生成的脚本必须真实回放跑通才算交付，而非「写完即交付」。

---

## 🚀 快速开始

使用符合[锁定依赖](package-lock.json)要求的 Node.js。当前 jsdom 30.0.1 支持 `^22.22.2 || ^24.15.0 || >=26.0.0`。

```bash
npm ci
npm run demo          # 用独立样例运行一遍，打印工作台地址，按 Enter 退出
npm test              # 默认回归（真机测试另行开启）
npm run typecheck     # 类型检查（tsc）
npm run ui            # 手动启动网页工作台
npm --silent run mcp  # 供 MCP 客户端启动的 stdio 入口
```

首次体验无需登录真实软件。示例通过项目公开 MCP 执行[自带脚本](examples/discovery-studio.script.json)。可指定 `ATG_RENDERED_TEXT_ELECTRON` 使用已安装的 Electron 测试程序。未指定时使用可用的 Chromium、Edge 或 Chrome，验证的是工作台体验。
在受信任的项目根目录打开客户端，确认已加载 [MCP 配置](.codex/config.toml) 中的 `electron-auto-test` 和 [Agent 使用指南](.agents/skills/electron-cdp-test/SKILL.md)。客户端按需启动 stdio 服务。确认工具列表包含 `app.connect` 和 `actions.execute_steps`，再用 `workbench.start` 获取真实工作台地址。

Windows 上可以直接告诉 Agent 要测试的软件名。Agent 用 `app.discover` 查找本机的应用和调试端口，核实身份后连接。未登记的软件也能查。未运行且获准启动时，可用 `app.connect({appPath})` 自动选择空闲端口。运行中没有已授权调试端口时，Agent 会先说明重启的影响。

也可手动启动目标软件。Windows 优先使用与 MCP 共用安装发现的入口。以编辑器为例，CodeBuddy CN 和更名后的 WorkBuddy Code CN 都用 `codebuddy`，桌面助理用 `workbuddy`。

```powershell
.\scripts\launch-codebuddy.cmd
```

MCP 的 `launch-target` 和 Windows 的 `.cmd` 入口省略端口时从目录默认值寻找空闲端口。CodeBuddy、WorkBuddy、VS Code 默认分别为 `9222`、`9233`、`9244`。显式指定的端口被占用时启动失败。直接调用跨平台 Node 入口时需指定 `--port` 或设置 `CDP_PORT`，例如 `node scripts/launch-target.mjs --name codebuddy --port 9222`。

窗口初始状态由软件决定。用 `app.connect` 连接实际返回的端口或已有实例的授权端口，再用 `app.list_targets` 和 `page.snapshot` 核对实际界面。

需要关闭本次 `launch-target` 启动的 Windows 实例时，在同一 MCP 会话结束前用本次启动返回的端口调用 `target.stop({port})`，核对 `stopped: true`。标准输入结束（EOF）会关闭本会话的工作台连接并请求停止自建工作台，保留该应用。新会话可按实际端口重新连接，不能凭端口接管停止权限。

---

## 🏗️ 架构

三层，上层不关心下层实现细节：

```
┌─ Skill + MCP ────────── 对外能力层（Agent 只用这一层）
│    .agents/skills/electron-cdp-test/      给 Agent 的行为准则
│    src/mcp/                              stdio 工具与会话
├─ 内核（Kernel）──────── 领域层
│    src/cdp/       CDP 连接、多层 target 枚举、元素定位
│    src/executor/  步骤执行、断言
│    src/recorder/  录制注入与事件归并
│    src/script/    Script JSON 校验、导入导出、结构变换
└─ 工作台（UI）────────── 展示层
     src/ui/        网页工作台，可视化编辑 / 运行 / 看图
```

**靶机**：被测试的软件。平台通过 CDP 连上它的调试端口，逐层（target）枚举并操作界面元素。

### 关键概念

| 概念 | 说明 |
|---|---|
| **target（层）** | 唯一主界面可省略 `target`。Agent 按实际观察绑定内嵌页，应用重启后重新识别。 |
| **locator** | 元素定位。优先 `{ role, name }` 语义定位，避免 `:nth-of-type(3)` 这类位置选择器。 |
| **Script JSON** | 平台唯一不变式。步骤通过 `children` 递归嵌套，是 CFG 树而非平铺列表。 |

> 架构细节见 [`docs/architecture/`](docs/architecture/)。

---

## 🧰 MCP 工具（26 个）

| 组 | 工具 | 用途 |
|---|---|---|
| **靶机** | `launch-target` | 拉起被测软件，返回**实际**端口（不要假设 9222） |
| | `target.stop` | 仅停止本会话保存了进程句柄的实例。目前 Windows 启动器提供此能力，其他平台需自行退出软件。 |
| **工作台** | `workbench.start` | 启动或复用工作台，返回实际 URL。端口被未知服务占用时需另选端口。 |
| | `workbench.stop` | 停掉本会话起的工作台 |
| **连接** | `app.discover` | Windows 按具体软件名查找安装位置、运行状态和已核实进程归属的本机调试端口 |
| | `app.connect` | CDP 连上带调试端口的进程；`appPath` 可直接给可执行文件路径 |
| | `app.disconnect` | 断开连接。仅按端口接入的应用保留。由 `app.connect` 通过 `appPath` 启动的子进程会收到退出请求。 |
| | `app.list_targets` | 列出本次能绑定的页面和内嵌界面。写脚本前先调，核对清单和软件可见区域，未列出的界面要记录缺口。 |
| | `app.restore_window` | Windows 工作台空闲时，用唯一普通页面的 `targetId` 还原最小化窗口。仅 `maximize: true` 请求最大化。返回核实后的 `state` 和是否改变布局的 `changed`。 |
| **探查** | `page.snapshot` | 某层的可交互节点快照 |
| | `page.read_options` | 读取原生下拉框的分组、显示标签、实际值、禁用和选中状态。用返回的 `nextOffset` 续读，直到为 null。 |
| | `page.read_text` | 读取指定界面或唯一结果区的渲染正文，核对列表、弹窗、未知回执。排除编辑草稿，超过 4000 个码点标明截断。 |
| | `page.click` / `page.fill` | 单步探针（确认 locator 用） |
| | `page.wait` / `page.waitUntil` | 等待；`waitUntil` 支持 `textContains` 等断言 |
| | `page.screenshot` | 用 `targetId` 指定界面，用 `highlight` 传定位对象，例如 `{"highlight":{"role":"button","name":"保存"}}` |
| **脚本** | `script.import` | **校验并解析** Script JSON（非法步骤类型在这一步被拒） |
| | `script.export` | 导出手中稿，或用 `runId` 与 `path` 保存本次执行的脚本和对应步骤图 |
| | `script.open` | 将脚本载入在线工作台，可编辑和执行 |
| | `script.preview` | 独立查看已保存的脚本和步骤图，不连接被测软件，不提供执行入口 |
| **执行** | `actions.execute_steps` | 执行脚本，失败时定位步骤。用 `includeProgress: true` 读取本轮步骤状态。涉及分支或循环时首次执行就加 `includeTrace: true` 记录实际顺序，避免为补轨迹重做写入。 |
| | `assert.run` | 执行单条断言 |
| **录制** | `record.start` / `record.stop` / `record.get_steps` | 同一会话内停录得到 `{ events }`，再取 `{ steps }`。把其中的步骤数组放进 Script。 |

---

## 🧭 两条使用路径

| 场景 | 走法 |
|---|---|
| **Agent 编写与维护** | `app.connect` → `app.list_targets` → `page.snapshot` → 按实际用户任务编写或更新 Script。直接操作和内置助手委托分别验证。 |
| **用户录制** | `app.connect` → `record.start` → 人工操作 → `record.stop` → `record.get_steps`。将步骤放入完整 Script，检查遗漏与待配置参数。 |

### 查看、执行与保存同一份脚本

1. 只查看时用 `script.preview({path})`。在线修改前先确认工作台没有未保存的改动，再用 `script.import` 校验结构，调用 `script.open` 载入。可从[最小示例](.agents/skills/electron-cdp-test/references/script.md)开始。合法步骤和条件以[当前模型](src/types/step.ts)为准。
2. 用 `actions.execute_steps({path,includeTrace:true})` 执行已保存的稿件，或在同一次调用里用 `script` 替代 `path`，核对实际走过的步骤、目标对象及软件内的业务结果。出现失败要先判断动作是否已生效。上传、分享、提交等动作回执不明时，先查软件内记录，避免重复执行。
3. 用 `script.export({runId,path})` 把本次运行保存到用户确认的新文件，核对缺图、未走步骤和实际结果。重新导入核对分组、步骤、等待条件和预期。更新版本时由 Agent 从原稿推导功能清单，根据新界面调整受影响的序列。

可用[样品室的两个版本](test/fixtures/versioned-sample-room/README.md)练习增量维护。对照两份完整稿，查看如何保留来件登记、调整盘点流程、停用补发并增加冷藏登记。两版都在首笔写入前检查软件版本和空班次。

### 按版本使用示例

真实客户端的 v2 模板需要按本次观察替换 `{{…}}` 占位符。先核对版本、账号、任务及授权。换版或重连后重新确认页面和业务内容，无法确认就停下。模板本身不能证明本轮任务已完成。

- [CodeBuddy 5.1.0 对话历史](examples/codebuddy-history.script.json) 使用英文界面。确认对话已就绪、历史抽屉已关闭，分别绑定主页面 `HOST_TARGET_ID` 与对话页 `CHAT_TARGET_ID`。依次点击 History、Refresh、Close 各一次，核对标题消失且对话工具恢复。只验证界面操作，不导入、不发消息，也不推断网络刷新完成。
- [离线筹备室](examples/discovery-studio.script.json) 不需要替换占位符，展示如何按已有业务结果补缺、核对三类资料内容、保留草稿与避免重复写入。[运行方法](test/fixtures/discovery-studio/README.md#独立回放已有示例)包含真实 Electron 和公开 MCP 的回归命令。
- [WorkBuddy 5.13.2 单文件权限](examples/workbuddy-library-access.script.json)仅在获准上传和修改测试文件权限时使用。按[操作说明](examples/workbuddy-office-delivery.md)填写唯一测试代号 `CASE_ID`、任务标题 `TASK_TITLE` 和实测 `HOST_TARGET_ID`。前三组分开执行，查重确认不存在才上传一次。重开并核对完整目录、文件名和正文代号，再绑定 `CLOUD_FILE_TARGET_ID`。把第 4 至 7 组放入同一份副本依次执行，核对从仅协作者到链接只读、复制回执和收回访问。起点参数 `fromStepId` 不限制终点。
  若中途失败，先查同一文件的实际权限。仅在确认本轮将原本仅协作者可见的文件改成链接只读后，单独恢复并重开核实。保留原有分享，禁止发送或保存真实链接。收回访问权限不能证明地址已删除。

### 文件选择

给执行服务设置专用的 `ATG_TEST_FILE_ROOT`，将合成样例放在目录内。定位唯一的 `input[type=file]`，再用 `selectFile` 和 `params.files` 引用相对路径。多选控件按列表顺序接收文件。工作台展示完整引用，回放前检查所有分支。选择文件可能直接触发上传，请在软件里检查实际结果。系统文件框、目录选择与人工录制附件不在首批范围。

### 可直接复制的提示词

```
帮我测试 CodeBuddy 的「新建会话」功能，脚本存到 D:/scripts/new-session.json
```
```
分析指定 Electron 软件中用户能完成的任务，生成脚本，在软件内核对结果并列出未验证的路径
```
```
录一段操作：我在软件里点一遍，你记下来
```
```
上次那份脚本，改成先登录再执行，其余不变
```

---

## 📏 能力边界

| 能做到 | 做不到 |
|---|---|
| CDP 可达的 DOM 元素 | 原生菜单（非 DOM）、系统级弹窗 |
| 多层 webview（需逐层枚举） | 跨域 webview 权限不足的部分 |
| 语义断言（文字 / 存在 / 可见） | 像素级视觉回归（仅轻量基线） |
| Electron 软件 | 非 Chromium 内核的桌面软件 |

**启动和恢复**。单实例锁可能使新进程提前退出。先检查已有实例是否有获授权的调试端口。Windows 窗口最小化时可显式调用 `app.restore_window`。托盘隐藏、多窗口歧义或身份不明时不能恢复。恢复后重新观察并读回原操作结果，禁止自动补发。

**定位和悬停**。优先选唯一可见的控件，CSS、XPath 与名称等线索应同时指向它。脚本的 `hover` 步骤只移动指针。短动画中点击会等原对象稳定，若对象被替换、遮挡或移入未确认则停止。内嵌页需能核实宿主归属和可见性。

---

## 🗺️ 路线图（尚未产品化）

需求中登记、尚未交付的部分（登记处：[`docs/requirements/requirements.md`](docs/requirements/requirements.md)）：

| 项 | 状态 | 说明 |
|---|---|---|
| **脚本版本控制** | 未实现 | 想像 git 一样管理脚本步骤。`src/script/version-store.ts` 有纯数据接口，但未对用户交付 |
| **`agent.suggest_steps` / `agent.repair_steps`** | 未实现 | 根据快照或失败现场自动给出步骤补丁；目前由 Agent 直接写 Script JSON |
| **视觉断言（模型判定）** | 部分 | `visionPrompt` 断言 kind 已就绪，但依赖外部模型，需宿主注入判定函数 |
| **资源自动释放** | 部分 | MCP 结束时释放工作台连接。Windows 目录启动的应用需在会话内显式停止，借用的工作台和应用保留。 |

---

## 🛠️ 开发（贡献指南）

```bash
npm install
npm test              # 默认回归
npm run typecheck     # 类型检查
```

- 多人或多代理并行时按文件边界分工。存在写入冲突或需要独立构建时，使用 Git worktree 隔离。
- **测试先行**。根据真实用户路径复现问题，再修改实现。除默认回归和类型检查，还要核对[门控测试与运行证据](docs/test/test-cases.md)。
- 运行时常量（`STEP_TYPES` / `CONTROL_KINDS` / `ASSERTION_KINDS`，见 [`src/types/step.ts`](src/types/step.ts)）是唯一真相源，任何地方列合法值都要从它生成，禁止手写数组。
- 跨 WS、JSON 或 CDP 边界时按契约分别处理缺省参数、显式 `null` 和无效值。JSON 序列化会把数组中的 `undefined` 转成 `null`。

### 项目布局

```
scripts/targets.json           靶机清单（按 win32/darwin/linux 分支，可增补）
scripts/launch-target.mjs      统一启动器（Node，跨平台）
src/types/step.ts              STEP_TYPES / CONTROL_KINDS / ASSERTION_KINDS 唯一真相源
docs/requirements/             需求（含「以后的插件」唯一登记处）
docs/architecture/             架构详文
docs/design/                   设计规格（含 visual-mask-ui-spec）
docs/plan/                     实施顺序与验收方法
docs/test/                     测试方法、运行开关与预期结果
docs/audit/                    已验证范围和已知缺口
test/fixtures/                 可复用的样例、测试数据和图片
```

测试结束后清理本轮生成的临时配置、截图和运行日志。保留可复用的脚本、步骤配图、设计图与测试夹具。已验证行为和限制记录在[回归范围](docs/audit/2026-11-21-open-requirements.md)中。
