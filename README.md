# Electron Flow Studio

**电子应用流程工作台**让 Agent 在获准连接的 Electron 桌面软件中发现用户能做的事，把操作写成可读、可编辑、能在真实软件里重放的测试脚本。

例如测试一款能制作文档的软件，Agent 可以先让软件生成文档，再像用户一样点开文件、核对正文、从工具栏上传，最后重新打开资料库里的同一份文件。每段操作都有自己的成功条件。软件更新后，从原脚本找出受影响的流程，修改并回归即可。

[快速开始](#快速开始) · [接入 Agent](#接入-agent) · [脚本和工作台](#脚本和工作台) · [MCP 工具](#mcp-工具) · [适用范围](#适用范围) · [开发与验证](#开发与验证)

| 组件 | 职责 |
| --- | --- |
| [MCP 服务](src/mcp/tool-catalog.ts) | 通过 Chrome DevTools Protocol（CDP）连接软件，提供查找控件、观察结果、执行步骤、录制和脚本文件操作。 |
| [配套 Skill](.agents/skills/electron-cdp-test/SKILL.md) | 给 Agent 的操作指南。自主探索后可按需[检查遗漏](.agents/skills/electron-cdp-test/references/discovery.md)，另有[编写脚本](.agents/skills/electron-cdp-test/references/script.md)、[复验](.agents/skills/electron-cdp-test/references/run.md)和[版本维护](.agents/skills/electron-cdp-test/references/maintain.md)说明。 |
| [网页工作台](.agents/skills/electron-cdp-test/references/workbench.md) | 查看步骤、分支和配图，在线插入、修改、调序、录制和回放。与 MCP 共享执行会话。 |
| [Script JSON](src/types/step.ts) | 可保存的交付文件。记录功能组、定位、动作、判断、等待、预期和可选的步骤图。 |

## 快速开始

在仓库根目录使用 **Node.js 24.22.3** 和 npm。其他版本需满足[锁定依赖](package-lock.json)的要求，当前 jsdom 要求 `^22.22.2 || ^24.15.0 || >=26.0.0`。Windows PowerShell 可以用 `npm.cmd` 代替 `npm`。

```sh
npm ci
npm run demo
```

1. 终端会打印运行环境和一个本机地址。保持终端开启，手动打开该地址。首次运行无需账号、模型密钥或已有的被测软件。
2. 选择[示例脚本](examples/discovery-studio.script.json)中的步骤，查看网页、演示和文档的操作及配图。找到切换手机版、翻到第二页、添加批注和保存个人便签的步骤。
3. 点击「运行全部」。已有资料应直接核对，批注和便签不应重复新增。回到终端按 Enter 退出并清理本次示例。

示例通过公开 MCP 执行，使用隔离的本地合成数据。默认查找 Chromium、Edge 或 Chrome，也可以设 `ATG_CHROME_PATH` 或运行 `npx playwright install chromium`。要在 Electron 中验证，先把 `ATG_RENDERED_TEXT_ELECTRON` 设为通用 Electron 运行时的可执行文件路径。终端标明实际使用的环境。浏览器模式用于体验工作台，真实产品要单独接入验证。

## 接入 Agent

在受信任的项目目录安装依赖后，使用 [Codex 配置](.codex/config.toml)或 [CodeBuddy 配置](.codebuddy/mcp.json)。保留服务名 `electron-auto-test`、Skill 名 `electron-cdp-test` 和已有脚本标识，旧稿可以继续导入。

- 客户端按需启动 stdio 服务，无需另开终端常驻。其他支持 MCP 的客户端可将工作目录设为仓库根目录，启动命令设为 `npm --silent run mcp`。长脚本建议留出 930 秒的工具调用超时。
- 在工具清单里检查 `app.connect` 和 `actions.execute_steps`。有些客户端显示带前缀的名称，例如 `mcp__electron_auto_test__app_connect`。清单为空时先检查客户端实际使用的 Node.js 版本、工作目录和项目配置是否加载。更新仓库后，请 Agent 核对 `page.snapshot` 是否同时提供 `targetId` 和 `locator`。如果仍只显示前者，先保留当前稿件，重新连接项目 MCP 或从项目根目录新开会话。限定区域的任务不能退回整页读取。
- 让 Agent 加载[操作 Skill](.agents/skills/electron-cdp-test/SKILL.md)。首次使用会介绍网页工作台。新建脚本前由你选择保存位置。只看稿、执行已有稿和探索软件可以分开进行。

### 可以这样提需求

> 分析这款 Electron 软件中普通用户能完成的任务，按功能分组，把能安全重放的脚本存到 D:/tests/flows.json。可使用合成数据，不发给他人。分别列出已验证、漏写和无法验证的功能。

> 运行 D:/tests/flows.json，核对每个分支和实际新增的记录。失败时保留现场，告诉我哪些操作已经生效。

> 软件已经升级。根据旧稿检查入口、操作顺序和结果的变化，保留未受影响的步骤，另存更新稿并回归。已有记录不得重复创建。

> 打开工作台，载入这份脚本。我要看每一步的位置，再亲自录制一段补充操作。

### 连接自己的软件

Windows 上告诉 Agent 软件名称即可。Agent 用 `app.discover` 查找安装位置、进程和调试端口，包括未登记的应用。已有获准的端口时按实际端口连接。软件尚未运行且获准启动时，可以用 `app.connect({appPath})` 选择空闲端口并启动。运行中的软件未启用调试时，先确认能否安全重启。

Agent 再通过 `app.list_targets` 和界面内容核对软件、身份及当前对象。用户无需填写窗口编号。需要共同操作时，使用 `workbench.start` 返回的实际地址。也可用 `npm run ui` 单独启动在线工作台，普通首页会尝试连接软件。开发用的 `?demo=1` 仅模拟界面交互，不得用于验证软件效果。

关闭时区分已有实例和本次启动的实例。仅按端口连接的应用会保留。`app.disconnect` 会请求退出由 `app.connect({appPath})` 启动的子进程。Windows 上用 `launch-target` 启动的实例，需在同一会话中用 `target.stop({port})` 显式停止。详见[接入与退出](.agents/skills/electron-cdp-test/references/connect.md)。

## 脚本和工作台

### 从操作到结果

把一个用户任务写成有名称的步骤组。点击、悬停、填写与清空、下拉选择、附件选择可以组合使用。支持顺序组、条件分支、固定次数和有上限的条件循环。可等待指定时间、元素出现或可见、整页或局部文字出现，结束时检查实际结果。

例如提交工单，先确认编号与状态，只有待提交时才点击一次。等待同一工单变为已提交，重跑时核对已有结果。完整的[工单 JSON 示例](.agents/skills/electron-cdp-test/references/script.md#可导入示例)展示了如何写条件。

| 我要做什么 | 入口和效果 |
| --- | --- |
| 只看文件 | `script.preview({path})` 返回独立只读链接。无需连接被测软件，不能执行或录制，也不影响在线稿。只能查看文件中已有的图。 |
| 修改或录制 | 先保留未保存的改动。用 `script.open({script})` 替换在线共享稿，或在工作台导入。可从空稿手工插入动作或检查，修改已有步骤并调整顺序。录制时由发起端停止，核对步骤后再重放。 |
| 检查稿件 | `script.import({path,includeShots:false})` 返回无图副本供分析。用 `script.export({script,requireRunnable:true})` 检查全部分支的执行字段。两者都不会执行软件操作。 |
| 执行 | `actions.execute_steps({path,includeTrace:true})` 直接读文件。也可以用 `script` 替换 `path`。无需先打开浏览器。检查实际经过的分支、失败步骤和软件里的新结果。 |
| 交付 | 本轮结束后用 `script.export({runId,path})` 保存到新文件。按步骤区分已配图、缺图、未执行和没有单一对象。重新导入并预览核对。 |

**避免重复提交。** `fromStepId` 仅指定起点，后续组仍会运行。只复查一组时保留前提并单独编排。执行超时或失联时，先查原对象的状态和实际记录数。不要为补图或补轨迹重复提交。轨迹给出各步骤的结束次数和最近最多 100 条事件，省略数量见 `trace.omitted`。实际写入次数以软件结果为准。

### 可复用示例

| 示例 | 用法 |
| --- | --- |
| [筹备室](examples/discovery-studio.script.json) | 随 `npm run demo` 运行。展示首次创建、只补缺少的资料和重复运行。 |
| [样品室的两个版本](test/fixtures/versioned-sample-room/README.md) | 对照两份稿件，保留登记、修改盘点、停用补发并新增冷藏登记。 |
| [CodeBuddy 5.1.0 对话历史](examples/codebuddy-history.script.json) | 英文界面下打开、刷新和关闭历史抽屉。检查对话工具恢复，不发送消息。 |
| [WorkBuddy 5.13.2 专家目录](examples/workbuddy-experts.script.json) | 中文“专家”页。搜索、筛选、切换专家团和排序后分别恢复。不会召唤专家。 |
| [WorkBuddy 文件操作](examples/workbuddy-office-delivery.md) | 从对话进入作品，分别操作预览、个人资料库和[单文件访问权限](examples/workbuddy-library-access.script.json)。含外部可见性变化的步骤需要单独授权。 |

后三项与产品版本和界面语言有关。Agent 先确认实际页面、初态和授权范围，有占位符时先替换。

运行专家目录示例前，Agent 先确认只有一个匹配的主界面，打开“专家”页，选中“专家”“全部”和“综合”。首步会替换搜索内容，搜索框已有文字就先停下。示例按 2026-12-31 公开目录中的文字等待结果，8 个 `waitUntil` 步骤各设置了 9 秒的条件等待时限。文字出现后还应核对选中项和排序。目录更新时，先核对列表实际变化，再调整等待文字。结束或中断时，核对搜索框、分类、类型、排序和首批条目，必要时清除本次搜索并恢复初态。

## MCP 工具

| 用途 | [公开工具清单](src/mcp/tool-catalog.ts) |
| --- | --- |
| 找到并管理软件 | `app.discover`、`launch-target`、`target.stop`、`app.connect`、`app.disconnect`、`app.list_targets`、`app.restore_window` |
| 观察界面与核对结果 | `page.snapshot`、`page.read_text`、`page.read_options`、`page.screenshot` |
| 单步操作及等待 | `page.click`、`page.fill`、`page.wait`、`page.waitUntil`、`assert.run` |
| 管理并执行脚本 | `script.import`、`script.export`、`script.open`、`script.preview`、`actions.execute_steps` |
| 工作台与录制 | `workbench.start`、`workbench.stop`、`record.start`、`record.stop`、`record.get_steps` |

## 适用范围

- **软件**需允许调试连接，并能暴露可识别的界面、对象和结果。支持普通页面、可访问的同源子页及可核实归属的内嵌页面。原生系统对话框、自绘区域、权限受限内容及仅特殊快捷键或手势可达的任务另行评估。
- **覆盖**按任务、状态、对象、动作和结果核对。发现入口、写入脚本、执行通过、业务结果已核实分别记录。一个按钮指向多个可见对象时，应收紧定位。发现有遗漏要补入清单，已知任务执行失败要作为缺陷排查。详见[覆盖方法与反例](docs/design/interaction-completeness.md)。
- **文件选择**需为执行服务设定专用的 `ATG_TEST_FILE_ROOT`。`selectFile` 通过相对路径给原生文件输入框提供测试文件，可能立即触发上传。支持 Agent 写稿、工作台手工添加、修改和回放。录制时需另行补写文件选择步骤。
- **数据**仅在受信任的本机环境使用。工作台限制本机访问，不提供本机多用户身份隔离。脚本、配图和结果可能包含敏感内容。只运行可信脚本，上传、分享和修改权限前确认授权。外站验证和网络请求采集由其他系统负责。

## 开发与验证

```sh
npm run typecheck
npm run build
npm run check:atoms
npm run check:flows
npm run check:studio
npm test -- --pool=forks --maxWorkers=1 --minWorkers=1
```

先核对原子操作，再验证流程组合和工作台。上面的全量命令每次只启动一个测试进程，避免 Windows 上多个测试同时占用资源。它不会改变超时或筛掉用例。要执行离屏 Electron 回归，将 `ATG_RENDERED_TEXT_ELECTRON` 设为 Electron 可执行文件路径，准备好 Chrome 或 Playwright Chromium，再运行 `npm run check:electron`。可用 `ATG_CHROME_PATH` 指定工作台浏览器。设置 `INDEPENDENT_BROWSER_LIVE=1` 后运行 `npm run check:studio`，可连同实际浏览器中的断线重连一起验证。默认测试会跳过需要额外环境的用例。查看[测试说明](docs/test/test-cases.md)中的开关、独立桌面和真实客户端前提。

[需求与用例](docs/requirements/requirements.md) · [架构](docs/architecture/architecture.md) · [接口设计](docs/design/design.md) · [执行时序](docs/design/electron-coverage-and-replay.md) · [实施计划](docs/plan/plan.md) · [已验证范围与限制](docs/audit/2026-11-21-open-requirements.md) · [协作规则](AGENTS.md)
