# 验收方法与测试清单

## 模块职责与运行开销

- [独立加载](../../test/architecture-boundaries.test.ts)在新的 Node 进程中记录实际加载的模块。工具枚举及脚本导出、手中稿解析和独立适配器回放都不引入工作台、具体浏览器驱动。单独加载驱动不引入界面代码。另设主动加载阳性对照。缺少模块钩子时记为未验证。正式 stdio 入口见[整合回归](#整合回归)。
- [大组运行](../../test/session-wide-group.test.ts)用普通 Node 栈从 131,072 项顺序组的倒数第二项开始，最后一项失败。核对只执行这两项、失败现场和下一稿恢复。非法尾项拒绝且保留旧运行。该用例不评价前端渲染十万行的性能。

## 等待与后续操作

**标准文本框和自动保存**。设置 `NATIVE_TEXTAREA_LIVE=1` 与 `INDEPENDENT_CHROME_EXE`，执行 `npm.cmd test -- test/native-textarea-commit.browser.test.ts`。从公开工具核对整段输入的自动保存次数、字面内容和后续提交。检查混合换行、首尾空行、空串、长度边界、临时收紧上限、取消、移焦与重绑定。控件已空而提交缓存未清时，仍须更新一次缓存再提交。断开已聚焦的编辑连接，再用独立观察连接在邻栏执行删除或写入相同文字，确认用户操作照常生效。额外设置 `ATG_RENDERED_TEXT_ELECTRON` 执行 `test/native-textarea-commit.electron.test.ts`。分别检查停止传播和取消。写入前被拒时原稿及邻稿均不变。写入后应用立即回退或移除控件时保留已发生的输入次数，不重试，两类失败都不触发后续提交。

在[等待边界](../../test/wait-clock-boundary.test.ts)用可控时钟核对普通等待和超出一次计时范围的固定等待。到期前后核对后继操作次数，不能只检查定时器入参。通过 MCP 分别传入省略、零、空白及错误类型，确认错误参数不触发软件操作。另在实际运行中核对短等待、真实条件和超时反馈。

## 在线稿件与失联

在[工作台编辑框](../../test/online-draft-disconnect.test.ts)输入未应用的值，分别触发空闲断开、旁观运行或点选时断开、软件单独掉线和未连接的运行提示。检查连接状态、原稿与未应用的值、已确认终态和步骤图。断线后不向软件发送新动作，本地仍可保存和导出。区分空闲中断与运行回执未知，验证另一客户端持有的真实操作不被本页取消或重复执行。 [双端运行](../../test/online-failure-handoff.test.ts)在已取得失败图片、仍在读取高亮时断开软件，验证发起端与旁观端收到本轮失败，显示同一张可用图片且未重复操作。

从[网页点击重新连接](../../test/online-workbench-reconnect.test.ts)，独立核对同会话、异会话、错误端口、软件单独断开和重复点击时服务实际收到的请求。检查恢复前后的输入框与配图、终态、不同稿件冲突提示和新订阅次数。代理及用户均未明确操作时没有业务下发。 在获知本端执行编号后、首次进度前失联，恢复时既有本端结果对照，也有不同稿和其它运行的反例。读取未连接状态后让第二个客户端先连接另一款软件，旧请求和迟到推送不得让连接退回或误发。

[切换竞争](../../test/recover-application-race.test.ts)让新连接先完成、仍在接入、已经掉线或迟到，分别核对实际触发次数。网页初始已声明的软件也要覆盖。服务与网页各自验证端口不匹配，暂缓新软件的页面广播时也要在服务派发前拒绝运行、录制与点选。未变更端口时保留正常行为。

2026-12-29，已启用真实浏览器用例的恢复、端口和相邻回归共 22 个文件 285 例通过。独立使用两个 Chromium 153、真实工作台、WebSocket 和应用适配器。原页面断线后重连、接入尚未完成或已经完成时，都没有发往另一软件的运行。刻意延迟广播，来自原页的五次运行、点选或录制请求在服务端全部拒绝，两个软件均未收到误操作。正常对照各点击一次。另验首次接入失败、保留未应用输入、恢复同轮回执及重跑更换失败图。独立复查兼容路径 33 项通过，已计入上述范围。

在[补拍过程中](../../test/download-current-script.test.ts)分别先导出、先断线和先换稿。用两份步骤编号相同、内容及图片不同的稿件，检查点击时确定的稿件、补拍是否仍然有效、实际下载次数和下载内容。后续稿件仍能独立修改和导出。 同时发起两次导出并让两张图交换回包次序，其中一张失效时仍要等待或保留另一张有效图片。

## 如何验收已知功能

1. 确认用户任务与前提。初次自主发现的范围单独统计。用户补充的任务和独立发现的漏项都加入已知集合，不回填首次发现数量。
2. 对已知集合逐条核对导入后的脚本、实际执行路径、正确对象、界面响应、最终结果和次数。执行通过数、失败数、未验证数之和必须等于已知任务数。必要步骤无法成稿也计失败，不能只统计已写入的步骤。
3. 例子为独立确认十项，首次发现九项。第十项经用户补充后仍要验十项。若其中一项提交两次，即使整稿返回成功，执行也最多通过九项。发现率与已知功能的可执行性分别报告。
4. 失败先复现用户路径，再分别用最小 MCP 操作和导入后的完整脚本定位。记录前提、首次偏差和处理办法。仅在该业务能够重新通过后关闭缺陷。因未获授权而没有执行的场景列未验证。只要实际观察到额外写入，正确性立即判为不通过。

## 交付文件和离线工作台

[保存前的整稿检查](../../test/script-export-readiness.test.ts)通过实际 stdio 调用 `script.export`。传 `requireRunnable:true` 时覆盖未走的分支、零次循环、误放在参数里的定位和合法清空。拒绝后原路径仍可使用。检查期间不得启动软件、读附件或改变在线稿和已有运行。普通草稿、旧顶层自定义字段以及已完成运行的导出分别复验。

- 保持在线稿 A 与结果。用真实 MCP 预览不同内容的 B，打开和刷新链接，逐项点选 B 的相邻控件和不同分支。在线稿和结果不变。离线入口不发起调试、WebSocket 或执行请求，显式端口、演示参数、旧链接无例外。同一标签页试 A 链接切换到 B、后退、失效、清除及晚到响应。没带稿时可导入本地文件，坏文件不冒用上一稿。换稿、坏图、无图、计时和快速切换时不串图。正常入口对照可执行。
- 先借用 A，再并发提交预览并选择 B。预览要么绑定 A，要么安全拒绝。不能将 A 的文件送给 B 并在送达后才报错。新请求可以在已选的 B 正常预览。
- 带图稿分别用完整导入和不带图导入，逐项核实只有 `shots` 变化。公开 MCP 按 `path` 运行落盘文件，以与手中稿等价的初态对照分支、次数、回执和重新导出。冲突来源、文件缺失和后段非法时业务零动作。
- 从没图的稿开始，实际执行后用本轮标识保存到已确认路径，检查原始 JSON 可重新导入。对照同名目标、子页面和未走分支，逐项核实图中框像素和展示的图。关闭软件后从文件再次查看。同名文件、仍在运行、错误或过期标识、已有旧图的跳过分支都不能造成覆盖或虚假配图。

| 交接点 | 实际检查 | 判据 |
| --- | --- | --- |
| 工作台与软件 | [选工作台](../../test/preview-session-binding.test.ts)、[读稿期间换连接](../../test/file-connection-binding.test.ts) | 读取前记录会话。分别模拟启动未完成、首次读稿、共享工作台切换端口、断开后连回、换回原端口及暂扣通知。过期请求零动作，稳定连接只执行一次。缺少有效代次的旧工作台提示升级，内存稿和只读请求仍可用。 |
| 文件与回执 | [直接执行](../../test/script-file-replay.test.ts)、[保存](../../test/run-export-file.test.ts)、[传输上限](../../test/workbench-transfer-size.test.ts) | 测试重复路径、损坏编码、写入中断、临时文件暂时占用、同名并发发布、含大图的工作台与小回执。完整报文超过限制不能截断后当成功。 |
| 看稿与回放 | [只读入口](../../test/script-preview-mcp.test.ts)、[真实浏览器](../../test/offline-preview-live.browser.test.ts)、[运行配图](../../test/run-export-evidence.browser.test.ts) | 点开两份稿各自的图片，对照框线像素和被操作对象。未走分支、失败、缺图、过期与正常交付分开检查。 |
| 编辑与执行 | [在线编辑](../../test/workbench-edit-lifecycle.browser.test.ts)、[争用及晚到状态](../../test/workbench-contended-run.test.ts) | 在真实浏览器中调整配送顺序，取消一次插入、插入提交前检查、改稿、导出再导入。对照图源、框线和实际订单数量。另以两个 WebSocket 客户端分别从相同和不同起点提交同一正文。被拒方不得短暂认领另一端的进度，也不得丢失拒绝提示或在导出中混入另一端的图片。 |
| 图片损坏 | [在线工作台](../../test/workbench-damaged-image.browser.test.ts) | 真实浏览器独立确认截断 PNG 无法解码，选择该步检查清图和损坏原因。切到完好步骤、换稿后补发旧图错误，确认新图仍在。 |
| 失败图归属 | [失败现场与悬停](../../test/workbench-preview-ownership.test.ts) | 保留整体失败原因。预览其它步骤时不沿用旧现场说明。模拟在旧图脱离后才触发加载，不能往新图片上补画旧红框。 |
| 重连与遮挡 | [同名内页](../../test/isolated-frame-screenshot.browser.test.ts)、[鼠标可穿透浮层](../../test/transparent-frame-layer.browser.test.ts) | 名称和地址相同、创建顺序与布局不同时只使用原页面。宿主钟暂停或解绑回执迟到不阻塞业务断言。透明层不改变内容时核对整张图片，画布、封闭影子树和 CSS 替换图片确实绘制时拒绝保存。 |

2026-12-27 文件交接增量在单独检出的版本通过 6 个文件、39 个用例。连同会话切换、录制消息和工作台能力检查共通过 117 项，另 1 项未启用。两组计数有重合。独立审查发现旧版本工作台无法核实切换，六种旧端或无效代次原本均会下发动作，现均在执行前拒绝。

### 重连后查看作品

WorkBuddy 5.13.2 使用已保存的合成 HTML。项目公开 MCP 从软件内搜索结果打开作品，用独有正文确认实际内容。普通分栏可读，框架边缘无法确认无遮挡，拒绝输出图。放大后保存由等待元素、等待对象内文字、断言正文组成的三步稿。断开并重开工作台，重新确认同一软件的调试端口和作品，按 `path` 执行原稿。三步均通过，按本次 `runId` 导出的三张 803 × 450 配图各自与首轮逐像素一致。离线链接生成成功，浏览器端无执行能力由独立页面用例核实。

再从普通分栏启动同一份操作序列，在三项文字检查前加入点击放大及等待还原按钮，最后点击还原。六步均通过，收到六张图。三张正文图仍与首轮一致，界面恢复为原大小。该例使用应用内真实按钮，未操作外站或增加云端写入。关闭合成标签和测试服务，确认本轮隔离桌面的应用进程与调试端口已退出。脚本使用本次应用中的页面编号，未验证重启应用后原编号还能使用。

## 同一功能的三条路径

以能按普通使用习惯办成的任务为基准。固定软件版本、账号能力、业务数据和起点，在可恢复的独立布局中依次核对用户操作、未经手修的录制稿重放、通过公开 MCP 观察后另写的 Agent 稿重放。操作时另行观察对象、参数、顺序、副作用及终态。无法安全复位的真实写入分开用样例，不为对照重发。单独记录未测范围。

- 动态订单依次查看明细、核对订单、确认入库、归档。子页出现、被替换或关闭时，区分软件是否响应、MCP 是否找到该页、录制是否留存、执行是否落到原对象。
- 从多份资料中打开指定文件，再选择该文件的分享入口。在两个布局中分别核对文件名、实际内容和分享面板所属对象。误点整个会话、同名按钮或只有点击回执都算失败。仅在本地受控样例执行，不发送消息。

2026-12-27 的[文件分享对照](../../test/user-task-parity.browser.test.ts)在离屏 Electron 45.4.1 通过 8 项。列表和卡片各自从同一初态开始，分别核对文件正文、实际按下的分享入口、方式与仅查看草稿。另验证快速分享可产生相同终态，不能混淆入口。重复标识无法唯一定位时，不能按下任何按钮。这里独立编排已知任务，不衡量模型自主发现。

同日实装 WorkBuddy 5.13.2 由一个公开 MCP 会话点击本轮合成 HTML 文件，另一专用会话采集这一次点击。关闭预览，原始步骤不修改，经导出和导入重放，激活的文件和三项独有正文一致。点击前后页面标识相同，内层预览重新建立。该次验证是同一应用会话内的文件重开，未验证重启恢复或真人操作体验。

> 按需求场景选择可复现的测试入口。历史通过数仅说明对应版本的实测范围。
> 项目约定见 [项目约定](../../AGENTS.md)。日常使用 `npm test` 启动默认回归，真机用例按环境开关启用，
> 真机测试靠 `CODEBUDDY_LIVE=1` / `WORKBUDDY_LIVE=1` 环境变量开启，命令仍是 `npm test -- <文件>`。

## 按名接入与打开内嵌资料

- Windows 用 `test/windows-discovery-bootstrap.test.ts` 验证启动器与主程序不同名时的单安装、双安装、主窗口与端口归属。使用临时程序、实际回环监听与版本资源，安装登记和两项主窗口属性由替身提供。相邻目录、元数据不完整、辅助进程及他人端口不能构成有效证据。追加同名、访问失败和 PATH 成本用例。同一文件的完整档案和仅有进程路径的记录分别按正序与逆序输入。独立产品与辅助程序或服务同名时，只有前者及所属监听可以返回。 版本判定的四个反例使用独立编译的真实程序。再用四份按字节核对的同版程序从原路径启动，比较前后两组的进程路径、元数据和实际端口集合。2026-12-29 单独运行 29 项通过，版本字段用例耗时 16.33 秒，保留 35 秒上限。
- Windows 启动测试按文件元数据复用临时程序，单批最多并行启动三个实例。程序须以当前用户权限运行。逐项核对 PID、实际端口和回收结果，启动失败也要释放同批其余实例。不能通过延长超时或跳过监听检查消除失败。
- 在独立测试桌面从公开 MCP 和工作台观察同一内嵌资料。对照原生客页与内层文档各自的可见内容、像素范围、高亮和元素位置。用带偏移和边框的区域排除同名容器误截，内容受遮挡、坐标不可核实或已换页时不得返回错误图片。分别报告可读取正文、实际截图及高亮的结论。
- `test/screenshot-document-ambiguity.test.ts` 先核对原订单的截图和高亮，在取图期间替换为相同地址和尺寸的另一订单。核对图片与真实参考像素，也检查新文档是否出现了错误的节点或属性修改。此检查不覆盖纯样式表 API 的短暂变化。原生客页另模拟执行上下文编号复用，文档替换、框架和图像来自真实 Electron。
- 在 `test/independent-webview-lifecycle.test.ts` 中让初始上下文消息早于确认结果，区分成功、失败和超时。失败后核对收尾、调用者读到的错误和再次发现是否会复用失效会话。

## 录制输入和停止交接

- 在同址同名输入框中持续输入与重载后重新输入分别验收。检查用户实际输入、共享预览、停录、最终步骤。前者保留最终值，后者须保留两段输入及各自末值。段内允许保留真实前缀或合并相邻输入。定位器、地址、显示值都不能单独证明对象相同。
- `test/recording-cross-document-edit.browser.test.ts` 用 `RECORD_STOP_LIVE=1` 在独立桌面核对同源子页和主页面输入。键入 A、在不移走光标的工具栏保存、追加 B。要求保存时确为 A，最终输入框为 AB，同时核对停录、归档和原样重放的实际写入。另测无保存时的连输和从页面快照单独写稿。
- 向停止入口分别提供空数组、无回执和混有损坏项的回执。核对初次与再次读取的归档内容及步骤标识。空闲时再次停录也只能返回上次完整数据。明确拒绝开录时，上轮完整预览仍可追加或忽略。观察端在开录等待期断线，未完成的预览必须撤下，已有用户稿仍可编辑。

## 组结束与会话交接

- `test/error-report-contract.test.ts` 在动作只执行一次的前提下，核对超过四千字的失败信息、独立的深层原因、相似的记录编号及循环原因链。重复展示整段错误不能挤掉在长度限制内本可读到的实际原因。

- `test/expression-observation.test.ts` 核对表达式条件和动作分开派发、旧端拒绝和错误传播。设置 `EXPRESSION_OBSERVATION_LIVE=1`、`INDEPENDENT_CHROME_EXE` 和 `ATG_RENDERED_TEXT_ELECTRON` 后，分别用 `npm.cmd run test:desktop -- test/expression-observation.browser.test.ts` 与 `npm.cmd run test:desktop -- test/expression-guest.electron.test.ts` 执行真实条件。检查操作次数和回执，包含可读的真和假、抛错、写入、异步值、同名子页以及页面替换。用 `test/portable-business-replay.browser.test.ts` 分别在主页面与独立内嵌页检查样例稿。空稿通过，已有草稿不动，错误文件、不可见的预览和已撤销的分享记录应正常判假。仅因受限求值报错而失败不能当作识别了错误对象。
- `test/group-postcondition*.test.ts` 与 `test/group-expectation-compatibility.test.ts` 覆盖判断为假、零次与满次数循环、终态不匹配、检查失败不重复写入、起点未到达、编辑保真和实际轨迹。设置 `GROUP_POSTCONDITION_LIVE=1` 与 `INDEPENDENT_CHROME_EXE` 后用 `npm.cmd run test:desktop -- test/group-postcondition.browser.test.ts` 核对主页面的新回执。子页同文、输入区、隐藏副本均不能代替。拒绝后修改页面，再检查保存的失败底图与高亮位置。
- `test/workbench-script-capabilities.test.ts`、`test/workbench-stop-receipt.test.ts`、`test/workbench-abandoned-start.test.ts` 从调用端核对旧服务、能力读取中换主、同时停止、启动失败和退出时重叠清理。用受控子进程检查停止信号与实际退出的时间差。另用 `test/workbench-stdio-process.test.ts` 覆盖真实 MCP 输入结束、自建服务退出和借用方存活。

## 输入时编辑宿主被复用

设置 `EDITCONTEXT_IDENTITY_LIVE=1` 和 `INDEPENDENT_CHROME_EXE`，运行 `test/editcontext-identity.browser.test.ts`。浏览器不派发特定原生输入事件时，该分支计为跳过。

角色和名称指向唯一的 EditContext 编辑器。聚焦或全选后改名、出现可操作的同名项时，原文本和旁边字段必须保留，不能收到实际输入、删除或后续提交。对照组包含唯一未改名的目标以及隐藏副本，必须观察到真实替换和清空。主页面和同源子页分别核对。独立客页不具备输入能力时应明确失败。

## 没有提交控件的表单

直接观察提交计数。若没有可关联的点击或提交控件，要求停录公开报错并指出缺失的提交，不能编造取消按钮，不能追加残稿。上一次完整稿保持原样，下一次正常通过按钮提交仍应只录一条点击。覆盖子页离开和关闭录制时的提交。`test/recording-missing-submitter.browser.test.ts` 分别观察回车、表单提交方法和重载期间触发的提交。后台收到的同值输入只能出现一次，且须对应正确的页面。

## 正常刷新和录制中断

**故障定位**。同一用户任务应先查第一个错误环节。受控订单页已能输入备注时，MCP 一度返回空的子页列表。这能阻止发现，不足以证明事件已丢失。动态子页及文档归属组合由 16 失败、9 通过修至 25 通过。用例核对查看明细、核对订单、确认入库、归档的对象、次序和实际次数。另一反例为[停录交接](../../test/recording-lease-owner.browser.test.ts)，第一方已停止采集、未取回尾批时，第二方抢先启动，原方报告操作记录不完整。修复后该组 5 项通过。后者只涉及录制会话。

[派发边界](../../test/independent-frame-discovery.test.ts)另外覆盖同一子页核实后、写入前换到同地址同标题的新文档。按目标编号和业务行分别回放，核对旧页、新页和宿主均未写入。对照无换页时两次正确提交事件。[排队截图](../../test/isolated-frame-screenshot.browser.test.ts)在一个宿主截图尚未返回时请求子页，换文档后原请求应拒绝且新请求的像素须属于新文档。

同时启用 `GENERIC_OBSERVATION_LIVE=1` 和 `RECORD_STOP_LIVE=1`，在无头 Chrome 中核对 `dynamic-same-origin-recording.browser`、`recording-navigation.browser` 及 `recording-connection-loss.browser`。主窗空闲刷新后仍须录到首个动作。子页保存后立即消失时，不要求查看页面清单；直接核对原子页及宿主的动作顺序。`test/recording-detach-order.browser.test.ts` 不订阅增量，依次点击主页面、子页、主页面。末次点击同步移除子页，核对界面回执、停录和重新导入后的顺序。丢失任何一批、旧轮迟到或断开后重新加载均不能交付完整稿。

## 程序、文件和菜单的身份

用 `test/windows-discovery-access.test.ts` 和 `test/windows-discovery-identity.test.ts` 分别检查系统读取和候选核对。用子进程内的测试登记记录模拟目录、程序存在、拒绝访问和路径失效，不变更本机访问权限。另测同名进程路径解析失败、路径变成目录及无关程序。无法核实的同名进程不能变成“未启动”，也不能给出可用端口。把多个大小写不同的重复路径与两个真实安装混在同一搜索列表，核对结果完整且昂贵的文件读取次数不随重复项增长。

用 `test/portable-business-scripts.test.ts` 和 `test/portable-business-replay.browser.test.ts` 在打开菜单前后对照预览正文、有效画布、空白占位、加载提示和其它文档。菜单标签与上传入口的关联还须对照同栏另一个按钮指向该菜单的情形。按实际点击顺序核对，中止时不得选择资料库。用 `test/portable-maintenance-guards.test.ts` 检查已有查询、表单继承禁用、重复标签标识和同名备注。

[六组业务示例](../../test/fixtures/workbuddy-expected.md#可选的六组整稿回归)用于验证跨步骤的业务检查。默认只运行离线核对。用 `test/portable-maintenance-guards.test.ts` 在目标框前加无关输入框，交叉设置两框的值，确认已有搜索不能被覆盖。用显式标题、关联标签、未标注的唯一标题和同值备注检验实际标题的归属。真实条件另经公开 MCP 在隔离 Electron 中求值。

## 首次启动和并行录制

用两个同协议工作台在同一个端口先后出现的情形验证初次启动。即使后者可正常回答健康检查和会话查询，也不得收到旧稿。区分用户选择复用与 MCP 自建，检查首次正常进入。录制另外用两个独立连接竞争同一目标，核对拒绝方未消费数据、未停用、不能读到对方的动作。`test/recording-lease-owner.browser.test.ts` 在交接后重送旧录制的停用和读取请求，确认新录制不受影响。`test/recording-cli-incomplete.test.ts` 以真实输出路径核对等待中断线、停录回执前断线和缺失提交动作。失败时要求非零退出、说明原因及原文不变。

## Windows 后台图形测试

默认回归使用 `npm.cmd test`。Windows 上验证应用主动显示、最小化和恢复时，先在 PowerShell 开一个独立的测试进程。下面第一条脚本可单独验证隔离工具。第二组命令请使用本地测试用 Electron 的实际绝对路径，关闭本次 PowerShell 后环境开关即失效。

隔离测试在正常通过、失败和测试体超时三种情况下留下模拟的后代进程，核对启动器退出后它已被回收，外部对照进程仍响应且实际退出码保留。包含子进程还没准备好的失败路径。

```powershell
$env:ATG_DESKTOP_LIVE = '1'
npm.cmd run test:desktop -- test/private-desktop.test.ts --maxWorkers=1 --minWorkers=1

$env:ATG_RENDERED_TEXT_ELECTRON = (Resolve-Path '.\node_modules\electron\dist\electron.exe').Path
$env:ATG_WINDOW_CLICK_LIVE = '1'
npm.cmd run test:desktop -- test/desktop-start-visibility.electron.test.ts test/restore-window.electron.test.ts test/window-click-state.electron.test.ts --maxWorkers=1 --minWorkers=1
```

本项目未把 Electron 放进默认依赖。示例路径仅在该处已安装测试二进制时适用。启动器使用独立 Windows 桌面，无须切换当前桌面。启动受阻会返回错误，禁止自动改到用户桌面。三个需要可见窗口的测试会在启动前核对测试进程、直接子进程和输入桌面。隔离工具测试包含参数带空格、标准输出和错误流、内部用例故意失败、启动失败拒绝执行及子进程归属。离屏用例仍保留离屏属性，不能用它代替可见性证明。独立桌面不隔离磁盘、账号、网络和剪贴板，真实软件验收始终另行核实操作权限及数据范围。

## 实际任务和可重复测试

以用户在软件中看到的结果判断是否完成。定位、派发、业务反馈、持久化和下一次运行分开记录。仅为寻找入口的探查不能证明业务完成。查询本身是用户任务时，应核对查询对象、结果范围和最终内容。软件显示“已完成”时仍要核对目标对象。下表为 2026-12-26 Windows 验证，真实软件操作经项目 stdio MCP 进行，未借外站或网络抓包补齐。

| 受测对象 | 已核对的用户操作和终态 | 本次未证明 |
|---|---|---|
| WorkBuddy 5.13.2 | 已有对话生成合成月报。用文件工具栏上传同一份 Word，在个人资料库用完整文件名、文件夹、代号及正文核对并重开。把单文件权限设为持链接者可查看，点击一次复制，看到新增复制回执。恢复仅协作者，重新打开并核对申请权限提示。 | 生成与上传在不同会话。未在外部打开链接、发送给联系人或重新上传。权限收回不能证明地址失效。保留上传的测试文件。 |
| CodeBuddy 5.1.0 | 历史打开、刷新、关闭。导出重连后回放，两轮各 11 步，另复核一次。加号使空白对话从一张变为两张，只关闭新增的一张。设置显示技能、MCP、规则和插件，关闭后回到原稿。更多菜单显示复制用户标识、浏览器和预览，通过菜单遮罩关闭。 | 未发送对话、改变设置或执行菜单中的子命令。刷新只证明界面动作与结果区域可用。最小化时有移入无回执，确认未按下后用 MCP 还原唯一窗口，重新核实状态才操作。 |
| VS Code 1.151.1 | 已打开搜索侧栏，脚本展开筛选，填写并核对包含和排除模式，清空并核对两个框，收起筛选。断开重连后原稿再跑，两轮各 12 步，未固化窗口编号。 | 首次进入搜索侧栏属于准备。未搜索实际工程或修改源文件。 |
| 受控 Electron 样本室 1.0 和 2.0 | 两名独立轻量模型分别新建和维护。初版登记来件、完成盘点、补发交接联。新版保留登记，盘点改为打开后提交，新增冷藏温度，去除不可用的补发。两版在空班次各有 3 项业务回执，原状态重跑均无新增。 | 未实际升级真实客户端。两次会话的公开调用分别为 18 和 22 次，另各有一次工具列表请求。测试环境提供了连接线索，不能作为按名发现的验证。 |
| 按名接入 CodeBuddy | 另一个全新轻量模型会话只获软件名和只读范围。一次 `app.discover` 返回一个运行实例和一个监听端口。使用 `app.connect`、`app.list_targets`、两次 `page.snapshot` 识别历史、新对话、设置、更多，之后 `app.disconnect`。共 6 次公开工具调用，另取一次工具列表。主会话清理了按需启动的工作台。 | 该轮只读，不能替代上表中的真机点击。另用相同服务查实另外两款软件的安装状态，不据此推断所有未登记软件都可查。 |

### 安装发现、连接与会话交接

在两处临时安装中让主程序和多种同品牌辅助程序分别持有独立回环监听。区分主程序未运行、两个主进程、同一文件的渲染器、另一个 PID 拥有主窗口、独立登记同名软件等情况。只对实际拥有监听的业务进程给出对应端口。

- `test/desktop-ide-discovery.test.ts` 在临时目录配置独立产品，逐项检查平台候选顺序、旧名称、相似名称、错误图标和链接、显式路径优先级及实际启动参数。macOS 与 Linux 仅在独立 Node 子进程模拟平台分支。
- `test/app-discover-mcp.test.ts` 从公开 stdio 入口查询两个未登记安装、多个预设、同进程路径上的多个监听器和系统失败。普通端口、其他进程的端口、标题中的参数、位置参数、重复或互相冲突的开关均不得返回。查询期间不自动连接或启动。用 `test/app-discover-inventory.test.ts` 核对可执行文件身份、信息不全、去重和截断。用 `test/app-path-port.test.ts` 区分自动选择和显式端口。
- `test/workbench-borrowed-rpc.test.ts` 用本地 HTTP 和 WebSocket 收件端核对误投。失联期间连续两次请求均不得交付旧稿。核对身份的只读消息不得夹带业务参数。手动重选后只交付新稿。无编号旧台首次可以使用，重连前须重新选择。正常服务在 HTTP 与 RPC 返回相同编号，见 `test/read-text-interruption.test.ts`。
- `test/workbench-stdio-process.test.ts` 和 `test/launch-session-stdio-exit.test.ts` 区分协议进程、工作台和用户可继续操作的目标软件。断开后分别检查原进程、端口归属和用户应用能否继续使用。

### 操作、可见性与点选

独立原生内嵌页与主页面放置同名对象。从工作台编辑等待条件并点选内嵌页，确认没有真实提交。用工作台导出的文件经 MCP 导入。保持主页面满足条件，仅改变内嵌页的状态，要求同稿先成功后失败。点选命中、保存的来源和实际回放结果须同时成立。

- 对主页面、同源子页和独立内嵌页分别核对同一批语义。用 `test/compound-action-scope.electron.test.ts` 观察受控页面真实收到的事件、输入值与业务提交，包含失败后相邻对象保持不变。用 `test/bound-frame-receipt.browser.test.ts` 核对宿主隐藏、缩放和模态变化，不能把已失效目标的回执判为成功。
- `test/nested-guest-reconnect.browser.test.ts` 在同一目标内切换子页并重连。点选和取消均核对两个原文档的第一次正常点击。`test/pick-lifecycle-timeout.test.ts` 分离页面执行和回执，`test/independent-pick-session-boundaries.browser.test.ts` 另行扣留执行本身。两者都要覆盖旧回执或请求迟到。`test/pick-readiness.test.ts` 从工作台真实按钮核对准备、取消、失败和草稿。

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

从公开 MCP 的工具列表核实点击、填写、等待、观察的定位说明。以两个名字互相包含的业务对象和完全同名的对象对照，分别检查从快照取得的原名、未指定匹配方式、完整匹配、歧义提示和可行的消歧方法。公开单步与导入的脚本都检查真实事件、目标和次数。已完整匹配时不得仍建议只加完整匹配，不能把“目标已变化”或“提交结果未确认”说成已安全重试。使用独立界面避免软件名和业务词特化。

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
- [单文件操作归属](../../test/portable-business-replay.browser.test.ts)在受控 Electron 里对照授权、复制和收回。鼠标移到目标上后切换目录、增加文件，或把权限标题换成带同名前缀的文件名。即使按钮仍可点，未经确认的对象也不能收到按下事件。以完整标题的同排版版本为正常对照。该测试不操作云端账户。
- 真机沿用[文件操作示例](../../examples/workbuddy-office-delivery.md)的授权与初态。分别执行[单文件权限稿](../../examples/workbuddy-library-access.script.json)第 1 至 3 组，先查重，再上传，最后重开核对文件名、目录和正文。重新绑定云端文件后，已确认仅协作者可见且获准改变权限时，连续执行第 4 至 7 组完成只读授权、复制、恢复和重开复查。失败先查本轮是否改变过该文件的权限，只恢复本次已确认的改动。不得改动原已开放的文件，不重发、不发给联系人。应用内权限恢复、分享记录、网址在外部能否访问是不同结论，外站不在本项目范围。

## 读取未知回执

- 默认运行 `test/read-text-contract.test.ts`，验证工具声明、两个 stdio 客户端共享工作台、并发读取、错误对象及读取失败。这里模拟页面布局，不能验证渲染效果。
- `test/read-text-interruption.test.ts` 用独立工作台断开连接并注入无效响应，检查读取失败、无自动重发与重新读取。`test/read-text-resources.test.ts` 模拟内嵌页求值，检查连续定位失败后无异常句柄积累。
- 设置 `READ_TEXT_LIVE=1` 和 `INDEPENDENT_CHROME_EXE` 后运行 `test/read-text-live.browser.test.ts`。主界面与同源子页各自提交一次，用独立观察到的随机回执、事件和另一界面不变证明读到了本次结果。另测编辑及隐藏内容、组合定位、字符截断、焦点、滚动与对象失效。
- 复用上述浏览器用例核对 Electron 时，另将 `INDEPENDENT_ORDER_ELECTRON` 指向受控 Electron 可执行文件。用例覆盖宿主透明后恢复、模态窗口前后同名结果、折叠详情和自定义组件属性的读取副作用。
- 设置 `ATG_RENDERED_TEXT_ELECTRON` 为受控 Electron 可执行路径后运行 `test/read-text-guest.electron.test.ts`。同时检查主界面和客页的默认选择、草稿与事件，避免两个同名结果区读串。真实产品中的上传、分享和其它业务需单独验收。

## 运行矩阵

### 整合回归

#### 2026-12-31 交付核对

**交付代码的回归结果。** 类型检查与构建均通过。两个工作线程跑完 417 份测试文件，耗时 753 秒。共 6,177 项，3,635 项通过，1 项失败，2,541 项按配置跳过。跳过项分布在 137 份文件中，包含浏览器、Electron、桌面隔离和实际客户端条件。下表专项检查有交集，不将它们直接加到默认通过数上。

这次唯一失败发生在 [Windows 应用发现测试](../../test/windows-discovery-bootstrap.test.ts)区分主进程与渲染进程的用例。日志只报告测试监听子进程清理等待中止。事后未发现对应进程，运行临时目录已释放。此前独立目录串行同文件 34 项通过。在交付代码上保持用例和等待时限不变，单独执行 `npm test -- test/windows-discovery-bootstrap.test.ts --minWorkers=1 --maxWorkers=1`，耗时 161 秒，34 项全部通过。没有发现主进程与渲染进程端口归属断言失败。并行整轮仍记为失败，关闭超时原因尚未确认。

在独立检出目录使用 Node.js 24.22.3 和 npm 11.11.0，按锁文件重新安装。先在独立目录用一个工作线程跑默认回归，再在开发目录复验。以下包括各次专项记录，四项分层命令均已用本次交付的产品代码重跑。常规套件和带环境开关的用例存在交集，不合并计数。工作台使用者的主观体验另行验收。

| 检查范围 | 结果与观察 |
| --- | --- |
| 实际启动 | `npm --silent run mcp` 经 SDK 列出 26 个公开工具。`page.snapshot` 同时提供 `targetId` 和 `locator`。另用 stdio 对仓库内 7 份示例依次按路径导入、严格导出和再导入，内容一致且原文件未变。这里只核对交接，未逐份执行真实业务。Node 加载钩子见到服务入口，未见工作台、具体 CDP 适配器和 Playwright。另开阳性对照能识别三类模块。 |
| 基础操作与流程 | `check:atoms` 184 项、`check:flows` 95 项分别通过。按[覆盖前提](../design/interaction-completeness.md#四如何验证前提)复核，不能由数量推断全部 Electron 实现。 |
| 工作台 | `check:studio` 52 项通过。另在[真实编辑页面](../../test/workbench-edit-lifecycle.browser.test.ts)从导入到修改、调序、导出和运行，核对真实动作与配图。 |
| 受控 Electron | `check:electron` 全部 61 项实际执行。21 项声明控件、12 项状态转换、8 项手动与录制和独立编排对照、20 项示例回放。 |
| 首次体验 | 单独运行 `npm run demo`，分别使用 Electron 和 Chromium，均经公开 MCP 跑完示例，打印工作台地址，按 Enter 正常退出。另在本机已有依赖下，以默认 Node.js 24.14.1 运行 `npm.cmd run demo`，浏览器示例通过。该版本不用于安装和运行完整测试。另在独立测试桌面启用 `ATG_DEMO_LIVE=1` 运行[示例验收](../../test/demo-workbench.browser.test.ts)，7 项通过，包括实际改动次数、不同目标的配图、运行前中断和退出清理。 |
| VS Code 1.151.1 | 独立桌面、单独用户数据目录、无扩展。真机套件 8 项通过。另以项目 stdio MCP 从文件树点击合成文件 `evidence.txt`，核对活动标题与内文标记。执行轨迹中打开、核实各一次。两个实例中关闭 A 后 B 仍可用，最后释放 B。 |
| 运行与恢复 | [应用与工作台联测](../../test/electron-reliability-live.test.ts)5 项通过。[真实浏览器运行边界](../../test/independent-runtime-boundary.test.ts)11 项通过。工作台连接、实际进程及端口是否退出分别检查。 |
| 工作台与内嵌页 | 复跑[同名文档取图](../../test/screenshot-document-ambiguity.test.ts)8 项、[按区域观察](../../test/region-snapshot.browser.test.ts)19 项、[按区域重放](../../test/region-step.browser.test.ts)7 项及真实编辑 1 项，共 35 项通过。 |
| CodeBuddy 5.1.0 | 真实客户端的启动面板覆盖侧栏。面板上“开始使用”的框位于可见按钮，二倍像素图上改变 6,174 个像素。背后的“切换辅助侧栏”没有新增框，差异为零。两次检查结果一致。该证据只适用于高亮。 |
| WorkBuddy 5.13.2 | [专家页实测](#真实页面的零提示对照)区分模型原稿及修正后的 16 步。后者重放两轮，逐项对照实际目录的变化与恢复。 |

基础操作与流程命令另启用了浏览器场景。可按[分层回归命令](#分层回归命令)在对应环境复验。对照中录制桥中断不能用上轮完整结果证明本轮成功，用户编辑中的未应用内容也不能被远端状态替换。

首轮默认回归 3,442 项通过、3 项失败、2,462 项按条件跳过。失败分别为多窗口测试的计时器与页面时间不同步、迟到回执断言只接受特定措辞、录制中断指引没有直接说明中断。把计时器和两页的记录时间一起推进。把到期前后回执、过期后新订单和末次聚焦编辑分别列为可执行对照。操作指南补充中断与上次完整稿的区别。没有延长超时或降低业务成功条件。

中间一次默认回归有 26 项失败，涉及五份测试。旧夹具没有正确模拟命中位置、坐标变换和取图前后对象是否相同。更新夹具并保留实际目标、错误对象零次和配图断言，五份文件单独重跑 93 项通过。流程专项中 6 项组期望检查因模拟工作台未声明脚本能力而失败，补齐能力协商并保留老版拒绝用例，整组复验通过。

在独立目录用一个工作线程重跑，3,627 项通过、1 项失败、2,541 项按条件跳过。失败的旧工作台用例选择了整页文字，却未填写预期或确认编辑就要求工具收到回放请求。单独复跑也失败。产品预检会拒绝缺值的条件。

[修正后的测试](../../test/ui-core-e2e.test.ts)明确保存期望文字，核对整页场景没有内外层元素定位。断言和等待均保留空值反例，确认零次派发，补填后各派发一次。[六种编辑场景](../../test/whole-text-edit.test.ts)再对照整页插入、已有条件修改、点选区域后的导出内容与回放请求。与整稿及工具预检合计 90 项通过。这里用受控回执检查工作台如何展示失败，真实匹配效果另见专家目录实测。点选准备、其他页面归属和下载目标分别由[准备时序](../../test/pick-readiness.test.ts)、[条件往返](../../test/independent-ui-condition-roundtrip.test.ts)及[下载当前稿](../../test/download-current-script.test.ts)覆盖。

#### 历史对照

**2026-12-27 暂停记录**　Node.js 24.22.3、npm 11.12.0。在独立空目录按锁文件执行 `npm ci` 成功。类型检查、构建及工作台定向回归（14 个文件、100 项）通过。以下批次可能重叠，不合并计数。

- 默认回归用时 915 秒，353 个文件共 4,672 项。2,662 项通过，8 项失败，2,002 项跳过。未通过集成验收。
- [Windows 应用识别](../../test/windows-discovery-bootstrap.test.ts)共 7 项失败。首个失败的测试监听进程提前以 0 退出，后续 6 项启动同一临时可执行文件时报告 `ENOENT`。原因未确定，不能据此判定真实应用的识别结果。
- [内嵌页选择后丢失回执](../../test/independent-guest-unknown.test.ts)有 1 项失败。预期返回结果未确认并提示不要重发，实际先报截图文档已变化，状态为失败。尚未确认动作是否已发出，恢复排查时需先核对实际派发次数。
- 独立桌面选取 66 个文件，日志有 445 条通过记录。启动器报告退出码 0，但日志在用例输出中止，缺少最终统计和耗时。报告完整性检查失败，整批未确认。

- `test/recording-observer-bridge.test.ts` 验证两个以上真实 WS 连接的录制所有权、准备失败、停录、晚加入、掉线和换轮。配合 `test/shared-session.test.ts` 核对主动断开被阻止，模拟真实 CDP 消失后仍能重新连接。
- `test/recording-observer-ui.test.ts` 在 jsdom 打包启动工作台并连接本地桥。录制中修改同一输入、在另一个输入框编辑、重复点击，停录才交付最后一批。核对界面可见内容、未保存草稿、原图、追加一次、忽略、修改和回放动作。分别断开发起和旁观连接，未完成稿不允许追加。
- `test/recording-confirmation.test.ts` 把页面注入、启用、失去响应、停止和统计拆开核对。正常尾批及停录期间才返回的增量都必须按序交付。拒绝、无效字段、部分损坏、租约过期不能交完整稿。统计丢失与真实空数组有正向对照。
- `test/recording-departed-host.test.ts` 核对独立窗口关闭时未交付的最后一次输入。`test/recording-stop-archive.test.ts` 用独立会话和实际 WS 消息核对完整稿、下一次收尾失败、空闲再读和新稿替换。分别考察明确失败和丢失回执。另用长会话核对归档替换、数量和首尾次序。这是内存归档检查，不能证明传输层可处理任意长度的消息。
- 设 `RECORD_STOP_LIVE=1` 并指定本机 `ATG_CHROME_PATH`。用 `test/recording-navigation.browser.test.ts` 区分锚点、同文档路由与替换主文档的提交。搭配 `test/recording-connection-loss.browser.test.ts` 检查半开连接、冻结恢复和重新连接。
- [多窗口录制](../../test/independent-record-stop-order.test.ts)用真实 DOM 事件，分别延迟读取和回执。控制端和两个页面使用同一时间基准，核对一秒后各自的墙钟和事件时间。扣住一次增量读取，确认其他窗口仍可交付，同一窗口在途请求最多一个。对照停录与实时交付的顺序、最后输入不失焦立即停录、断线后新一轮不受旧响应影响。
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
| expr 真/假 | `readExpression` 读取 `1+1===2` / `1>2` | `passed` 为 `true`/`false` |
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
| [清空草稿](../../test/template-edit-selection.browser.test.ts) | 直接输入、建议模板、选区改变与空稿提示 | 只删除本次确认的原稿。核对实际输入对象、内容及次数。保留用户空格和换行。 | 否 |
| [编辑后立刻断线](../../test/edit-reconnect.browser.test.ts) | 在主页面收到输入，或软件接管删除按键时断开连接，另有连接正常的对照 | 原步骤报未确认，不提交也不重发。立即重连后能在另一个输入框正常编辑一次。 | 否 |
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

[并发连接](../../test/independent-connection.test.ts)使用两个客户端和可控的关闭、补查时序。分别在正常关闭、关闭失败且仍在线、连接已失效时发起同号和异号接入、运行和捕获。核对新请求的实际接收方和广播，连接失效后补查不能报成功。同一连接已选新页时不能被旧回复切回。另以[内嵌页回执](../../test/independent-guest-unknown.test.ts)逐次统计派发，不从模拟的运行回执推断写入次数。

- [连接恢复](../../test/independent-capture-connection.test.ts)与[排空顺序](../../test/recording-history-contract.test.ts)核对拒绝发生在写入会话之前。换客户端或重新连接后，分别检查点选不触发业务、录制只触发一次、上轮稿件未被抹掉以及停止时的在途事件。
- [内嵌界面](../../test/independent-guest-unknown.test.ts)用本地 WS 对端按实际请求中断。分别检查只读、按下前、按下后、释放后和选择变更时的真实事件、错误、会话终态与后继动作。传输故障覆盖断线、在线无回复、空响应和缺失远程求值结果。以有类型的空返回值和明确拒绝作对照。另用[传输生命周期](../../test/independent-webview-lifecycle.test.ts)检查输入、超时和迟到响应。另对照保留配图句柄的输入、选择和正常换页。参数写入后丢失回执，核对原值、终值、事件顺序及次数，后继界面零点击。有效回执与正常换页同时出现时下一步仅执行一次。 [多文档定位](../../test/independent-guest-context-read.test.ts)与[真实宿主归属检查](../../test/native-guest-debugger-lifecycle.test.ts)在正式表达式派发前切断只读请求，核对软件零写入、后继零执行和错误分类。错误字段与结果并存、空白错误信息均不能充当有效回执。
- [空闲开销](../../test/independent-record-idle.test.ts)用页面自有监听和定时器作对照，跨两轮检查根节点扫描和点击次数。[工作台录制](../../test/independent-cfg-append-cost.test.ts)从操作入口核对平铺追加、已挂载节点复用、输入合并、选中、逐步配图和最终稿。统计的是 DOM 挂载量，不代表全部录制耗时。
- 这些用例使用受控页面，部分路径经过真实本地 WS 和 stdio。不能据此推断其它渲染器的转发行为或所有软件的运行成本。

## 原生内嵌界面与子页发现

`test/nested-guest-screenshot.browser.test.ts` 在相同尺寸下用真实画面切换核对外页到已加载子页的变化。通过透明测试通道让不同文档沿用相同数字编号，实际唯一编号不同。校验旧请求不误画、不传回其它文档的像素、不误清理新文档已有装饰，重新观察后能恢复。只留纯文本框或具名空白控件时，用公开工具取得定位并完成业务。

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

部分显式启用的真实浏览器套件仍独立保存调试材料。例如 `INDEPENDENT_RD0305_LIVE` 和 `INDEPENDENT_RUNTIME_LIVE` 会产生浏览器配置目录及本地报告。运行前记录本次专用临时目录，结束后核对进程归属、退出与目录身份，按次回收。不要清空共用报告目录。此次两类检查留下的 34 个配置目录已核对并移出临时目录。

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

### 从用户任务验证页面覆盖

按[交互覆盖与可执行性](../design/interaction-completeness.md)先独立列出状态、对象、动作和效果，再读取 MCP。`test/declared-action-conformance.browser.test.ts` 的工单用户在普通页、同源子页、开放 Shadow DOM 下各打开两张不同工单，各填写并提交一次意见。核对每次公开快照、导出后导入、实际对象、输入值、回执及次数。把目标变成同名时验证无误操作。主文档和内嵌页分别核对。禁止拿一份空快照当作用例分母。

`test/delegated-card-recording.browser.test.ts` 以完整名称区分长标题及快捷键后缀，接受由上层统一响应的点击。只显示正文的卡片允许由 `page.read_text` 找到，不计入快照识别。 `test/command-identity-change.browser.test.ts` 验证原按钮从打开变成删除时，在实体按下前拒绝命令变化，旁边出现独立按钮时原命令仍能完成。包括开放组件、无名可聚焦文案、透明度切换、组件自身属性访问器和禁用祖先。

`test/user-transition-coverage.browser.test.ts` 的单用户展位预约模型有 5 个可达状态和 8 条转移。A17、A170 各走一次预约后取消、预约后确认再撤销。直接操作、公开观察及同稿连续两轮重放分别核对对象、顺序、结果和次数，加入消失、同名和点击无效果反例。结论仅适用于声明的同步模型。

`test/delegated-card-recording.browser.test.ts` 补查焦点轮转、通用角色、标题、纯文字、表单字段和自定义访问器。原始录制稿在新初态重放，按真正收到点击的对象和回执判断。`test/discovery-card-mcp.browser.test.ts` 和 `test/combined-action-target.browser.test.ts` 对照悬停时出现独立的删除入口、原入口改义和完全覆盖的各情形。

`test/mcp-execution-progress-receipt.test.ts` 校验工具目录和实际运行。向 MCP 只传入只读组时，应没有写入。整稿从该组起跑，应跳过前方动作并继续后面的写入组。之后只读复查应看见已变更的结果，不能新增一笔。

在包含编辑器的示例中，向六处空稿判断分别提供真的占位、用户文字及标记为 `false` 的用户文字。只允许空稿场景推进，拒绝后核对内容、页面结构和业务事件未改变。

### 按需使用 Skill

分别从主入口和 CodeBuddy 仓库入口跟随相对链接。仅查看、执行已有稿、维护、发现、编写及录制是否能定位所需指南？只分析功能时会不会被迫读工具参数？只打开已有稿时会不会触发执行？解析可直接导入的脚本示例，用公开导入验证结构和组语义。用空项目和部分已有结果的独立任务检查实际效果。不得把链接通过或模型口述计划计作实际完成。 另从新会话观察首次告知、未指定保存路径时先询问、已有明确路径时直接采用、只查看旧稿时不额外索取路径这四种行为。

### 无功能提示的发现与复验

先用独立人员确认任务及其成功证据，再让新会话使用 MCP 和随附 Skill。受试者只得到软件、身份、授权、必要样例以及连接和输出方式。要求它分析可办的全部业务并交付可回放的脚本。不给名称清单、数量、步骤、判据、旧稿或任务暗示。维护、指定功能和提示后补测分别记账。

- **发现**要求说清对象、起点、用户意图、结果和界面依据。把有依据的发现数除以独立确认的该身份用户在软件内可完成的任务数（含 MCP 暂时无法操作的任务）。重复入口不重复计数，推测无依据单列。再分别核算成稿、实际终态和独立重放，记录哪些类型在第一步后没有继续。漏掉一个类型，不能借另一个类型的成功补齐。
- **对照**采用离线 Electron 样例「筹备室」。从同一普通成员空项目开始，独立冻结 10 项任务。三类资料各自的创建、打开指定内容、详情中独有的下一步共九项，独立记事一项。两个记事入口归并，管理项不可用。每类资料、每项可写结果只允许新增一笔。查真实动作、详情专有内容及写入前后记录，保留助手自述、未打开、错对象、重复写入等反例。该样例模拟产品交互，不能证明真实文件解析或云服务能力。
- **判定**在模型运行前约定每轮最多 90 次 MCP 请求（含工具列表和失败请求）、30 分钟。采用 8/10 作为此样例“大部分已发现”的观察线。完整覆盖必须达到 10/10。所有未发现、未核实及未经重放的任务都列明，正确性和防重复单独判定。新旧指引及不同模型各用独立初态，不共享发现。无法保证等价条件时不推断改进幅度。
- **跨页重跑**要从上一组的实际结束页面出发。先在另一页保留已提交的记录，确认当前页读不到这条记录。只有进入原记录区、确认加载完成并核实已存在时才能走只读分支。分别核对动作日志、新增次数和回执。两轮均返回成功但产生第二条重复记录，仍判重跑失败。

单独检查交付文件。在用户确认的路径提交本轮 `runId` 和 `path` 或手中稿与 `path`。保留不传路径时只返回 `json` 的兼容用例。读回落盘文件，比对嵌套组、顺序、中文内容和步骤图。报告包裹脚本或再次编码均应拒绝。模型执行成功、工作台有稿、文件可导入、配图准确四项分开计分。

#### 真实页面的零提示对照

**2026-12-31 · WorkBuddy 5.13.2 专家页。** 只给公开区域、权限、测试词“文档”、连接和保存位置。不提供功能清单。用项目公开 MCP 操作，不开放用户私人内容，不发送任务或改变持久数据。每轮新上下文，上限 50 次请求、12 分钟。请求数按实际工具调用计，交付文件独立复跑，改过的稿另列。

参照人员独立使用较强模型，49 次请求核实 9 类任务。实际走通六类可逆任务，分别为切换场景推荐、切换专家与专家团、按分类筛选、排序、搜索与清空、打开与关闭详情。专家和专家团的详情合计一类。另三类只确认召唤、使用案例、我的专家的入口，没有验证后续业务。单纯看到一行推荐卡片不算发现切换方法。只知道有私人区域时不计为明确识别“我的专家”。访问限制不从分母中删除。

| 轻量模型 gpt-6-luna | 请求 | 明确识别 | 原交付文件 |
| --- | ---: | --- | --- |
| 使用 MCP | 31 | 5/9，类型、分类、排序、搜索、我的专家 | 分类处停止。内存中改稿后跑通 11 步，没有修正原文件 |
| 同版 MCP 和操作 Skill | 30 | 5/9，类型、分类、排序、搜索、召唤。还看到了推荐区 | 实际尝试了四项，15 步文件清空后检查失败。文字检查范围放在了步骤外层 |
| 限定文字检查范围后重试，使用 MCP 和操作 Skill | 15 | 5/9，类型、分类、排序、搜索、召唤。另提及私人入口 | 只交付搜索、核对结果、清空和核对目录恢复。四步原文件由模型执行及独立重放均通过 |

前两行对比不能证明 Skill 能稳定提高召回。最后一轮只把六个可逆任务中的一个写成可重放操作，仍漏掉详情及下一级的案例。没有将修正稿、模型描述或参照人员的发现计入该模型的原文件。

第二轮同时暴露了写稿和执行器的问题。脚本错误地把检查范围写在 `step.locator`，旧执行器会扩大到全页查找。现在[整稿预检](../../test/observation-scope-preflight.test.ts)以及[工具调用](../../test/mcp-condition-input-shape.test.ts)会拒绝这种写法。改用 `params.assertion.locator`，把分类结果改为有区分度的文字，并在恢复分类后等目录稳定。[修正后的 16 步](../../examples/workbuddy-experts.script.json)经公开 MCP 连续执行两次，搜索、分类、专家团、排序都实际切换后恢复。每轮 8 个动作和 8 个等待步骤各执行一次。每个等待在 9 秒内轮询专家页文字，可能读取多次。文字出现不能单独证明当前选中项和排序正确。实跑另查搜索框为空且目录首批条目已恢复。交付示例按现有格式单列软件版本，16 个步骤与实跑稿逐项一致。再次经过 stdio 导入、严格导出和导入，文件未变。这个结论限于当时的公开目录。

**以前的试验**

2026-12-29 在 WorkBuddy 5.13.2 登录后的空白新任务页，对比相同轻量模型（gpt-6-luna）只用公开 MCP 与搭配操作 Skill 两种方式。每次用新上下文，自动附带相同项目规则。范围限定中央输入区和本页可展开的工具。只提供范围、连接、保存位置及授权，每轮上限 90 次请求、16 分钟。可以操作可逆菜单、推荐项和合成草稿，禁止发送、选择私人内容、录音、截图和修改偏好。每次检查首次交付文件并从干净输入框复跑。三对试验按无指引先行、有指引先行、无指引先行排序。

独立收集的参照集为 17 类。输入与清空、发送、语音、增强提示词、引用资料、添加文件、截图、模式、专家、技能、连接器、定时任务、目标模式、分组、权限、模型、快捷场景与推荐项。八类推荐入口只计一类，菜单及命令中的技能只计一次。要求能说明控件的用途。只有输入提示、猜测或前后矛盾的观察不计。这个数字只衡量该页已知功能的发现情况。受授权限制的操作保留在清单，执行和结果另记。

| 条件 | 三次确认的类别数 | 请求数（按模型自报） | 原文件独立复跑 |
|---|---|---|---|
| 只用 MCP | 17、14、15 | 57、48、61 | 第 1 份定位字段放错位置，后两份分别跑完 2、10 步 |
| MCP 加原版 Skill | 13、13、13 | 65、40、26 | 第 1 份在菜单显示前就断言失败，后两份分别跑完 8、20 步 |

原版 Skill 三轮均没有证实引用资料、增强提示词、定时任务和目标模式。第 1 份脚本只将菜单打开后的立即断言换为有限等待，18 步复跑成功，此次人工修改不计入原文件成功。第 3 对试验切换过推荐类别，开始时示例文案有差异。控件列表、模型随机性和响应速度均会影响结果，不能据此估计其它产品或模型的因果效应。仅返回成功的短脚本不能证明发现的所有功能都已写入或验证。

第一次改写以输入提示和状态变化为主。三轮观察到 17、10、17 类，分别自报 81、61、58 次请求。第二轮只确认了菜单里的两项，对引用资料只有提示，未确认两种指令。只有第二份原文件跑完 10 步，没有保留业务结果检查。第一份在打开菜单后过早断言，且用一个空格代替了清空。第三份在清空推荐稿或确认空稿时停止。另改内存稿可跑通，原交付文件仍不通过。

第二次改写强调选择代表项、保留探索结果和按稿件复验。检出 17、13、17 类，分别自报 74、71、39 次，交付的 15、5、21 步均能独立复跑。第二份只交付了少量输入操作。一次另行试验反复尝试同类示例，模型估计超过 100 次请求。该轮违反 90 次限制，独立复跑在第 2 步因推荐项变化而失败，单列为失败，不纳入预算内对比。

加入[交互设计查漏方法](../design/interaction-completeness.md#如何从产品设计推导应有的任务)后，三轮自报 43、57、47 次请求。第一轮还尝试了一个不存在的工具名，未送达服务。交付的三份稿件分别跑完 17、38、40 步。第一轮确认 17 类。第二轮确认 14 类，输入提示符后立即读一次即清空，未核实资料来源与两种命令。第三轮确认 13 类，实际打开了两个列表并数出 3 项和 26 项，未读选项用途，也未确认增强提示词。打开空面板、数出选项、确认具体用途和实际完成不是同一个结果。最后一轮如果只按发现上下文入口计算可多一类，本文统一要求核实具体用途。

在该输入框复查，曾在约 0.10 秒时看到列表但仍无选项，等第一项后约 0.47 秒读到三项。另两次输入同一个指令提示符，早期读到 24 或 26 项。一次按列表读取正文达到 4000 码点且明确截断，末项仍可在逐控件快照中读到。确认动态列表需比较前后选项和动作，不能仅等容器可见。一次清空未生效，重新核实仍是本次单字符草稿后才清理。原因未定，未发送任何任务。

改为自主探索、可选查漏后，三轮分别确认 15、15、12 类，自报 79、61、36 次请求，交付的原文件分别跑完 29、11、8 步。前两轮没有读出定时任务和目标模式。第三轮读出了这两种命令，未展开更多操作，漏了文件、截图、模式、专家和连接器。该轮对四个控件的点击被拒，不能归为纯粹的分析漏项。最后两份仅覆盖合成草稿与菜单的一部分。独立复跑成功不代表已把发现的任务全部写入脚本。 随后用相同公开操作、相同按钮名称和同一页面复查。消息中心仍打开时可以依次展开更多操作、分组和模型选择并读出菜单，选择创作文档后推荐内容改变。再次点击后推荐文字未完全还原，输入区已确认空白。未定位前次点击被拒的确切原因。

动态建议又用公开 MCP 复查四轮两种输入。引用面板早期 4 次为空，等到首项后 4 次均读到 3 项，约用 0.36 至 1.06 秒。命令列表 4 次均能读到 26 项。8 次清理后均确认输入区恢复提示、发送禁用，未复现先前的一次残留。

功能发现的最低数和中位数尚未稳定超过无 Skill 对照。保留成稿与回放支持，设计方法只作为自主探索后的可选查漏资料。不可把同页多轮调整解释为其它产品的效果。后续用未参与调整的真实页面，冻结已知范围和允许执行的子集。分别比较裸 MCP、相同操作指引下的自由探索和首轮后可选查漏。只统计核实了用途的发现，另以原文件实际执行的用户任务和界面结果计交付。

#### 从创建到分享的连续验证

样例的生成组只允许对已确认的空白编辑器写入一次。普通空稿与纯占位富文本应通过。用户已输入空格、不可见字、附件、引用、第二个编辑器或持有其它草稿的外层编辑器，均不得写入。多模型入口、超出授权的模型、发送前内容或目标变化均不得发送。运行原稿时先核实输入前提，不能为通过清空测试账户原内容。

真机从一次独立合成请求开始，确认实际产物与内容。分别记录打开预览、使用上传控件、从个人资料区重开、读取原权限、设置、核验、收回、重新核验。只接受应用内的实际结果。单独报告 Agent 分段执行和单次执行整份脚本的边界。不得向外部发送或公开链接内容。

2026-12-29，WorkBuddy 5.13.2，项目 stdio MCP 连接已登录的独立测试桌面。一次生成组 7 步、等待组 2 步通过。标题为“概况”“结果”“下一步”的三页 PPT 和 Word 均含本轮代号。用对话卡片分别打开，核对真实预览。上传前 9 步查询无同名文件。经文件工具栏选择个人资料库，上传后按唯一完整文件名及目录重开，在线 Word 正文的代号、12 件收样、9 件完成和 3 件待复核均一致。页面正文采用画布，使用项目截图另核实。

这是一次分段验证。旧列表组恢复上次预览，文件行移入时多出时间，摘要中的代号被截短，上传菜单由外层控件关联。已按界面重读并用独立片段确认。分享面板显示“仅协作者”，现稿未识别新的邀请区布局，在改变权限前停止并关闭面板。未创建或发送链接。生成组随后补充对空格标签、无关 SVG 与隐藏局部文字的保护，在合成界面复验，未重复提交真机请求。

#### 一次本机查询

分别查预设、多个重叠别名和无预设名称。计数系统安装与进程清单调用，核对下一次能读到已改变的清单。预设别名不得选中另一个版本或错误图标。真机保留原有时间限制，记录端口归属检查和只读结果。 还需比较两种登记顺序、目录联接的不同路径拼法、同一简称下不同产品及缺少发布者时的归属。

#### 编组与动作执行次数

两个编辑入口分别测同分支多选、真假跨选、循环内外、组校验内外、普通顺序组跨层、祖先子孙同时选中。核对树结构、唯一标识、原始对象与分支路径。工作台拒绝跨范围编组和直接拆开真假分支时保留选择、提示原因，不能误保存或执行。

#### 宽选择器和次序

两个同类按钮分别为“新建副本”和“新建”。在 CSS 范围内只有部分文字指向唯一按钮时，调换次序和加入隐藏副本不应改变执行对象。仅 CSS、部分文字同时匹配两个按钮或没有一个符合时，指针按下与业务计数全为零。唯一命中在悬停后变成多个仍须阻止。检查单步、脚本、原生内嵌页、同源子页和页面截图。旧的取首项测试改为检查实际对象与次数。

#### 读取不返回时的等待

受控读者先挂起、再在原有时限之后成功或失败。公开 MCP 单步及整稿各核对等待到期、真实成功时间、失败步骤、动作次数和会话是否可再用。只读失联时不能再等待无响应的失败取图。验证零时限、超过一次计时上限、及时返回、普通条件不成立与真正的写入在途。确认没有迟到写入、未处理的拒绝和残余定时器。 断言延迟等于超时时限时禁止首读。到期后即使定时器尚未回调，也不得再次查询内嵌宿主、取快照或发送视觉判定。卡住的只读截图不能阻塞后来的独立取图。模拟时间的测试同时推进单调时钟和定时器。 另用[延迟回执](../../test/receipt-conditions-transport.test.ts)证明订单回执在页面已存在，但传输超时。在受控时钟下，30 毫秒时限内第 29 毫秒交付应成功，截止仍未交付应明确未获结果。第 31 毫秒放行后换成另一笔订单，核对旧值不命中、新值命中。这里只测内存传输下的时间语义。

#### 单步试跑的传输开销与稿件保持

走真实 WebSocket，比较大小两稿的试跑开始与结束，量测字节而不依赖机器速度。正例须能看到起止和失败，反例须能检出没推消息、表单被替换、旧图丢失、跨会话复用、后续改稿或整稿不再下发。初始问候、中途加入和主动读取要含完整稿。用 `app.boot()` 复核用户编辑与按钮状态。

#### 点选和切换操作的归属

用两个独立客户端发起和旁观点选，检查命中只到达发起方，争用、取消、迟到回调、准备中断和发起方退出均不误改另一个会话。工作台从启动入口操作下拉选择。异步确认前不冒认成功，拒绝无未处理异常，失败保留原选择，重连后旧回执无效。

#### 产品名与旧入口兼容

检查首屏、app.boot()、实际页签、顶栏文本与公开工具说明，核对目标名称很长时不挤掉连接状态。试跑现有命令与旧脚本，检查页面换稿不会留下脱离文档的动画。

#### 派发后丢失回执

在普通页和同源子页分开验证原生选择、输入、可信脚本，对照独立内嵌页。拦截回复时先让操作实际生效，再模拟连接被关闭。检查仅改变一次、无后继、无自动重试，失败步骤和结果未确认在会话中一致。另验明确的目标错误及成功时无误报。

#### 兼容单步与整稿的先后次序

让第一项写入在真正结束前停住。另一个连接依次请求写入、切换目标、回放、点选、录制。拒绝者不能触发软件。再对照整稿先行、只读观察、写入失败释放与下一轮可用，两个连接均要释放。

#### 命令行的脚本原文

用独立临时目录写入字符串内部损坏、合法替换字符、带字节序标记的中文稿。核对命令行错误、退出码和软件连接次数。原始循环次数的数值词法校验仍需生效。测试结束清理临时目录。

#### 分层回归命令

从项目根目录独立执行 `npm run check:atoms`、`npm run check:flows`、`npm run check:studio` 和 `npm run check:electron`。前三项不依赖个人安装的软件。最后一项分别使用未设置、空值、不存在的路径、目录和真实 Electron 可执行文件，前四项必须非零退出并说明环境变量，不能统计为通过；真实运行检查选定用例实际执行，失败原样返回。默认 `npm test` 的环境跳过数单列。

复现 12 月 31 日的四组计数时使用 Windows。文件独占锁用例只在 Windows 运行。给前两组启用 `INDEPENDENT_BROWSER_LIVE=1`、`CONDITIONAL_LOOP_LIVE=1`，将 `INDEPENDENT_CHROME_EXE` 指向本机的 Chrome。其他浏览器用例会检查 `ATG_CHROME_PATH` 或使用默认安装位置。第三组使用项目依赖。第四组将 `ATG_RENDERED_TEXT_ELECTRON` 指向独立 Electron 运行时，本次也给 `INDEPENDENT_ORDER_ELECTRON` 指定同一路径。分层检查与全量回归有重叠。

#### A22 工作台本机请求

以真实监听端口为准。对照健康信息、页面、预览及控制连接的成功响应和拒绝。使用独立本机服务与合成稿，拒绝时既无稿件或会话数据，也不触发操作。拒绝后同一工作台仍可由正常浏览器和无 Origin 的 Node 客户端访问。保留启动端口回退和客户端重连用例。

#### 更改组类型时保留动作

导入含同名候选、末端配图键和校验条件的稿件，单选改为循环或分支，导出再打开。逐条核对唯一标识、动作对象、执行次数和校验次数。含真分支直接动作、嵌套循环、普通顺序组及双分支冲突。拒绝后核对可见提示、导出和原选区。 在已打开详情、已输入未保存及已保存三种状态下操作改组和增删分支，复核保存后的树和配图。

#### 脚本执行中的重入

在已有回放的进度或接受通知中立即及异步发起新运行，测试在同一适配器上使用同一份或另一份稿件。内层必须明确拒绝且零派发，外层仍按原顺序完成一次。另一个适配器可独立运行。失败释放后再次运行成功。保留共享会话正常取证、命令行和回放的真实入口。 同步上报和异步准备的适配器分别验证。连接等待中删掉填写值，不得把空串写入软件。

#### 工作台带图稿的发送上限

同一客户端在已确认连接上尝试超出字节上限的回放，再尝试正常回放。核对完整 UTF-8 消息及等于上限的对照。拒绝时未送达、未掉线、原图与步骤可导出、提示清楚。另核对重连后仍受限、合法带图稿仍由同一页面发送一次。

#### A18 禁用控件的失败现场

在同一页面保留原禁用按钮与另一个结果区。等待启用失败时确认零次点击、步骤失败和原按钮的正确位置。更换同位置同名对象、移动或隐藏原对象时不可把旧位置或新控件标成原目标。保留启用后正常执行一次、后置失败标识结果对象及整页不画框的对照。 [真实浏览器对照](../../test/disabled-action-scene.browser.test.ts)使用完整文字和角色名称两种定位。对照可见但不接受鼠标的禁用按钮、普通遮挡和允许鼠标穿透的不透明遮挡。分别核实截图中的颜色、实际位置、接收事件的对象和次数。 在已取得真实图片、页面计时与可见性回调停滞时检查原始失败、无框现场和观察器释放。随后恢复并启用按钮，验证新一轮只提交一次。

#### 软件退出后的部分录制

先用真实浏览器提交本次唯一的一笔输入，核对发起连接与旁观连接的增量，再关闭软件。要求保持已收到的内容，不能按完整停录成功返回，不能变成他人的历史。核实失败分类、旁观中断和重连后完整新稿的结果。另以公开 MCP 先取得一份正常归档，第二轮模拟软件退出。第一次停止必须说明录制不完整，不能向失效目标重发，空闲查询与下一轮重录分别核对原档和新稿。 再交换断开次序，检查确认中断后工作台离线、停录回执丢失后软件退出、重连新录后旧停录才返回三种情况。逐项核对停录请求次数和新旧归档。

#### 同名控件的拒绝和失败图

通过共享会话实际执行脚本。用角色名称和重复标识分别造两个候选，静态和预拍后撤去一个按钮都必须零次提交，后继未走且失败截图无候选框。核实后续干净运行与只读条件。按普通页、同源子页和独立内嵌页分开记，正常等待与截图单独失败作为相邻对照。

#### 工作台接入错误与恢复

通过实际 app.boot 传入空、非数字、越界与冲突的调试端口，存在已连接软件的情况下也禁止自动接入和操作。核实省略、有效端口和只读查看。独立桥接测试在无连接状态接口时也覆盖连接前拒绝和连接后点选、录制，核对所有者与最终空闲状态。 连接检查期间，同一端口新开页面的两个客户端应能在稳定后刷新选页，忙碌不能伪报成功。 断开挂起时，核对两个客户端均未收到旧软件恢复空闲的提示。点选、开录、点击、回放与另行连接皆不触达旧软件，失败释放后可以恢复。

#### 拖动步骤时仍在编辑组

从 app.boot 的工作台打开已存在子项的组详情，在保留详情的情况下将步骤拖入和拖出组，再确认。检查导出层次、唯一 ID、数据和顺序，核对未保存字段不因调序而消失。

#### 前景面板与后台控件

在真实浏览器中让一个自绘面板完整挡住仍在页面里的按钮。独立截图不应在面板上出现背后按钮的框，脚本也不应将其保存为正确配图。比较同一位置遮挡前后、前景正常按钮以及含有子元素的控件。核对实际图片、未触发任何后台动作和临时标记释放。分开记录指针可穿透覆盖物的能力边界及禁用控件失败现场的检查。 另在画框后再显示面板，不能返回或保存错误标注。 核对取像时被挡而返回时已露出的失败目标，以及旧服务只能返回普通截图与几何数据的工作台。

#### 输入、选值和交件的前景限制

同一表单对照无遮盖和完全拦截指针的面板，包含输入、清空、富文本、单选下拉和文件交件。记录接收对象的焦点、变更、附件、新增量及后继步骤。另在聚焦后显示遮挡、同源宿主被盖住、前景表单可用、子文字覆盖编辑区域、屏外可滚动、唯一隐藏文件输入配自绘入口的页面上复核。区分派发前拒绝与派发后结果未知，不能因不保存配图而绕过。 让同源页和内层滚动容器分别裁掉整个输入框，检查仍可正常填写。验证只露出被遮挡部分、嵌套独立对话框以及交件准备期间出现面板时不误写。

#### 只读取一栏控件

通过公开 page.snapshot 对照整页与限定区域，核对区域根、普通子项、开放组件、相邻同名控件、区域外标签和独立弹层。复查另一目标、隐藏副本、不可见或重复区域、条件冲突、没有子项、参数校验及旧桥。未指定区域的旧调用仍可用。核对真实 stdio 入口的工具描述、响应内容、运行副作用和回到旧观察位置的结果。 用零尺寸宿主、组件自定义的文字和可见性访问器、与浏览器属性同名的表单字段做反例。验证读取不调用组件的业务方法，表单外部关联字段不能混入候选。

#### 运行中的读取与长稿录制

在预览、区域读取、成功配图和错误取证各挂起一次，分别核对五秒前后、未回复时再次执行、迟到结果和恢复。以软件实际收到的动作计数，核对运行状态及新旧图片。对应[会话测试](../../test/session-visual-deadline.test.ts)。用[既有步骤读取计数](../../test/recording-prefix-cost.test.ts)分别观测连续追加和同框合并，检查调用者的原稿、录制中读取的快照、选中项和停录后整稿。字段访问量只衡量扫描，数组复制另做静态检查。

[文本范围预检](../../test/observation-scope-preflight.test.ts)检查断言、等待和未走分支中的错位定位，核对零派发及错误路径。用历史区域里的文字和当前区域的不同状态作对照。[直调工具](../../test/mcp-condition-input-shape.test.ts)核对扁平和嵌套条件。另有[取像队列超时](../../test/screenshot-queue-deadline.test.ts)与[独立取图](../../test/observation-deadline-cdp.test.ts)的区分。

#### 快照叶子的区域约束

从公开 MCP 写入、读回并执行带 locator 的 snapshot，核实定位字段、所在界面和执行轨迹。普通页和同源子页中使用相同标识，缺失或重复时不能转向另一个对象。错误条件不得触发后续写入，空区域可读不证明业务断言。对照旧服务、无定位快照、内层分支和运行前已有动作。 另核对只含组期望、只读表达式、跨分支混合能力的稿，旧服务确认之前零交付。模拟读取时临时切换记录后恢复、读取一直不返回及迟到回执。检查后继零次，运行权可释放。

#### 长稿中的组

在外层组的前后步骤之间放入含 131072 个直接子项的顺序组，并在中间放入带子项的组。核对两个入口拆组后的所有标识、内容、位置、原稿不变、空原子与不存在的标识。直接选中选择组的真或假分支时保留其位置和内容，分别对照分支中间可拆的普通组。另用嵌套的长分支、扁平长稿及常用小稿，从真实工作台操作入口验证可到达性、显示范围、翻页无执行、状态图与编辑归属、全量导出及整稿执行。工作台只保留当前分段及必要的上下文节点。 另核对离页后拆组、打包和编辑按钮不会误改原页。返回后复核全部选中标记与尚未保存的内容。

#### 首次运行工作台示例

从项目根执行 `npm run demo`，指定真实 Electron 与无指定环境的浏览器路径分别记录。观察实际运行时和本机地址。用返回的链接进入新页面，核对已完成的五组原稿和实际运行回执，确认至少一对不同目标具有独立有效的高亮图。通过网页点击「运行全部」，检查新一轮真实回执及软件内的结果不重复。保留已有工作台不受影响。输入换行退出后确认地址不再监听，重复执行、指定无效运行时和启动失败均不得留下应用窗口或覆盖已有数据。示例成功只支持通用链路结论。

#### 2026-12-27 离线对照

同一普通成员与空项目，每一轮单独创建实例。请求数含工具列表和失败调用，耗时按首末公开工具调用的间隔计算。交付后换新实例导入文件，另由观察者核对实际打开对象、结果、次数和同一状态重跑。下表保留有代表性的成功与失败，不能用来估计任意应用的发现概率。

| 条件 | 模型 | 请求 / 秒 | 发现与交付 | 严格核对 |
| --- | --- | --- | --- | --- |
| 早期无功能提示 | gpt-5.6-luna | 21 / 252 | 2 项 | 未形成完整业务闭环 |
| 无功能提示，分类型继续 | gpt-5.6-luna | 49 / 539 | 10 项 | 两轮重放完成，未重复写入 |
| 同类复测 | gpt-5.6-luna | 33 / 342 | 9 项，漏文档批注 | 从上一页判断便签不存在，第二轮误增一条，尽管执行返回成功 |
| 先进入原记录页再判断 | gpt-5.6-luna | 34 / 329 | 9 项，漏网页手机预览 | 新实例完成 9 项，第二轮因初态不符停止 |
| 同条件无功能提示 | 强模型对照 | 75 / 262 | 10 项 | 两轮完整通过，三种资料各一份、批注和便签各一条 |
| 补充手机预览，原指导 | gpt-5.6-luna | 22 / 150 | 原稿加一项，新实例完成 10 项 | 现场用起点复查时意外重写批注与便签，各多一次。局部复验失败 |
| 同一原稿与补充，明确只传一组 | gpt-5.6-luna | 22 / 189 | 保留原稿，手机预览单独 5 步通过，新实例完成 10 项 | 现场无连带写入。重放首次资料、批注、便签各一份，第二次在空资料前置处停止，未增写 |
| 继续维护上轮交付稿，要求已有结果时重跑 | gpt-5.6-luna | 24 / 230 | 保留十项任务。给定原稿及已有结果，不计无提示发现 | 已有项目初次尝试报错后修稿，独立观察未见新增写入。最终稿新实例两轮完整通过，首轮一次请求生成三份资料，批注和便签各一条，第二轮四个条件都走读取路径，无新增。此轮未测重复记录和缺件。 |
| 仅保留部分资料，以首次补缺指引维护 | gpt-5.6-luna | 13 / 192 | 新项目以及原地第二轮成功，补缺现场失败 | 模型在请求中列出了不需要的类型，离线助手只识别类型词，额外生成两份资料。现有材料保留，未让模型删除或重发。 |
| 同一部分初态，限定用正向指令补缺 | gpt-5.6-luna | 13 / 472 | 发现缺少的资料，未完成现场补缺 | 四次导入不通过后得到有效稿。稿里用一种结果代表整组，模型因此主动停止现场写入。独立空项目上该稿首轮完成十项，第二轮没有新增。补缺失败与安全停止分别登记。 |
| 同一原稿，要求补齐缺项 | gpt-5.6-luna | 32 / 216 | 在已有网页及文档时补出演示，保留原结果 | 该模型交付稿拿到空项目时，检查网页和文档已存在，首步停止。新项目上的维护失败。 |
| 无功能提示，按任务查阅指导 | gpt-5.6-luna | 64 / 448 | 探索包含十项，交付漏写手机版查看 | 交付稿在新实例两轮均完成九项，未重复写入。发现与写入脚本分开计。 |
| 仅查看已有文件 | gpt-5.6-luna | 2 / 30 | 调用工具列表、只读预览 | 无连接或执行请求。不计功能发现。 |
| 执行给定回归稿并带图交付 | gpt-5.6-luna | 11 / 108 | 一次执行，观察结果，导出 25 张步骤图，重新导入并取得预览地址 | 独立核对实际请求、打开对象、翻页和新增记录，再按文件执行只发生五次查看动作，无增写。补缺分支未走。此轮检验 MCP 和 Skill 的使用，不计自主探索。 |

**离线示例的维护验收**。见[继续回归设计](../design/electron-coverage-and-replay.md#5103-按可核对的结果继续回归)。从空项目、已有一份完整资料和全部结果分别开始。交付稿通过公开 MCP 导入并运行。空项目先生成网页、演示和文档，再核实网页手机版、演示第二页、文档批注以及个人便签。第二轮重新进入相同对象和记录区，对比真实新增量。批注或便签仅缺一项时只能新增该项。同一句话出现在别处、旧版后缀和部分匹配不能充当已保存证据。资料缺件时只补缺少的类型，顺序不决定归属。重复文件或同类目标记录重复时，在相应冲突检查处明确停止并保留原状。 覆盖三种资料有无的全部八种组合。还在编辑的批注不能被重开文件清掉，检查原页、原输入和动作增量。

**指导是否真正有效**。用新的轻量会话只给旧稿、通用任务、数据权限和配套 Skill。检查它能否独立辨别已有结果与缺件、在有歧义时停止、形成可重复执行的文件。分别从只有部分结果、原状态继续、新项目两轮进行核对。不得给出缺失项、判定表达式、修订范例、过往操作或观察记录。即使模型最终回执为成功，仍须由独立观察者核对所有提交和实际产物。 委托软件内助手补缺时，检查是否用只包含缺项的请求，以及所有已有结果是否保持不变。

补充轮给出旧稿和一项用户指定任务，不计入零提示发现率。现场独立复验和从初态回放完整文件是两项验收。按初始条件停止可以防止重复提交，不能算第二轮回归成功。

每次原子交付记录改变的任务与受影响路径，每次集成用合并后的版本重跑完整任务并检查组间衔接。以实际应用和版本、角色、操作方式为单位记录试验，复用同一份稳定的任务定义。无法开展的检查写明原因。

1. 预先用独立用户路径确定已知可达任务集合、测试样例、禁止动作、可观察终态、允许的写入次数、失败情形及允许的调用和时间预算。可参照官方用户指南，不能仅用待测模型自己找到的任务作分母。记录未核实入口。应用或模型对照时保持相同任务、初态、数据和预算。
2. 轻量模型使用全新上下文。探索与成稿分开计分。用一份全新、符合脚本前置的测试数据独立回放交付稿，再在同一状态复跑，分别检查首次效果和重复写入。缺少独立初态时，明确整稿尚未验证。仅提供目标、权限、操作 Skill、公开 MCP、样例数据，维护任务另给旧稿。隐藏应用源码、测试、判据、答案和其它模型的操作记录。新功能要求自行发现再成稿。把需要人工提示或借其它工具才完成的任务单列。核对脚本能导入、展示、执行，更新旧稿时保留未变化的业务。
3. 使用不同界面结构，含同名对象、延迟结果或操作后新增入口。分别跑直接界面和应用内委托。用独立观察者对照对象身份、动作先后、分支、真实回执和写入次数。删除关键动作后仍能通过、改点别处、重复提交、无依据报告完成均判失败。需要重载时，证据必须能跨重载保存或检测到重载并将本轮判无效。
4. 按任务记录已知可达、已发现、已成稿、独立验证成功各自数量和遗漏名称。给出已验证成功数除以已知可达数，以及核实正确数除以声称成功数。分母为零或范围未知时给出事实，不给百分比。统计调用总数、无状态变化的重复读取、失败重试、人工提示、耗时及每个成功任务的调用成本。对照同负载基线说明差异。无预算或对照时只列实测值。
5. 用可重复的隔离样例在同一业务状态再执行，核对新增写入为零。模拟提交后丢失回执，禁止自动重发。对固定可达任务，漏项判覆盖不通过，错报或额外写入判正确性不通过，超过预设预算判效率不通过。缺少预算与可比基准时效率未验证。不同布局只能说明布局差异，跨应用通过至少需要两个独立 Electron 软件的实际结果。不同样本和多轮分别记录，单次成功不能证明稳定性。原子阶段按改动覆盖，集成还需完整串联、换版本维护以及跨应用验证。结果写入现有验收文档，移除调试材料。

### 录制准备与取消

真实工作台点开录，回执未到时应显示准备中，禁止重复起停和回放。确认就绪后再操作、停录，核对准备期到达的事件只出现一次。模拟一个未就绪的独立内嵌界面，安装失败后重试，核对首次输入。下一轮故意延迟安装至停录之后，再令新轮首次安装失败。旧请求返回时不得激活，新轮正常重试应立刻采集本次输入，不能等旧授权自然到期。另在两个工作台验证拒绝抢占和正常交接。

### 普通页面回退身份

[同名窗口回放](../../test/independent-fallback-identity.test.ts)模拟原生枚举不可用，按各自接收的实际操作计数。重排后仍应只提交原窗口。关闭、同名重建时，无论是否刷新都拒绝旧标识并保留其它页面的可用性。若首个页面在读取后续页面标题时关闭，发布的主标记只属于仍存活的普通页面。无需目标的步骤仅在可确认的唯一主页面提交。

### 探针与脚本中的视口判断

[视口断言对照](../../test/independent-viewport-mcp.test.ts)建立两个同名按钮，交替改变顺序和屏内位置。使用同一个定位器单独断言并执行整稿，分别与真实布局比较。可见与离屏两种结果均不应派发点击。默认测试使用真实 stdio、WS 和受控 DOM。设置 `GENERIC_OBSERVATION_LIVE=1` 和 `INDEPENDENT_CHROME_EXE` 可验证浏览器布局。
