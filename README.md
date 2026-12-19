# Auto-Test-Generation

> 面向 **Electron 桌面客户端** 的测试自动化平台。底层用 CDP 控制真实软件，对外以 **Skill + MCP** 提供能力，支持 **Agent 驱动** 与 **脚本回放** 两种模式。

[![npm test](https://img.shields.io/badge/tests-vitest-blue)](https://github.com/heiferleaf/Auto-Test-Generation)
[![typecheck](https://img.shields.io/badge/typecheck-tsc-green)](https://github.com/heiferleaf/Auto-Test-Generation)

**唯一产物是 Script JSON** —— 无论用户录制还是 Agent 生成，最终都是同一份 JSON，两种模式可以随时互换、互相改写。

---

## ✨ 特性

- **真机驱动**：通过 CDP 连上带调试端口的桌面软件（CodeBuddy / WorkBuddy / VS Code 等），操作真实界面，不是模拟。
- **双模式互通**：用户手动录制 ⇄ Agent 生成脚本，产物同构，可互相改写。
- **统一脚本模型**支持顺序、选择、循环、等待和断言。导入时校验结构，执行前再检查完整稿件，包括未选择的分支。
- **MCP 工具集**：23 个 stdio MCP Tool，Agent 直接用自然语言指挥平台录、探、写、跑。
- **可视化工作台**展示脚本结构、步骤状态、可用的对象高亮和失败现场。配图缺失时保留提示。
- **Agent 自证可用 SOP**：生成的脚本必须真实回放跑通才算交付，而非「写完即交付」。

---

## 🚀 快速开始

```bash
npm install
npm test              # 默认回归（真机测试另行开启）
npm run typecheck     # 类型检查（tsc）
npm run ui            # 手动启动网页工作台
npm --silent run mcp  # 供 MCP 客户端启动的 stdio 入口
```

在受信任的项目根目录打开客户端，确认已加载 [MCP 配置](.codex/config.toml) 中的 `electron-auto-test` 和 [Agent 使用指南](.agents/skills/electron-cdp-test/SKILL.md)。客户端按需启动 stdio 服务。确认工具列表包含 `app.connect` 和 `actions.execute_steps`，再用 `workbench.start` 获取真实工作台地址。

也可手动启动目标软件。直接使用下列 Node 入口时需指定 `--port` 或设置 `CDP_PORT`。

```bash
node scripts/launch-target.mjs --name codebuddy --port 9222
```

> MCP 的 `launch-target` 和 Windows 的 `.cmd` 入口省略端口时从目录默认值寻找空闲端口。CodeBuddy、WorkBuddy、VS Code 默认分别为 `9222`、`9233`、`9244`。显式指定的端口被占用时启动失败。已有实例通过 `app.connect` 连接。

---

## 🏗️ 架构

三层，上层不关心下层实现细节：

```
┌─ Skill + MCP ────────── 对外能力层（Agent 只用这一层）
│    .agents/skills/electron-cdp-test/      给 Agent 的行为准则
│    src/mcp/                              23 个 stdio MCP Tool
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

## 🧰 MCP 工具（23 个）

| 组 | 工具 | 用途 |
|---|---|---|
| **靶机** | `launch-target` | 拉起被测软件，返回**实际**端口（不要假设 9222） |
| | `target.stop` | 仅停止本会话保存了进程句柄的实例。目前 Windows 启动器提供此能力，其他平台需自行退出软件。 |
| **工作台** | `workbench.start` | 启动或复用工作台，返回实际 URL。端口被未知服务占用时需另选端口。 |
| | `workbench.stop` | 停掉本会话起的工作台 |
| **连接** | `app.connect` | CDP 连上带调试端口的进程；`appPath` 可直接给可执行文件路径 |
| | `app.disconnect` | 断开 |
| | `app.list_targets` | 列出本次能绑定的页面和内嵌界面。写脚本前先调，核对清单和软件可见区域，未列出的界面要记录缺口。 |
| **探查** | `page.snapshot` | 某层的可交互节点快照 |
| | `page.read_options` | 读取原生下拉框的分组、显示标签、实际值、禁用和选中状态。用返回的 `nextOffset` 续读，直到为 null。 |
| | `page.read_text` | 读取指定界面或唯一结果区的渲染正文，核对列表、弹窗、未知回执。排除编辑草稿，超过 4000 个码点标明截断。 |
| | `page.click` / `page.fill` | 单步探针（确认 locator 用） |
| | `page.wait` / `page.waitUntil` | 等待；`waitUntil` 支持 `textContains` 等断言 |
| | `page.screenshot` | 用 `targetId` 指定界面，用 `highlight` 传定位对象，例如 `{"highlight":{"role":"button","name":"保存"}}` |
| **脚本** | `script.import` | **校验并解析** Script JSON（非法步骤类型在这一步被拒） |
| | `script.export` | 序列化为 JSON 字符串（存盘前先调） |
| | `script.open` | 推进工作台 UI |
| **执行** | `actions.execute_steps` | 执行脚本，失败时定位步骤。可用 `includeProgress: true` 读取本轮步骤状态。 |
| | `assert.run` | 执行单条断言 |
| **录制** | `record.start` / `record.stop` / `record.get_steps` | 同一会话内停录得到 `{ events }`，再取 `{ steps }`。把其中的步骤数组放进 Script。 |

---

## 🧭 两条使用路径

| 场景 | 走法 |
|---|---|
| **Agent 编写与维护** | `app.connect` → `app.list_targets` → `page.snapshot` → 按实际用户任务编写或更新 Script。直接操作和内置助手委托分别验证。 |
| **用户录制** | `app.connect` → `record.start` → 人工操作 → `record.stop` → `record.get_steps`。将步骤放入完整 Script，检查遗漏与待配置参数。 |

### 查看、执行与保存同一份脚本

1. 用 `script.import` 校验结构，调用 `script.open` 在工作台查看步骤、分支和配图。可从 [Skill 中的最小示例](.agents/skills/electron-cdp-test/SKILL.md) 开始。合法步骤和条件以[当前模型](src/types/step.ts)为准。
2. 用 `actions.execute_steps` 执行同稿，核对实际走过的步骤、目标对象及软件内的业务结果。出现失败要先判断动作是否已生效。上传、分享、提交等动作回执不明时，先查软件内记录，避免重复执行。
3. 将 `script.export` 返回的 `json` 写入文件。按路径重新导入，核对分组、步骤 ID、等待条件和预期结果。更新版本时从原稿推导功能清单，根据新界面调整受影响的序列。

可用[样品室的两个版本](test/fixtures/versioned-sample-room/README.md)练习增量维护。对照两份完整稿，查看如何保留来件登记、调整盘点流程、停用补发并增加冷藏登记。两版都在首笔写入前检查软件版本和空班次。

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

**已知限制**：靶机已运行时再拉起会被**单实例锁**接管，调试端口不会开启。要么先关掉软件，要么用 `app.connect` 连现有实例。

---

## 🗺️ 路线图（尚未产品化）

需求中登记、尚未交付的部分（登记处：[`docs/requirements/requirements.md`](docs/requirements/requirements.md)）：

| 项 | 状态 | 说明 |
|---|---|---|
| **脚本版本控制** | 未实现 | 想像 git 一样管理脚本步骤。`src/script/version-store.ts` 有纯数据接口，但未对用户交付 |
| **`agent.suggest_steps` / `agent.repair_steps`** | 未实现 | 根据快照或失败现场自动给出步骤补丁；目前由 Agent 直接写 Script JSON |
| **视觉断言（模型判定）** | 部分 | `visionPrompt` 断言 kind 已就绪，但依赖外部模型，需宿主注入判定函数 |
| **资源自动释放** | 部分 | 工作台 / Agent 自拉靶机可清理；用户自己开的软件刻意不代关，会话级全自动清理待补 |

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
