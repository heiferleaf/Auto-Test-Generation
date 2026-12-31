
# 系统架构与技术选型

最初的需求反推审查发现设计缺口。现行证据与未覆盖路径见[回归范围](../audit/2026-11-21-open-requirements.md)。

[交互覆盖与可执行性](../design/interaction-completeness.md)规定从界面发现到结果反馈的逐层责任，以及何时可以从单步结论推导组合结论。

## 依赖方向

脚本解析与格式校验归脚本层。MCP 的脚本收发、工作台桥共用同一个解析入口。共享会话只通过适配器契约操作软件。连接端口、错误类型和单次读取指定页面的规则由独立的小模块提供，不通过具体浏览器类或工作台进程取得这些定义。由工作台服务负责装配真实浏览器适配器。旧的导出路径转发到唯一实现，调用方可逐步迁移。仅类型依赖在编译后消失。

以真实 Node 进程分别加载 MCP、脚本处理、共享会话和底层适配器，核对实际引入的模块与调用结果。以下应视为回退：启动 MCP 即引入工作台服务或 Playwright，替身适配器运行要求加载真实浏览器实现，底层适配器通过界面模块获取端口信息，迁移后同一错误丢失类型或输入产生不同结果。验证依赖方向与实际效果，不对总代码行数或模块数量设置阈值。

## 在线执行与离线查看

同一套 Script 供 Agent、工作台和录制器使用。Agent 决定业务范围、编排和预期，MCP 提供可核实的操作。浏览器普通工作台和 stdio 进程通过共享执行会话操作目标。连接、执行、观察和录制遵守相同的目标归属规则。

离线查看从本机 HTTP 取得指定快照，或读取用户选择的文件。浏览器复用脚本校验和流程图，查看页没有执行内核和目标连接。预览服务仅保留最近四个独立快照，替换后旧标识失效。每次读取和保存的成本随稿件及配图总字节数增长。没有预览时不复制运行快照。

交付时 MCP 按请求的运行标识取回该次稿件。会话负责验证当前运行和筛选步骤证据，MCP 负责写入用户选定的新文件。运行状态、步骤图片和用户任务是否完成分别判断。详见[交付接口](../design/electron-coverage-and-replay.md#5109-交付本次执行的步骤配图)。

按文件运行分为选择工作台、确认连接、读取校验和一次派发。异步请求只使用起始会话。工作台将连接切换计数放在轻量状态响应中，收到回放请求后在进入内核前核对。无需等待其他窗口的异步通知。每次核对只比较一个整数，状态查询传输量取决于当前界面数量，不含脚本及图片。连接计数只在本次工作台进程内有效，不保存到脚本。

运行时对象由适配器短暂持有。预拍后派发前同时核对目标、文档和实际接收操作的控件。编辑缓冲和显示区域可独立变化。动作结束无论成功与否都释放句柄。画面失准只取消这张证据图，动作错误与证据缺失分别报告。

## 请求与脚本的执行边界

公共 MCP 工具调用第一次使用工作台时取得连接。同一调用的后续 RPC 使用原连接。并行调用各自保存请求作用域，旧调用不重连到新选中的服务。脚本导入、展示和运行共享步骤模型。组结果交由执行器核对，判断与结果分别记录在本次运行。脚本能力检查放在工作台客户端，只对旧端可能静默跳过的语义执行。带组期望或表达式条件的脚本在发送前先调用只读的 `script.capabilities`，不经额外的截图和界面状态传输。一次迭代检查嵌套步骤，最坏时间与待检查步骤数成正比。

内核接纳运行时分配编号。工作台桥掌握发起连接，先告知各页面它们是发起方还是旁观方，再广播一次共享状态。脚本内容相同或步骤编号相同不足以确认归属。页面有待处理的本地请求时，外部运行只更新忙闲状态。没有待处理请求的旁观页面继续接收进度、结果和步骤图。

录制由工作台桥区分发起连接和旁观连接。注入完成前独占本次操作，成功后发布状态。真实适配器负责捕获和排空，桥不推测操作内容。旁观视图只维护独立的本轮列表，复用录制器的合并和转步逻辑。客户数为 C、事件总数为 N、事件大小有界时，服务端每条增量广播 O(C)，活动历史占用 O(N)，中途加入的快照 O(N)，停录只广播一次完整结果。观察端增量只更新尾行，追加时一次合并新旧脚本。

断言层只接收适配器 `readExpression` 返回的布尔值。页面、同源子页与独立内嵌界面共享一套受限求值请求和结果检查。界面适配层负责确认默认执行环境和回收调试句柄。可写的 `eval` 不参与条件分发。新适配器若无法限制求值，应省略只读表达式能力。

工作台进程归属由创建时的子进程句柄决定，存活探测、业务连接和请求停止的职责分离。并发停止共享一个结果。启动超时未退出的句柄只能用于清理。借用的工作台和用户软件不参与会话结束时的进程回收。

## 原生选择框的读写

MCP 与工作台桥在 JSON 边界共用请求和选项页校验。CDP 适配器在一次请求中取显式目标的引用，读取不改变当前页面。控件定位、选项可见性与禁用规则由原生选择模块提供，读取和回放各自消费同一规则。读取在渲染器内分页，回放在发出事件前重新查找，脚本不保存临时序号。自绘选单仍以它实际呈现的控件组成操作序列。

同源子页逐层检查宿主。独立 webview 先从 CDP 的父目标关系确定页面，再用浏览器的当前导航条目标识匹配该页的宿主。单次扫描遍历页面和开放的 Shadow DOM，对每个候选只读取导航标识，不回传页面正文。相同宿主的并发请求依次检查，等待与检查共用 3 秒预算，超时未退出的扫描不会重复派发。操作前在目标内复核导航标识。无法取得宿主、跨域边界不可见或身份不唯一时拒绝操作。

每次读取重新观察当前页面，不在两次请求之间缓存选项。常规单一 CSS 定位的时间随页面节点数、到本页末尾扫描的选项数和本页文本长度增长。单次扫描最多保留当前页面的标签、选项祖先状态和一页结果。遍历全部页会重复扫描前缀，静态长列表应复用已读页来比较重复值，列表发生变化后重新读取。

## 运行中新建的同源详情页

Script 描述可观察的业务行，运行上下文按当前步骤请求绑定。CDP 适配器在已核实的单一宿主下决定同源性、可见性、唯一性与 Frame 生命周期。受限的查找只返回引用，不向 Agent 传输所有页面文本。运行缓存按业务行保留文档引用，结束时释放。主页面每次至多有一次未返回的查找。超时后释放已持有和迟到的句柄，旧读取结束前拒绝堆积新请求。聚焦、悬停、回执判定与配图结束时使用本步骤的核对函数，操作层无需了解具体业务。观察游标和固定编号索引均不改写。工作台接收运行证据，不另查同名页面。详见[运行时序](../design/electron-coverage-and-replay.md#564-按可见业务标识绑定同源详情页)。

## 2026-11-05 覆盖与可靠回放增量

可见编辑区投影采用私有 `cdp/edit-context-visual-owner.ts` renderer source，由 `dom-query.ts` 的视觉读数和 `recorder/inject.ts` 的截图绘框共同使用；零宽原生EditContext宿主只在唯一实际定位及同树可信code区域成立时投影。query仍返回原host的身份/文本，fill权限与视觉可见性分离，公共字段和调用不变。现有截图时序一致性范围不因这一几何修复扩大，详见 `docs/design/visual-editor-projection-20261106.md`。

默认归属当前实施范围见 `docs/design/default-operation-context-20261106.md`：以Node内部运行上下文固定实际对象，每步从运行默认重新绑定，根租约覆盖失败取证；公共调用不变。早期拟议的 observation.snapshot、assertion.run、protocol.negotiate 三项内部接口未实施。

F0 入口补强：`script/validate.ts` 是导入、CLI、WS 和直接执行器共用的浏览器兼容校验层。结构校验保留可编辑草稿，可执行性预检在连接/派发动作前检查整棵树；遍历、唯一 id 集合与起点检查均为 O(n) 时间/O(n) 空间。断言种类与步骤来源改从同一运行时常量推导类型，不增加持久化字段。显式 CDP 端口禁止跨应用回落；连接和目标枚举失败恢复原状态并释放新资源。

本轮执行时序、对象×行为×应用覆盖证据与非幂等运行约束见 `docs/design/electron-coverage-and-replay.md`。当前第一批保持原有脚本字段和 Tool 协议：动作先派发一次再验证 expect，条件在指定 target 求值，读取等待不重发动作；错误保留最内层 stepId。

原子步骤与空容器判定统一由 `src/types/step.ts:isLeafStep` 提供给执行器、编辑器和 CFG。未带 children 的顺序节点是原子动作；显式 children 数组（包括空数组）是容器。空 Else 不再误执行无参数 wait。新增交互和扫描/重跑元数据仍在能力评估中，不能仅因版本编号选择提前落地。

`cdp/dom-query.ts` 提供运行在 renderer 的只读查询源码，page/webview 使用同一实现，返回可序列化元素状态或 null。断言优先使用该真实状态；普通页面文本不再仅从交互节点快照提取。当前辅助命名算法尚非完整浏览器可访问名称规范，闭合 Shadow DOM/原生表面仍未证明可达。

快照在遍历文档和开放 ShadowRoot 时收集原生、语义候选及自身绑定 DOM 点击处理器的元素。各元素保留实际角色、正文及位置。标题、卡片和内部按钮可能同时出现，由 Agent 根据用户任务核实入口，随后在目标区域检查动作的实际结果。无直接绑定的事件委托仍需其他观察证据。

传给 Playwright.evaluate/evaluateAll 的回调必须在 renderer 中自包含。生产 Node/tsx 会给具名的局部函数注入 Node 侧 `__name` 辅助调用，Vitest 转译可能不注入，因此真实启动路径必须另验；fill 的宿主解析使用未具名的映射回调和局部循环，不在序列化函数内依赖这些转译辅助。专门子进程回归通过 `node --import tsx` 加载生产模块，再在真实浏览器检查最终值、无关框和写入次数。

录制增量 drain 串行执行，停录等待在途读取，再把尾部合并到完整会话历史。相同内容的独立点击分别保留；Shadow DOM 多根监听只对同一 Event 对象去重。UiShell 按有序历史与 stepId 交接实时/停录事件，不以内容集合去重；跨 target 的 fill 不合并。待完成的截图由会话内 Promise 集合跟踪，下载按钮生成 JSON 前等待已有截图任务；同步 exportScript 仍导出当前已就绪状态。截图失败不丢步骤。

F0 / B4.1 增量：`session/activity.ts` 使用以 adapter 实例为键的 WeakMap 租约，执行器、CLI 和适配器录制/点选/连接共用互斥状态。租约获取/释放 O(1)，异常路径 finally 释放；SESSION_BUSY 明确传播，不能被 CLI 变成未知失败步骤。同一工作台的不同 WS 客户端共享该实例；桥拒绝在运行中替换脚本或经原子 RPC 注入额外输入。B4.1 的实例锁为后续共享会话的底层保护。

F0 / B4.2–B4.3：用户确认的会话协议见设计 §5.2。`KernelSession` 依赖 `KernelAdapter` 能力抽象，工作台服务是唯一 CDP 控制入口；MCP 的 `WorkbenchAdapter` 通过持久 RPC 调这个入口，不再构造第二个 Playwright adapter。浏览器 `WsKernel` 与 Node 代理共用 `RpcClient`，请求具有期限、断线清理和 not-sent/unknown 结果区分，绝不自动重发。会话状态与带 runId 的进度负责刷新恢复/跨客户端同步，Script 格式不变。

工作台对未执行的稿件按步骤编号排队补图，拍摄时重读当前步骤。运行和导出都由工作台读取当前有效图片，按步骤编号组装同一份脚本。步骤结构按引用保留，截图序列化开销与有效图片总字节数成正比。当前桥接服务使用 ws 默认的单条入站消息上限 100 MiB，包含脚本、Base64 图片和调用参数。超过这一边界的大稿尚未验证。显式目标或唯一页面来自连接会话，观察游标只供普通实时观察使用。断言的区域归属由 `types/step.ts` 统一，执行器和工作台复用。纯定时的计划项可被旧客户端发送，服务端跳过采图。

工作台自动采集的步骤配图与失败现场经服务端本地的 `captureClickScene` 或 `captureRunScene` 获取。普通页面的自动配图限制像素读取时间。同源子页以驱动的单调时钟分配 4 秒供前后量测和中间采图共用。页面脚本仍能应答但暂停绘制时，驱动通过本次采图专属的 AbortController 结束可见性观察，清理后释放句柄。完全不再响应脚本的进程仍受底层连接状态影响。公开截图和脚本的截图断言使用 `screenshot`，即使正在回放，也保留显式截图的时限。元素裁剪只允许单一匹配。普通定位在 Page 和 Frame 取 Playwright Locator 交集，原生内嵌页在渲染进程取 CSS、XPath 和语义候选的交集。两条路径都先处理录制按钮、精确文字和长标题，再裁剪对应对象。

F0 / §5.5 已确认的兼容扩展：`CdpAdapter.select(locator, option, { by?: 'value' | 'label' })` 的第三参数可选，旧两参数调用仍按实际 value；执行器仅在没有 params.value 时使用 optionText 精确标签。page/webview 共用 `native-select.ts`，唯一控件检查、唯一选项检查、设置 selectedIndex、一次 input/change，重复 value 不会让 label 选择错项。录制原生 select 存实际 value；空值与空白 fill 原样保留。`dom-query.ts` 的 CSS 多匹配先用已有语义字段消歧，仍有多个则拒绝，避免跨开放 ShadowRoot 同 id 误操作；唯一 CSS 维持旧优先级。遍历工作与 DOM/候选规模相关，CSS 查询成本由浏览器选择器实现决定；当前未据此声称完整可访问名称或任意选择器性能保证。

`RunResult` 增加可选 error:string，CLI、KernelSession、MCP 和 UI 传递同一动作失败原因。`formatExecutionError` 最多读取 5 层 cause、检测循环并将输出限制为 8000 字符；不输出堆栈，不重新执行失败动作。暂存字符串的内存仍受输入错误消息长度影响，输出长度限制不等于无界输入的峰值内存已验收。UI 刷新后从服务端终态恢复原因，connect/listTargets 完成不能清除已恢复的失败提示。

连接身份由适配器 `getConnectionState()` / `onConnectionChanged()` 提供，`SessionSnapshot.connectedPort?` 仅表示已承诺的实际 CDP 端口。切换先枚举候选 targets 再原子替换；失败保留原连接。Browser 对象身份和 generation 拒绝旧断线/迟到枚举污染；真实断线清 targets、停止 watcher 并发布给所有客户端，不改写尚未结束的运行结果。KernelSession.dispose 退订监听，工作台关闭时释放订阅。启动 B 不影响已连接 A；共享回放断线后要求显式 connect，独立 CLI 的 connect→run 流程保留。

真实断线还立即终止 capture 资源：每轮 RecordingCycle 持有收到的 history 与 interrupted 信号；stop 对本轮 drain 和中断竞速，捕获本轮 lease，不等待已失联的底层请求才释放。旧 drain/finally 按 cycle/Promise 身份检查，不能清新槽位或写新历史。pickGeneration 隔离旧命中，watch generation、AbortController 与重试 timer 集合防止迟到端点响应复活旧 watcher。KernelSession 仅把 recording/picking 退到 idle，running 仍由真实执行结果决定。桥的 captureEpoch 隔离旧 owner.close/stop/pick 回调；UI 本地 captureGeneration 忽略旧开始/停止响应，退订事件并保留收到的草稿，明确尾部未取回，不宣称完整录制。

录制会话独占历史数组。每次追加或替换末次输入均摊 O(1)，无需复制历史。每轮 T 个界面和 B 个已返回事件使用 O(T+B) 临时空间，单窗口按原序读取，多窗口最坏 O(T+B log B) 时间。断线收尾还会清理 R 个待重试任务。界面计数扣除已合并的连续输入，采集时间仅用于本轮排序，不写入脚本。历史存储随输出步骤数和保留的文本总长增长。

2026-11-06 A14 增量：底层 webview CdpSession 增加握手 5s、请求 10s、上下文等待 2s 的内部期限；关闭/发送错误/超时统一结算一次并回收 pending 与 timer，派发后丢失确认标记结果不确定且不重发。上下文表只保存活动上下文，销毁与 cleared 事件即时失效；分段鼠标/文本操作已发生的部分副作用保留在错误原因。单请求结算 O(1)，终止 O(p+c)，空间 O(p+c)，p 为当前未结请求、c 为活动上下文。独立自有 WS 与实际 Node/tsx 探针不等同于所有真实 Electron webview 业务验收；长期 CPU/堆内存和全部取消竞态仍须独立验证。

录制时原生 submit 若已有 click 则按同一激活去重，有 submitter 则使用其真实控件；没有 submitter 时不猜测任意按钮，发出诊断并作为未覆盖交互。该防误操作修复不代表隐式 Enter/程序性提交已经具有完整录制表达，补齐行为和覆盖缺口仍按后续设计推进。

fill 在 `targets.ts` 中分离只读定位/编辑宿主解析与一次派发：原生输入和 contenteditable 用 Playwright.fill；EditContext 从已定位宿主取得真实缓冲区、确认焦点并选择整段，再派发一次 insertText 或清空用 Backspace，读回不符即报结果未确认。派发后错误直接向上传递，不捕获后切换输入方法。没有长度启发式或全局空输入框评分。合法 role-only/text-only 仍可定位，匹配多个子节点时按实际编辑宿主 Set 去重；结构定位命中多个宿主则用已有语义取交集，仍非唯一就在派发前拒绝。最多 k 个已有 locator 表示、每个 n 个候选、编辑祖先深度 h 时，宿主解析工作量为 O(k·n·h)，k 有固定上界；renderer 候选/宿主集合 O(n)，客户端保留候选和各自祖先定位路径的最坏辅助空间 O(n·(h+1))。浏览器选择器/输入引擎和文本缓冲区成本不计入该解析界限。真实浏览器覆盖不是 IME、并发焦点变化或所有 Electron 编辑器已验收的保证。

共享会话为点击步骤保留派发前、目标仍在界面中时拍到的控件图，只有点击成功才把它存入本步。其它有界面证据的叶步骤在成功后、下一动作前采集。拍摄失败时动作继续按原逻辑执行一次。失败现场由服务端在释放运行会话前截取。执行器等待异步进度钩子，终态经已有 `Script.shots` 同步配图，失败证据使用 `SharedRun.failure`。构建步骤索引耗时 O(n)，每次进度及单步图像查表 O(1)。每张 PNG 的处理与保留空间另随图像大小增长。单步进度不广播整份脚本或全部图片。

点击步骤取图复用实际点击的候选选择规则。HTML 原生模态框位于浏览器顶层，文档根上的普通高亮层可能被遮住。实现为模态框内的控件在该模态框内绘框；真实浏览器测试把最终 PNG 上按钮边缘的像素与界面点击计数对照。[HTML 对话框规范](https://html.spec.whatwg.org/multipage/interactive-elements.html#the-dialog-element)

工作台服务通过 `/health` 表明身份，绑定 127.0.0.1 并拒绝跨 Origin 浏览器升级。健康检查并行、有界并保留端口优先级，普通 HTTP 200 不足以复用。端口被占用且身份不明时拒绝创建新服务。首次连接或断线重建前，先比对端口返回的工作台身份和已绑定会话，再从实际 WebSocket 读回同一会话标识后交付脚本。已验证的活动连接直接复用。工作台通过 `node --import tsx` 启动，与被测应用分别管理生命周期，详见 §3-C。页面本地修改是草稿，运行时提交。刷新恢复服务端最近提交或运行的稿件，未导出修改尚无自动持久化保证。

失败现场在动作停止后按失败 target 重新截图，旧图不代替现场；明确不支持截图的 webview 或失效 target 返回原错误，不退到主窗口。视觉定位与条件共用 renderer 读取，避免录制的辅助名称与浏览器可访问名称不一致时等待 30 秒或丢红框。仅失败现场叠红框，并在图片加载完成后重新做缩放映射；正常回放保持无 overlay。截图异步请求使用单调序号，旧请求及上份脚本的迟到响应不能覆盖当前图；这些序号和租约不写入 Script。

录制中，`RecordingFrames` 管理每轮宿主页面与独立内嵌页的限时采集权限，`inject.ts` 在页面本地负责失效清理。控制端读取事件与延长权限分别调度。正常停录提交尾部，断线只保留已交付历史。详见[录制连接的有效期](../design/electron-coverage-and-replay.md#551-录制连接的有效期)。

`dom-query.ts` 定义定位、可见性与模态范围。CSS、XPath 取交集后仍须匹配测试标识、角色、名称和文字。一次扫描可复用祖先可见性，悬停或聚焦后须重新查询。点击预拍与派发核对同一对象及其操作含义。旧稿的定位兼容范围见[接口设计 §4](../design/design.md#4-统一步骤模型当前契约不改字段)。

独立内嵌页由 `guest-owner.ts` 通过父页面及导航条目确认唯一宿主、可见尺寸和模态范围。每个父页面同时只保留一次进行中的宿主查询，超时后拒绝继续堆积。读取、截图与输入不得把不可核实的宿主当成可用页面。文件输入本身可隐藏，仍须核实宿主和唯一控件。重连后由 `guest-document.ts` 辨认唯一的业务子文档，结合执行上下文重建对快照、结果及动作的绑定。点选要等监听就绪，取回对象后再释放。

普通页和同源子页由 `targets.ts` 保留对象句柄，独立内嵌页由 `webview-session.ts` 保留渲染端对象组，结束时释放。显式 `hover` 与点击共用 `click-handler.ts` 的 `hoverOwnedPoint`，分别通过 Playwright 和 CDP 移动指针。只有点击提供按下操作。首次移入前后位置一致则立即返回，否则在 800 ms 采样窗口内每隔约 30 ms 复核原对象，位置稳定至少 90 ms 后最多修正一次移入并复查。采样窗口不包含底层请求的独立超时。身份冲突、遮挡、持续位移或移入回执缺失均不得按下。

普通页与同源子页在移动指针前，由 `click-geometry.ts` 对已锁定且完整落在视口内的对象按驱动时间采样两次。每次检查对象、各级同源宿主和祖先裁剪，祖先总数为 h、页面层数为 d，祖先遍历 O(h)，保存几何信息 O(d)。可能发生裁剪时，每层每轮最多查询四个边缘点，按浏览器返回的实际命中元素判断，避免误判固定定位或缩放容器。若每个点最多重叠 k 个元素，处理命中列表另需 O(dk) 时间与 O(k) 临时空间。需要滚动或无法确认稳定时保留原有滚动及稳定性检查。`targets.ts` 分别等待移动和按键回执。移动超时会终止本步，迟到回执没有续发按下的路径。按下派发后超时则保留结果未确认状态。

## 1 总原则

CDP 适配层通过 Playwright 1.60+ 附着到现有 Electron 浏览器上下文，保留应用已有下载、焦点和媒体配置。指定和探测所得的端口使用相同的附着策略。MCP 与工作台复用此适配层。

2026-11-06 RD-03：执行器保留每次运行局部的失败主题，阶段区分目标选择、动作、assert、waitUntil、后置条件与 if 条件读取；只记录最内层实际失败，外层控制流不能覆盖。原 runScript 保持签名，CLI 使用不从 index 重导出的内部入口接收 observer，再按本次 RunResult 对象以 WeakMap 关联不可变主题。KernelSession 在同一服务进程读取后生成既有 failure.rect/error/PNG，Step/Script、RunResult 与 WS/MCP JSON 不增加字段。动作后置失败使用真实 expect 对象，整页 title/url/expr 忽略残留 locator；旧适配器没有阶段且存在多个候选就说明无法确认区域，不猜框。目标选择失败不拍上一界面冒充现场。成功步骤截图对象策略保持原有实现，RD-04 来源缺口仍在。

2026-11-06 RD-05：raw target 路径先经 Page 所属 BrowserContext 的公开 CDP session 读取真实 targetId，建唯一 id→Page 索引后匹配原始条目；URL、标题、位置和首项均不作为身份。原始 ID 重复、实际 ID 冲突或未确认的对象不形成伪可操作绑定。临时 session 单次探测有5秒总预算、至多一次 detach；迟到 attach 只清理，不发读取或回填过期 ID。串行本地等待下枚举 O(P+T) 工作量/O(P+T) 空间，最坏等待随 P×5s 增长；超时远端清理只确认尝试，不能宣称所有远端资源已释放。raw 仅 webview 时不应引入无关 Page 探测；独立内嵌页继续按原生身份连接。无原生清单时的页面与子页面身份见下文。跨重建对象重新绑定和未确认对象的完整扫描范围另验。

2026-11-06 A24 增量：`executor/screenshot-assertion.ts` 负责基线路径、只读策略和比较编排，`executor/png-decoder.ts` 负责 PNG 包结构/CRC、资源预算、解压与完整 RGBA 样本规范化；断言注册表仅分派。基线显式准备，value 继续指向 `scripts/baselines/<name>.png`；路径/realpath 包含检查、坏图和预算失败在截图前尽早拒绝。比较尺寸与完整精度 RGBA（含全透明像素的原 RGB），8 位与 16 位按数学等价值比较；压缩/元数据差异不当作像素差异。解码使用 [pngjs 同步 API](https://github.com/pngjs/pngjs#sync-api)，锁定 7.0.0，类型包 6.0.5；仅共享主 node_modules 安装，当前工作树 package/lock 声明，旧依赖版本不变。

64MiB 编码、64Mi 像素先行检查之外，按 IHDR/Adam7 推导实际扫描字节上限，用 maxOutputLength 限制预解压，防止伪造小尺寸压缩流越界膨胀；合法图再交成熟解码器，因此有两次解压的安全成本。tRNS 未用高位依 [PNG 第三版 §11.3.1.1](https://www.w3.org/TR/png-3/#11tRNS) 屏蔽：先验证原始包 CRC，再仅在需要时复制并规范化私有副本，不改输入、截图 Buffer 或基线盘文件。解码/比较时间 O(E+P)，工作空间 O(E+P) 且会同时持有基线与实际图；扫描流最坏不超过 9P、16 位 RGBA 可达 8P 字节，预算不是进程总内存 64MiB 的保证。感知容差、模型视觉、极限 RSS、Node 18 和全部 Electron 版本尚未验证。

2026-11-06 工作台视觉：样式取值按 `docs/design/workbench-visual-20261106.md` 与配图，DOM 与状态继续由 UiShell 编排、CfgView 只消费脚本/瞬时视图态。条件摘要集中在 step-label，assert 的 expect 优先级与执行器一致；完整路径放在折叠详情，编辑保留原字段与导入 kind。清晰文字品牌替代粒子字标挂载，原装饰结构只作兼容占位且不可见。视觉设计不增加 Script、MCP 或 WS 字段。

`types/step.ts` 的 stepAssertion/stepLocator 统一有效条件与截图对象：assert 按 expect 优先，waitUntil 用 params.assertion，普通动作对应自身 locator，并显示已有后置 expect。UI 编辑值、切换 kind 与软件点选写入当前表单草稿，确定才不可变提交；关闭丢弃。插入位置是瞬时 UI 选择，ScriptEditor 按当前树插到选中后且保留分支结构；拖拽的 before/after/into 只在视图和编辑器内部传递，不扩展 WS 或脚本字段。运行锁同时守住按下、松开与实际提交。浮层空间不足时仅平移节点锚点、限制详情高度并内部滚动，不把视图位置写入脚本。

上段截图对象仅描述普通步骤配图规则，不能推导任意失败对象。历史 RD-03 曾在后置 expect 失败时仍查询动作 locator；当前增量已通过局部 FailureSubject 把实际阶段/有效条件贯穿到会话，按上文规则生成失败区域，独立候选/真实路径与完整回归证据另行登记。不得解析错误文案猜阶段，也不得将所有普通动作一律改用 expect.locator；无阶段的替代适配器和图像来源边界仍按明确缺口处理。

条件点选和动作录制分离对象策略：动作录制从事件目标解析可交互祖先；条件点选保留实际命中的 Element（Text 规范到父 Element，开放 Shadow DOM 使用 composedPath），二者只共用 locator 编码。PICK_INJECT 在本轮 DOM 点选期间捕获 pointerdown/mousedown/pointerup/mouseup/click，阻止目标业务激活；合法命中或 PICK_STOP 释放该 document 本轮五个监听。该有限保证不外推到 Native、window 捕获器（无论注册早晚）或先注册的 document 捕获器，不能返回空 locator 冒充命中。

独立 review 发现过命中 A 后 B 残留监听。候选改以 PickCycle 持有本轮 target 的实际引用、租约与至多一个在途 inject→drain。结束先作废本轮、停计时器，等待各自已发操作再对绑定对象 STOP，全部尝试结算后释放本轮租约并至多一次回调；取消清除待交付回调，disconnect 等待内部清理。每 tick O(t)，本轮触及 u 个对象的状态/在途 Promise 空间 O(u)，不叠加无限轮询。cancelPick 的 void 返回不表示远端同步屏障，清理期间保持 SESSION_BUSY。STOP 拒绝的对象仍未证明净空，现有接口缺少逐目标失败通道，不能把 attempt 结算写成所有对象均清理成功。独立真实浏览器反例先红，最终复验、Electron 点选及完整回归须另外交接。

截图事务以调用时绑定的 Playwright Page 为归属，WeakMap<Page, Promise<void>> FIFO 串行完整绘框→捕获→finally 清理，plain、element、fullPage 同门；前项清理完成才释放，拒绝不会毒化后续队列，入队后切换 UI 目标不改变该请求对象。尾门完成即删除，O(q) 在途 Promise/闭包，不额外缓存 PNG，也不重发业务动作。该改动消除同一适配器截图互相覆盖框的竞态，不保证捕获必属动作发生的瞬间；原有 paint=false/清理拒绝与 Buffer 无原子绘框结果的限制仍在（RD-04）。

高亮调用共享 elementOperationSource 的可选 requireUnique 模式，CSS、XPath 与 open ShadowRoot 语义来自同一查询，歧义/不可见/零尺寸/屏外对象不猜框；默认条件查询行为保持兼容。点击使用本次按下前的配图，其他有配图的成功叶子在本次动作之后、下一动作之前把实际对象框烧进截图；选中旧图不套当前应用坐标。失败先取本次 PNG，再定位失败条件，整页条件、元素消失或无法确认原操作对象时说明区域不可用，避免误框同名对象。绘制返回 false 仍可能被现有 adapter 吞掉，Buffer 接口不能原子返回“已画框”证据；本批没有用额外预查询冒充确认。DOM 候选扫描 O(N)、临时集合 O(N)，文本/名称提取成本随子树文本量增长，深层文本定位最坏可达 O(N²)，未做性能基准，不宣称已优化。

保存后定位或 target 改变时，旧烘框配图及请求租约立即失效；在线重新捕获、离线明确缺图，迟到旧图不能覆盖新图。失败/失效说明只在 UI 内存按 stepId 记录，导入清空，不新增持久化字段。Agent load-script 与紧随同稿 session-state 共享脚本键，避免重复导入取消补图；刷新恢复未运行草稿可补图，已运行稿不以当前状态补成历史证据。直接动作/循环作为 if 分支时，在分支末尾插入先用唯一 id 的顺序容器包住原分支再新增，保留原步骤 id、Else 与原动作执行次数。

Page 和 Frame 的实体点击命令若未得到确认，执行器通过进程内的 `FailureSubject` 保留该阶段、步骤 ID 和原始错误。共享会话发布已有的 `unknown` 终态，保留可取得的现场。定位阶段已明确找不到对象时发布 `failed`。两条路径都停止后续动作。

共享配图导入先比较应用、target/control 树拓扑，再通过一次构建的 source/current id 索引匹配实际定位，避免旧状态覆盖新对象截图或取消新租约。步骤运行态/失败现场另按应用与完整 steps 稿归属校验；本地提交修改或调序即作废旧运行态，终态旧消息不恢复通过，也不派发动作。稿键不含 shots，避免把配图同步当作改稿；匹配标记在整稿/会话更新时计算并缓存，进度回调只读标记，不逐步序列化全稿。单个状态 Map/CfgView 更新为 O(1)。

稿键序列化随脚本字段字节数 S 为 O(S)；最终索引/区域表占 O(n) 空间。现有 flattenSteps 使用递归子数组复制，嵌套深度 d 时最坏时间可达 O(n·d)，深链可到 O(n²)，本批没有把它或外部运行的线性查找回退冒充已优化。临时数组、深层脚本栈、累计截图缓存与长期内存仍需后续规模测量。失效提示只保留当前存在的步骤 id。未保存表单仍是草稿；不增加脚本版本或持久化字段。

| 原则        | 含义                                       |
| --------- | ---------------------------------------- |
| 控制面与智能面分离 | CDP/执行器负责真实观察和执行；Agent 模型依据 Skill 推理功能/版本差异并生成、维护脚本；Script 固化操作序列，MCP 暴露基础能力，不内置版本适配模型服务 |
| 一种步骤模型打通  | 录制、Agent 轨迹、导入导出、MCP Tool 共用同一 JSON 步骤结构 |
| 触发与执行解耦   | 版本监听只负责发事件；执行器消费「脚本任务」或「Agent 任务」        |
| 高频场景优先    | P0 是 Agent 功能脚本生成/维护、稳定回归和可视化理解；人工录制低频，专用自愈服务及自动版本触发后续增强；复用同一执行内核 |

---

## 2 分层架构

text

```
┌─────────────────────────────────────────┐
│  触发层：版本监听 / 手动 / CI            │
├─────────────────────────────────────────┤
│  任务层：脚本任务 | Agent 任务模板        │
├─────────────────────────────────────────┤
│  Skill：测试场景策略、如何快照/导出/修复   │
├─────────────────────────────────────────┤
│  MCP Server：Tool（连接/录制/执行/导入…） │
├─────────────────────────────────────────┤
│  执行器：步骤解释器 + 断言                │
├─────────────────────────────────────────┤
│  CDP 适配层：Playwright / connectOverCDP │
├─────────────────────────────────────────┤
│  目标：Electron 客户端 | 任意网页         │  ← CDP 是浏览器通用协议，两者同源
└─────────────────────────────────────────┘
```

> **为什么网页也是合法靶机**：CDP 不是 Electron 专有协议。适配层用 `connectOverCDP` 连调试端口，
> 连 Electron 与连 Chrome 是完全同一条代码路径，故「支持网页」不是新功能，而是既有能力自然覆盖的范围。
> 边界与已知限制见 `docs/design/design.md` §8.5。

### 2.1 可视化蒙版 UI 壳（M3.3）

UI 壳是「人操作界面」，与内核（CDP 适配层 / 录制 / 执行器）解耦，遵循 DIP：只依赖 `UiKernel` 抽象接口
（`CdpAdapter & VisualCapable & Recordable & { playback, startPick?, cancelPick? }`），不感知 `PlaywrightCdpAdapter` 具体实现。`startPick`/`cancelPick` 为可选（`Pickable`，ISP）：旧内核不实现时 UI 侧点选按钮禁用。

```
┌─ 浏览器面板 (src/ui/index.html + app.ts) ─────────────┐
│  UiShell（内核编排 + DOM 渲染，src/ui/shell.ts）         │
│    ├─ 演示模式：DemoKernel（浏览器内，无需真机）          │
│    └─ 真机模式：WsKernel ──WS(/kernel-ws)──┐            │
└────────────────────────────────────────────┘            │
                                                          ▼
                                 Node 宿主 (src/ui/serve.ts + bridge-server.ts)
                                         持有 PlaywrightCdpAdapter（真机内核）
                                                          │
                                                          ▼
                                              Electron 客户端（CODEBUDDY 9222）
```

要点：
- **浏览器无法直接运行 `PlaywrightCdpAdapter`**（依赖 Node 原生模块），故真机经 WebSocket 桥：页面 `WsKernel` 把 `UiKernel` 调用序列化为 RPC，Node 侧 `bridge-server` 代理到 `PlaywrightCdpAdapter`。
- **演示模式** `DemoKernel` 让 UI 形态/交互可在无真机时查看（供 UI 设计）。
- **录制/回放能力上提至内核**：`UiKernel.playback(script, fromStepId?)` 由 `PlaywrightCdpAdapter` 实现（内部 `runCli`），UI 壳不 import 执行器/playwright 链。`fromStepId` 仍是内核/MCP 的可选起点；当前 UI 按规格仅提供运行全部，没有「从此处运行」按钮。
- 关键修复：adpater 连接统一用 `127.0.0.1`（避免 `localhost` 解析 `::1` IPv6 导致 `ECONNREFUSED`）。
- **调试端口**：页面默认 9222（spec D9）。优先级：URL `?cdp=` > 宿主注入 `window.__ATG_CDP_PORT`（`serve.ts` 把环境变量 `CDP_PORT` 写入 HTML）> 9222。显式端口连接失败直接返回错误。仅初次无端口的自动发现失败时，适配器并行探测 `/json`：本次端口、上次成功口、环境变量 `CDP_PROBE_PORTS`、以及本机常见调试号段 9222–9260。须带 `webSocketDebuggerUrl`（跳过幽灵口）。不必手输 `?cdp=`。各靶机启动脚本仍可选用自己的默认口（CodeBuddy 9222 / WorkBuddy 9233 / VS Code 9244），那是启动约定，不是 locator 知识。
- **page 目标录制注入**：`PlaywrightPageTarget.evaluate` 必须经 `asPlaywrightExpression`（间接 eval）把多段 IIFE 当脚本跑。Playwright `page.evaluate(string)` 把参数当表达式，直接塞 `RECORD_INJECT` 在部分包层下会 SyntaxError，错误被 catch 后表现为「点了没步骤」。
- **webview 注入重试**：右侧聊天常是 `/json` 里的 `iframe`（归为 webview）。第一次 `evaluate` 若 `WEBVIEW_NO_CONTEXT`，不得写入 `injectedTargets`；录制轮询里继续重试，否则聊天点/输入永远没步骤。
- **CFG 边同层**：`buildCfgGraph` 只在同一 `children` 数组的相邻兄弟之间建 `flow`；`if` 的 True/False 之间不建 flow；顺序组不再从组头拉边进第一个子节点。分支 SVG 从**条件头**锚到同层 True/False 列头（不用组外框底边，避免倒插入盒的 V）。循环回环从末步右侧绕出组框再回到循环头。不渲染 minimap。
- **步骤截图在同一份 JSON（可选 `shots`）**：`UiShell.stepShots` 按 `step.id` 存 PNG。录制/插入当场拍；**导入**先灌 `shots`（或同一次选中的 `*.shots.json`），未连接也能看舞台。无配图且已连接则按叶子补拍（有 locator → `screenshot({ highlight })`）。`exportScript` 把 Map 写成根字段 `shots`（data URL），步骤对象不加 png。不是第二种 schema。
- **跨进程截图序列化**：`screenshot()` 返回 Node `Buffer`，经 WS 会变成 `{type:'Buffer',data:[...]}`（浏览器无法解码）。修复：`bridge-server.ts:serializeBuffers` 把结果中的 Buffer 递归转 base64（`{__base64}`），`ws-kernel.ts` 还原为浏览器可用的 base64 字符串；`UiShell.startFrameStream` 据此渲染到舞台 `<img>`，解决"蒙版看不到软件页面"。截图流数据路径由 `scripts/verify-ui-live.mjs` 硬断言保护（base64 长度 < 1000 即失败）。
- **录制可交互祖先**：点击从 event target 走到最近的 button/a/input/textarea/contenteditable/ARIA 控件；`role=presentation|none|generic` 不当可交互。非字符串 fill 不记录；空串表示清空，空白原样保留。fill 绑到事件目标的可填节点，回放不用 `getByRole('presentation')`，css 优先。

### 2.2 CFG 工作台与真实软件捕获（含历史插件建议）

> 来源：历史设计曾包含靶机叠加层和 CFG + Git 融合，现按用户后续确认修正：工作台是独立本地网页，操作在真实软件内发生；Git 式版本管理冻结为后续插件。
> 产品场景以需求 §1.1 为准，执行契约见 `docs/design/design.md`，交互以最新 `docs/design/visual-mask-ui-spec.md` 为准；本文维护模块边界，不能用历史实现反推需求。

**范式**：常用入口为 Agent 经 MCP 生成/维护 Script → 工作台 CFG 展示同稿 → MCP 或 UI 经同一内核执行。低频人工录制时，用户在真实软件内操作 → 捕获事件经 WS 增量回传 → 实时追加到同一 CFG；不要求在软件内嵌整套工作台。截图用于步骤理解和实际运行证据，缺图及未知来源如实展示。

**步骤模型（CFG 树，加法式升级 `src/types/step.ts`）**
- `Step` 增加可选递归字段：`children?: Step[]`、`control?: { kind: 'sequence'|'if'|'while'; name?: string; condition?: Assertion; loopCount?: number }`。
  - `control.name`：组名（spec §2.5/D5）。UI 把每个节点当组操作，组名供人识别与 CFG 节点展示，非内部实现 id；可选，不参与执行语义。
- 叶子步骤与 `src/types/step.ts` 和执行器注册表一致，涵盖点击、填写、选项、文件选择、两种等待、断言、悬停、表达式与快照。
- 选择组与条件循环共享 `Assertion`。等待固定时间用 `wait` 的 `durationMs`，等待条件用 `waitUntil`。循环组由 `control.kind='while'`、次数上限 `loopCount`、可选 `condition` 与循环体 `children` 组成。
- `Script.steps` 仍为 `Step[]`（元素自身可带 children），旧脚本向后兼容。
- schema 升到 `v2`（`SCRIPT_SCHEMA_V2`），`io.ts` 兼容 v1 扁平导入。

**执行器（递归 `runNode`，`src/executor/executor.ts`）**
- `runNode` 对顺序组依次执行子步骤，选择组先判断再进入对应分支。循环组每轮先判断上限，再读取可选条件。判断为假时正常退出，读取失败则定位到组，子动作失败保留原步骤。分支与循环复用相同的目标绑定、条件求值和进度通知。
- 仅传入 `fromStepId` 时预先定位起点及其祖先，定位时间与脚本规模成正比，辅助空间与嵌套深度成正比。起点之前的无关组不求值。进入起点所在分支和循环仍检查条件，未到达起点明确失败。循环体中途开始只影响首轮，后续按完整循环体执行，轮次不跨运行保存。
- 单叶子步骤逻辑（`selectTarget` + 断言/动作分发）原样复用；`actions.ts`/`assert.ts` 注册表不动（OCP）。

显式读取界面时，MCP 刷新目标后以一条工作台内部消息 `snapshotTarget(id)` 提交观察。持有 CDP 连接的进程同步选中该目标并开始从实际对象读取，另一个 Agent 随后切换窗口只影响后续观察。省略目标的快照继续读取当前界面。显式切换仍遵守工作台忙态，旧服务提示更新重启。

**WS 桥主动推送通道（§2.3 关键设施）— 已实现（R1 录制增量 / R3 运行进度）**

`bridge-server.ts` 原为纯 req/res，现已新增服务端主动推送消息类型 `{ type:'event', event, data }`（与 req/res 同信道但可区分），由 `pushEvent(event, data)` 向全部已连接客户端广播；浏览器侧 `ws-kernel.ts` 以 `on(event, cb)` / `off(event, cb)` 订阅退订。两类事件已落地：

| 事件 | 产生方 | 用途 | 阶段 |
|---|---|---|---|
| `recording` | `adapter.startRecording(onEvent)` 增量回调 | 边操作边追加步骤（实时生成） | R1 |
| `step-progress` | 执行器 `runScript(…, onStep)` 逐叶子上报 | 运行全部时逐步 running/pass/fail 回显 + 高亮跟随 | R3 |
| `pick` | `adapter.startPick(onPick)` 一次性命中回调 | 嵌入式点选（waitUntil/assert/选择组条件）命中后把完整 locator 写回当前编辑步骤 | R5 |

**关键架构约束：进度源必须在 Node 进程内产生，`UiKernel.playback` 的进度回调不得入参位。**
`UiKernel` 有跨 WebSocket 实现（`WsKernel`），**函数无法 JSON 序列化** —— 若把进度回调放进 `playback(script, cb)` 的参数位，真机上回调 100% 丢失，且 `tsc` 与单测（Mock 内核不过 WS）全绿，属 CODEBUDDY.md §4.1 盲区（R3 首版曾因此被打回）。故数据流固定为**单向下行**。`playback` 的可序列化参数仅 `(script, fromStepId?)`——`fromStepId` 是普通字符串，跨 WS 安全（`undefined` 经 JSON 变 `null`，桥端 `null/undefined → undefined` 兜底还原）：

```
executor.runScript(adapter, script, onStep, fromStepId?)   ← 进度在 Node 进程内产生（进程内传函数合法）
  → cli.runCli({ onStep, fromStepId })
  → adapter.playback(script, onStep, fromStepId)
  → bridge-server 的 playback 专用分支注册回调（args[1] 取 fromStepId，兜底 null→undefined）
  → pushEvent('step-progress', { stepId, status })   ← 跨 WS 只传可序列化数据
  → ws-kernel.on('step-progress')
  → UiShell.runAll(fromStepId?) 消费（更新步骤态 + 高亮跟随）
```

- **`playback` 走专用分支**（同 `startRecording`/`startPick`），不落通用反射转发 `fn.apply`，因需在桥端注册进度回调。
- **`startPick`/`cancelPick` 走通用反射转发**：无回调入参位（命中经 `pick` 事件回推），故可落 `fn.apply`；桥端 `BridgeAdapter` 类型补 `startPick`/`cancelPick` 声明。`Pickable` 为可选能力（ISP）：旧内核不实现时 UI 侧「在软件中点选」按钮禁用，不崩溃。
- **运行态不入 `Step` 模型**：`StepRunStatus`（pending/running/pass/fail）存于 `UiShell` 内的 `Map<stepId, StatusI>`。理由 SRP —— `Step` 会被持久化（导出 / 版本 diff），运行态是瞬时 UI 态，混入会污染脚本产物。
- **向后兼容（OCP）**：老内核不发 `step-progress` 时，`runAll` 依 `{ok, failedStepId}` 回填状态（`backfillStatus`），行为不退化。
- **边界兜底**：桥端反射转发 `fn.apply(adapter, sanitizeArgs(req.args))`，`sanitizeArgs` 把 JSON 产生的 `null` 还原为 `undefined`，杜绝服务端默认参数失效的 `null` 陷阱（§4.1）。
- **跨 WS 脚本递归深度校验**：`assertRunnableScript` 在桥边界（不可信 JSON 的唯一入口）一次性递归校验 steps 及每层 `children`（元素形状 / `id` / `type` / `control.kind`），错误带 `steps[i].children[j]` 路径。不校验时坏数据会在执行器抛不带 stepId 的 TypeError，被 `runCli` 吞成 `failedStepId:undefined`，UI 只能显示"(未知)"——静默误提示比崩溃更难排查。执行器 `childrenOf` 作双保险（覆盖 CLI 文件导入 / 未来 MCP Tool 等非 WS 入口）。
- **`StepType` / `ControlKind` 单一真相源**：以 `src/types/step.ts` 的运行时常量数组 `STEP_TYPES` / `CONTROL_KINDS` 为准，类型由 `typeof ARR[number]` 反推。因 TS 联合类型在运行时不存在，而边界校验必须有运行时值可查；若两处各自列举则新增类型时必然漂移（OCP 风险）。
- **桥的 adapter 可注入（DIP）**：`attachKernelBridge(server, port, adapter?)` 第三参可注入，缺省构造 `PlaywrightCdpAdapter`。此前桥内部直接 `new`，导致「真实 WS 线路」必须有 9222 靶机才能测，`step-progress` 跨 WS 这段（恰是 §4.1 出事点）长期无测试覆盖 —— 不可测本身即设计缺陷，故开放注入点，由 `test/bridge-ws-progress.test.ts` 以真 http server + 真 WS 守住该线路。

**历史限制及当前契约**：旧 M3 曾无 runId/归属隔离；该限制不再作为产品可接受条件。当前共享运行会话、旧回调隔离与结果未确认语义按 `electron-coverage-and-replay.md` §5.2 及本文共享会话说明执行，局部修复不证明全部取消/断线竞态已验收。

**Git 式版本层（与 CFG 融合）**

以下仅保留历史插件接口建议与已有可选模块的设计背景，**冻结、不列入当前实施或验收前置**；唯一产品范围登记处为需求文档的“以后的插件 / 非本轮”。默认不挂版本面板，不能将其与 S1 的应用更新后脚本增量维护混淆。
- **版本节点 = 最外层顺序组**（Sequential Group），非单个 Step；仅最外层顺序组支持切分支（选择/循环组内不可切，保控制流合法）。`isVersionNode(step, topIndex)` 据此判定（`topIndex===0` 且 `control.kind==='sequence'`）。
- 一个 Script = 一条分支链（含嵌套控制结构）；整个脚本库 = 一个仓库。
- 功能 7 项：commit / branch / switch / cherry-pick / history(CFG 融合图) / tag / diff；砍 reset / merge / rebase。
- 落点：
  - `src/script/version-store.ts`（**纯数据，无 UI / 无内核依赖**）：提交树（`VersionStore{branches,commits,currentBranch,seq}`）+ 不可变更新。所有写操作（commit/branch/switch/cherryPick/tag）返回**新** store，入参 `Script` 与原 store 均不被 mutate —— 防版本层静默改写历史（cherry-pick 改参落入新提交而非污染源分支）。脏数据入口抛 `VersionStoreError`（与 io.ts `ScriptError` 同族，但限定版本语义）。
  - `src/ui/version-panel.ts`（SRP 渲染组件）：只把 `VersionStore` 画出来 + 把操作经回调上报，`onSwitch`/`onCherryPick` 由 `UiShell` 接回 `version-store` 纯函数；mount 级单一点击委托 + `closest`（复用 CfgView 已验证模式，避免 e.target===currentTarget 掩盖真实点击）。**不 import UiKernel / 执行器**（DIP）。
  - `UiShell` 持有 `versionStore` 并编排版本操作（调 `version-store` 纯函数），再把新 store 喂回面板 `update` 重绘；`UiKernel` **不**上提版本（保持 DIP，版本状态在 UI 侧/本地）。
- `diffScripts(a,b)` **递归**展平所有层级步（含嵌套 children）后按 id 对齐，返回 `added/removed/modified` —— 因版本节点是 sequence 组，其 children 含嵌套步，改一个嵌套步的字段（如 R6 版本更新修复参数）必须被捕获。不抛错：相同脚本返回空差异，空脚本也不崩。

**增量渲染**：`UiShell.render()` 当前全量 `innerHTML=''`，实时生成与逐步状态会带来高频重渲染；须改为增量 DOM 更新（按 stepId diff）或视图虚拟化，避免步骤多时卡顿（CODEBUDDY.md §4.1 清单 7）。

#### 2.2.1 CFG 图形化视图（M3-R4，新增模块）

> 来源：docs/design/visual-mask-ui-spec.md §2.6/§2.6.1「CFG 图形化控制流图」；测试规格 `test/cfg-view.test.ts`（47 例，纯 UI 壳内验证，不依赖内核/执行器）。

**组件职责（SRP）**：新增 `src/ui/cfg-view.ts`，对外导出两样：
- `buildCfgGraph(script): CfgGraph` —— 纯函数，把 `Script` 递归转为图模型 `{ nodes, edges }`（`nodes` 为顶层节点、嵌套经 `node.children` 递归；`edges` 为各层级扁平汇总）。与 DOM 解耦，便于单测。
- `class CfgView` —— DOM 渲染组件。只负责画图与上报点击（`onSelect(stepId)`），不决定联动（由 `UiShell` 编排，符合 SRP/DIP）。仅依赖 `Script`/`Step` 类型，**不 import 执行器/playwright/内核**（DIP）。

**图模型约定（与执行器 `runNode` 严格一致，不可自行发明）**：
- `if` 组按执行器的 `runNode` 映射分支。条件为真时走 `children[0]`，为假时走 `children[1]`。只有一个子节点时不绘制 Else 边。
- `while` 组的循环头到首子为 `flow`，末子到循环头为 `loop`。固定次数显示「×N」，含条件时显示「最多 N 次」及条件摘要。
- 顺序/顶层兄弟：`flow` 链式边。

**边界安全（§4.1）**：`buildCfgGraph` 对 `children` 含 `null` 的坏数据跳过而非抛错（渲染路径崩了会白屏）；`setStatus` 对未知 stepId 静默跳过。

**规模可读性（spec §2.6.1）**：打包组可折叠、画布缩放/平移（Ctrl+滚轮；中键或 Alt+拖平移）。左键空白拖为橡皮筋框选。CFG 有向边只连同一层兄弟（`if` 的 True/False 之间无 flow）；不渲染 minimap。预览高亮经 `mapHighlightRect` 把 CSS 视口框映射到 object-fit:contain 截图。舞台显示该步缓存截图，连接后不默认实时刷帧。

**`setStatus` 原地更新（避免高频重渲染，§4.1 清单 7）**：`CfgView` 缓存 `stepId → DOM 节点` 映射，`setStatus` 只改已有节点的 `data-cfg-status`/`class`，**不整树重建**（测试断言前后 `querySelector` 返回同一 DOM 引用）。`update` 幂等（先清再画，同脚本重复 update 不产生重复节点）。

**选中态真相源在 `UiShell`（兄弟视图互不依赖）**：
- `UiShell` 新增 `selectedStepId`，暴露 `selectStep(stepId)` / `getSelectedStepId()` 作为唯一真相源。
- 列表项（`data-step-selected`）与 CFG 节点（`data-cfg-selected`）都订阅它；二者互不耦合。
- 点击列表项 / 点击 CFG 节点都在 `UiShell` 内部挂事件委托触发 `selectStep`（不依赖 `app.ts`）；选中不存在的 id 不产生任何选中态。

**运行态同步（同一真相源）**：`runAll` 的进度回调除更新列表 `stepStatus` Map 外，经 `CfgView.setStatus` 同步到图节点；`render()` 重建 CFG 后用 `stepStatus` Map 回填，保证图节点与列表项状态始终一致、不各算一套。

**状态分发顺序（先落视图、再广播钩子）**：`setStepStatus` 内部先 `cfgView.setStatus(...)` 更新 DOM，**之后**才 `onStepStatusChange?.(...)` 广播。钩子是对外可观测点，订阅者会在回调里读 DOM；若先广播后更新，订阅者读到的是上一步的旧状态（滞后一步）。R3 的高亮占位框曾踩同一个坑。

**以下为 code-review / 可运行性审查打回后的收口（记录以免复发）**

- **禁止在生产路径嗅探测试夹具**：曾有一版为让测试通过，在 `shell.ts` 里判断 `kernel.listeners` 是否存在来走不同订阅分支（mock 走直接增删集合、真机走 `on/off`）。这造成「单测走 A 路径、真机 WsKernel 走 B 路径」，真机分支从未被任何测试执行——正是 CODEBUDDY.md §4.1 盲区的成因。已整段删除：CFG 状态本就由 `setStepStatus` 单点分发，无需第二个 WS 订阅。
- **DOM 查询不拼接选择器**：按 stepId 找 DOM 一律走「属性精确比对」（`shell.findStepItemEl` 遍历 `[data-step-id]` 比对，`CfgView` 用 `Map<stepId, HTMLElement>`），**不用** `querySelector(\`[data-step-id="${id}"]\`)`。原因：stepId 由脚本自由命名，可能含 `"` `\` `]` 空格等 CSS 特殊字符，拼接后在真实 Chromium 抛 `SyntaxError` 使整页 JS 中断，而 jsdom 下只是静默选空（单测用安全 id 时完全看不见）。
- **点击走 mount 级单一事件委托 + `closest`**：不逐节点绑监听、也不用「仅当 `e.target === e.currentTarget` 才响应」。后者会导致点击节点内部文字（真实用户的落点，此时 `e.target` 是 label 子元素）无反应；而测试里的 `el.click()` 恰好 `target === el`，会把该缺陷完全掩盖。委托同时避免大脚本下累积成百上千个监听器。
- **控制流分发用穷尽性检查守 OCP（三处统一）**：按 `control.kind` 分发的**全部三处**（`buildCfgGraph` 建边、`renderNode` 建 DOM、`nodeLabel` 取文案）统一以 `assertNeverControlKind(kind)` 收尾，**不写运行时兜底**。若 `CONTROL_KINDS` 新增类型而某处未补 `case`，该处**编译期报错**；若写成 `default:` 当顺序组处理，新类型会被静默错渲为顺序流向（图与真实执行不符）。已实测：临时给 `CONTROL_KINDS` 加 `'switch'` → `tsc` 在 `cfg-view.ts` 的 3 处分别报 `Argument of type '"switch"' is not assignable to parameter of type 'never'`。
  - 配套：`CfgNode` 设计为**判别联合**（`CfgLeafNode | CfgGroupNode`，以 `isLeaf` 为判别位）。原先单一形状 `kind: StepType | ControlKind` 迫使每处分发 `as ControlKind` 强转，而**强转会破坏 TS 收窄，使穷尽性守卫静默失效**——守卫写了却不生效比没写更危险。
  - 分发时对 `kind` 取局部变量再 `switch`（而非直接 `switch (node.kind)`）：让收窄落在**值**上，`default` 分支里 `kind` 才是 `never`；若对整个对象取 switch，`default` 里 `node` 变 `never`，反而读不出 `node.kind`。
- **编译期守卫 ≠ 运行时安全（三层防护，缺一不可）**：`never` 穷尽性只拦"开发者新增类型忘了改这里"，拦不住**运行时脏数据**。故按"边界拦截 + 渲染降级"分层：
  1. **导入期硬失败**：`src/script/io.ts` 的 `validateSteps` 递归校验 `control.kind ∈ CONTROL_KINDS`，非法抛 `ScriptError`。
  2. **桥边界硬失败**：`bridge-server.assertRunnableScript` 对 WS 传入脚本做同等校验（`CONTROL_KINDS` 单一真相源，两侧自动跟随）。
  3. **渲染层降级（不抛错）**：`CfgView` 的三处分发点遇未知 kind 时 `console.warn` + 渲染为「未知控制结构」占位节点（`data-cfg-kind="unknown"` + `is-unknown` 虚线样式），子节点照画。
  - **为何渲染层必须降级而非 throw**：上述 1、2 只覆盖"本地文件导入"与"WS 传入"两条路径；**录制直接构造 Script、Agent 经 MCP 构造、R5 版本层还原旧数据**都能绕过它们直达渲染层。若渲染层 throw，异常在 `render()` 同步栈内爆开 → **整页白屏**，等于把"静默错渲"升级成"彻底不可用"，更糟。降级后：问题可见（不伪装成"顺序 sequence"误导用户）、页面可用（不白屏）、硬失败留在数据入口。
  - 若未知 kind 流到执行器，`runNode` 的 switch 会跳过该节点（步骤"看起来通过了"其实没执行）——这也是必须在数据入口拦截的原因。
- **选中态：属性与 class 必须同设**：列表项选中经 `markStepItemSelected` 单一入口同时设 `data-step-selected`（程序/测试可查）与 `is-selected` class（CSS 挂点，用户能看见的那一半）。此前只设属性而 `index.html` 无对应规则 → 真机点 CFG 节点时列表侧零视觉反馈，而只断言属性的测试完全看不出来。**只断言 `data-*` 属性无法证明用户看得见**。
- **`CfgView.update` 自行保留选中项**：重建 DOM 会丢选中态，但"当前选中哪一步"属 `UiShell` 层语义，不应因视图内部重建而丢（否则 `resetRunStatus` 后出现"列表有选中、图上没有"的兄弟视图分叉）。`update` 记住旧 `selectedId` 并在重建后恢复；该步已被删除则自然不恢复。
- **展示文案单一真相源**：新增 `src/ui/step-label.ts` 收敛 `TYPE_LABEL` / `describeLocator` / `describeStepBrief`。此前步骤列表与 CFG 视图各存一份 `TYPE_LABEL`，改一处另一处不跟随，会导致同一步骤在列表与图上显示不一致。
- **运行态类型定义位置**：`StepRunStatus` / `StepProgressEvent` 定义在 `src/types/step.ts`（与 `StepType`/`ControlKind` 同处），`shell.ts` 仅 re-export 保持既有引用可用。原因：`cfg-view` 是与列表**同级**的视图组件，若从 `./shell` 引入类型会形成「子组件反向依赖编排者」，与本节声明的 DIP 约定自相矛盾。

---

### 2.3 模块边界与改动面（实现架构）

`src/session/run-context.ts` 在一次执行中固定操作对象。CDP 适配器在每轮入口核对 Playwright 持有的活动页面集合与已绑定的页面引用。仅有一个已绑定候选时，追加一次有超时的浏览器级 `Target.getTargets`，计入尚无首个响应的窗口。缺少原生列表且使用临时 ID 时，同时读取候选 Page 的原生身份。任一项不可读、超时或者身份不符时禁用默认值。临时会话用完释放。时间和额外空间随上下文、页面和目标数线性增长，步骤内不重复枚举。运行中打开新窗口或另一个客户端切换观察对象均不转移已确定的归属。

录制周期持有 `src/cdp/recording-frames.ts` 的监听集合。已有宿主和新文档按同源父链确定能否采集，宿主和子页各在自己的文档中监听。文档标记只在本轮关联已发布的界面 ID，不传给脚本。文档退出时由内向外将未读事件交给宿主，下次排空合并时间顺序。已移除的 Frame 不再参与轮询，终止时释放预加载和页面监听。异常断开后仅能确认本地资源释放。

设活动目标数为 T，子页到宿主的深度之和为 H，单批事件数为 E。初次挂载按目标建立一次索引。每批排空和排序的时间上界为 O(T + H + E log E)，不含渲染器布局和网络等待。本地空间包括活动目标、在途任务、当轮已识别文档的标记和录制历史，停录后不再持有本轮的文档标记表。

原生模态框的可操作范围由 `src/cdp/modal-scope.ts` 在渲染进程内判定。快照、单对象查询和动作定位共享这一规则。观察期间复用一次计算，动作阶段在悬停、聚焦等能改变界面的环节重新检查。候选先与定位条件对照，再在允许范围消歧。点击和填写锁定真实节点，复用浏览器输入和焦点保护，释放句柄及临时监听。MCP 和工作台沿用已有的启用状态及动作失败结果，无需在稿件中保存弹窗序号。

普通页按需检查焦点及命中位置。层次无法确定时才遍历开放组件根，无法唯一确定顶层时拒绝派发。设可达元素数为 N，候选数为 K，组合树深度为 H，开放根和模态框共 R 个。每轮判定最多遍历一次可达树，同时检查每个候选的所属关系，附加工作量上界为 O(N + KH + RH)，不含浏览器布局与命中成本。范围判定保留 O(R) 个引用，遍历时的临时节点列表峰值为 O(N)，多候选筛选最多使用 O(K) 空间。每个可访问的宿主文档独立判断。自绘遮罩、无法访问的宿主与系统窗口仍需另行判断。

`src/cdp/dom-query.ts` 提供在渲染进程内读取控件自身名称的逻辑。按钮录制、快照和带名称的按钮定位共用这套规则。录制器负责把实际编辑转换为步骤。对原生密码框，渲染进程只保留本轮编辑事实，交给工作台和 MCP 的 `fill` 草稿没有 `params.value`。脚本执行前由 `src/script/validate.ts` 检查所有待执行步骤的必需参数。

| 模块 | 文件 | 职责 | 本次改动 |
|---|---|---|---|
| 步骤类型 | `src/types/step.ts` | CFG 递归字段 + v2 schema | 加法扩展（兼容 v1）；**R3**：`STEP_TYPES`/`CONTROL_KINDS` 改为运行时常量，类型由其反推（单一真相源） |
| 执行器 | `src/executor/executor.ts` | 递归 `runNode` | `runStep` 负责叶子操作。实际执行的叶子与实际求值的条件组上报进度。纯结构组不产生动作进度。支持从指定起点运行。 |
| CLI | `src/cli.ts` | 汇总运行结果 | **R3**：`onStep` 透传给 `runScript`；**R6**：`fromStepId` 透传 |
| CDP 适配层 | `src/cdp/adapter.ts` | 真机控制 | **R3**：`playback(script, onStep?)` 进程内可选进度回调（跨 WS 不传，函数不可序列化）；**R5**：实现 `Pickable`（`startPick(onPick)`/`cancelPick`，注入 `PICK_INJECT` + 轮询 `PICK_DRAIN`，`disconnect` 兜底 `cancelPick`）；**R6**：`playback(script, onStep, fromStepId?)` |
| 脚本 IO | `src/script/io.ts` | schema 校验 + 往返 | 增 v2 常量、children 递归校验；**R4**：递归校验 `control.kind ∈ CONTROL_KINDS`（本地导入路径的边界门槛，与桥边界 `assertRunnableScript` 对等，防未知 kind 静默错渲 / 被执行器跳过） |
| 分支删除 | `src/script/edit.ts`、`src/editor/editor.ts` | 脚本编辑与工作台共用 `removeSubtree` | 保留假枝时用独立 ID 的空顺序组占据真枝位置。生成 ID 时避开已有步骤和配图键，删除子树后仅保留现存步骤的配图。空容器不参加叶步骤的定位检查和补图。 |
| 录制内核 | `src/recorder/recorder.ts` + `inject.ts` | 产出扁平叶子 | 增量推送在桥/UI 层；共享 cssPath/locator 编码；动作录制解析可交互祖先，条件点选保留实际观察 Element，不能混用对象策略 |
| 自定义卡片的发现与点击 | `src/cdp/click-handler.ts`，由快照、录制和回放共用 | 在当前渲染器读取原生点击处理槽，并判断指针位置属于哪项操作 | 录制沿被点击节点的组合祖先找到卡片或独立按钮。回放在所选卡片的可见范围内核对点击位置，找到后只派发一次，避免卡片中央的独立按钮被触发。开放根由宿主路径区分，原生系统窗口和其它执行世界单独核实。 |
| UI 壳 | `src/ui/shell.ts` | 编排 + 增量渲染 + 选中态真相源 | 增量 append + CFG 视图挂载；运行态 Map 不入 Step；选中态经事件委托联动 CFG 与配图，进度经 CfgView.setStatus 更新；点选只回填表单草稿，确定才保存。UI 仅运行全部，失败步滚动可见，不提供从此处运行按钮；导入/连接补拍写内存配图并由根 shots 导出，当前参考图不等于未执行步骤的历史证据 |
| CFG 视图 | `src/ui/cfg-view.ts`（已实现，M3-R4） | 图形化控制流 | 新增组件（SRP）：`buildCfgGraph` 纯函数（图模型，与 DOM 解耦）+ `CfgView` DOM 渲染（只画图与上报点击，DIP 不 import 执行器/内核）；`setStatus` 原地更新避免高频重渲染；坏数据（`children` 含 null）跳过不抛错；**R6**：折叠/缩放平移/运行跟随滚入 + `stepIndex` O(1) 索引替 `findByStepId` 全树遍历 |
| 展示文案 | `src/ui/step-label.ts`（已实现，M3-R4） | Step→人话文案 | 新增（SRP）：`TYPE_LABEL`/`describeLocator`/`describeStepBrief` 单一真相源，步骤列表与 CFG 视图共用，避免两处各存一份而显示不一致 |
| 版本库（数据） | `src/script/version-store.ts`（已实现，M3-R5） | 提交树 + 不可变版本操作 | 新增（纯数据，无 UI/内核依赖）：`createStore/commit/branch/switchTo/cherryPick/tag/getHistory/getBranches/getTags/getCurrentScript/diffScripts` + `isVersionNode` 判定；写操作均返回新 store（不可变），脏数据抛 `VersionStoreError`；`diffScripts` 递归展平比对 |
| 版本面板 | `src/ui/version-panel.ts`（已实现，M3-R5） | Git 式版本操作 UI | 新增组件（SRP）：仅消费 `VersionStore` + 回调上报，mount 级委托 + `closest`，不 import 内核/执行器（DIP）；`UiShell` 持有 store 并编排 |
| WS 桥 | `src/ui/bridge-server.ts` + `ws-kernel.ts` | RPC + 推送 | 加 event/push 消息类型 + `sanitizeArgs` 兜底；**R3**：`playback` 专用分支 + `pushEvent('step-progress')` + `assertRunnableScript` 递归深度校验 + adapter 可注入（DIP，使 WS 线路可测）；**R5**：`startPick`/`cancelPick` RPC + `pick` 事件回推；**R6**：`playback` 取 `args[1]` 作 `fromStepId`（null→undefined 兜底） |
| 页面 | `src/ui/index.html` | 四区→加 cfg/version 区 | CSS 扩展；**R3**：步骤运行态 class + 失败提示 + 待定位高亮样式 |

**依赖方向**（DIP 不变）：`cfg-view` / `version-panel` / `shell` 仅依赖 `UiKernel` 抽象与 `Script`/`Step` 类型，不 import 执行器/playwright。

**影响**：属架构变更（步骤模型 + 执行器 + 桥协议），code-review 角色须核查本小节同步性（CODEBUDDY.md §5.1/§5.2）。

---

## 3 选型对照

### A. 应用控制

|方案|适用|建议|
|---|---|---|
|**CDP + Playwright（connectOverCDP / _electron）**|Electron 渲染 UI|**主选**|
|agent-browser 等 CLI|Agent/Skill 快速集成|可作 Agent 侧辅路|
|Computer Use（截图+键鼠）|原生菜单、系统框、无 CDP|**降级辅路**|
|纯 UIAutomation 坐标|不推荐作主路径|仅兜底|

**端口**：统一可配置，默认 9222；与 HTTP 代理无冲突（本地入站 vs 出站代理）。

**多应用接入**。已启用调试的目标应用可通过授权端口直接连接。需要由项目启动的应用可登记在 `scripts/targets.json`。适配层按 page、frame 和原生 CDP webview 选择通信方式，`dom-query.ts` 提供共用的渲染器快照与元素查询逻辑。快照在各开放 DOM 根中枚举交互对象，使用现有角色和标签语义，以实际对象及可核实的编辑区域报告位置。应用版本和目标类型的实测范围分别记录。

目标枚举先保留已核实的普通页面和原生 CDP 内嵌页，再由 [embedded-frames](../../src/cdp/embedded-frames.ts) 补列可证实属于宿主的同源子文档。两种发现路径共用绑定策略。子文档复用 webview 类型和 PlaywrightFrameTarget。发现时按 Frame 对象识别，操作时复查同源关系，重建后的新 Frame 不接收旧标识的操作。详情见[子页面发现设计](../design/electron-coverage-and-replay.md#540-从主页面发现没有独立端点的同源子页面)。

原生清单不可用时，适配器用弱映射将普通页面的临时标识绑定到 Page 实例。窗口重排保留标识，关闭后同位置的新页面不继承旧身份。每个页面的标识查找平均 O(1)，额外存储随存活的页面数线性增长。

通过工作台连接的 MCP 适配器实现既有 VisualCapable 接口。视口探针按调用转发一次 locateVisual 请求，保留实际定位对象和读取错误。整稿和单项判断都从相应界面读取几何状态，无需第二条调试连接。

补列时遍历 P 个宿主、R 条原生记录、E 条上次记录和 F 个子页面。计入每个子页面的父链深度 d，额外工作量为 O(P + R + E + F + Σd)，全部逐层嵌套时父链检查最坏为 O(F²)。索引和并行探测的额外空间为 O(P + R + E + F)。每个 Frame 同时最多保留一次探测。子页面读取超时后跳过该项，底层请求可能仍在执行。一秒上限只约束对子页面探测结果的等待。

可见性与启用状态分开判定。渲染器在一次语义查询内复用祖先的可见性，尺寸按对象读取。包含投影节点时按插槽与宿主关系查找祖先。页面和 Frame 的角色名称点击沿用浏览器的可访问名称，保存已匹配对象的句柄。配图可记录当前禁用状态，实际点击才等待该对象启用。鼠标移入后重新核对对象和禁用状态，结束时释放句柄。[可见性与点击时序](../design/electron-coverage-and-replay.md#536-同名控件的可见状态)

文本断言通过同一目标的 `eval` 读取整页或指定元素。`rendered-text.ts` 在渲染进程内读取正文，在开放 Shadow DOM 和 slot 中按界面顺序取词。普通元素查询保留控件身份与位置。渲染器明确返回定位未命中时，执行器结束本次观察；仅缺少该读取能力的旧适配器才使用元素查询或交互快照里的正文。

工作台将连接状态、目标选择和活动控件局部更新。目标列表晚到或空闲会话刷新时，当前编辑框保持挂载，输入、焦点和光标由浏览器继续维护。点击确定后才更新 Script。比较共享稿件时单独处理 `shots`，允许同稿更新所选步骤的配图，并保留本轮执行的失败现场。换稿和关闭详情仍走原有草稿生命周期。

目录按 win32、darwin、linux 区分默认安装位置，提供跨平台手动入口 `scripts/launch-target.mjs`。窗口来自外部进程时，授权连接与应用退出权限分开处理。

### B. Agent 与 Skill

|能力|选型建议|
|---|---|
|浏览器/Electron 操作 Skill|基于现有 Electron/browser Skill 裁剪为「测试向 Skill」|
|现场执行|宿主：Claude Code / Cursor / Codex 等 + 自研 MCP|
|导出脚本|Skill 约定轨迹 → 标准步骤 JSON，禁止只留自然语言日志|

### C. MCP Server

**自研 stdio MCP**（`@modelcontextprotocol/sdk`），入口 `npm run mcp` → `src/mcp/main.ts`。在**仓库根**接入，不依赖 git worktree。Codex 项目配置见 `.codex/config.toml`；CodeBuddy 入口见 `.codebuddy/mcp.json`，以打开的仓库根目录作为工作目录。

**本机怎么开**

1. 用 Codex 打开本仓库根目录（克隆下来的项目文件夹本身，不要打开历史工作树目录）。
2. 按[快速开始](../../README.md#-快速开始)选择满足锁定依赖的 Node.js，在仓库根执行 `npm install`。
3. 仓库已带 `.codex/config.toml`，项目需要处于受信任状态才会加载项目配置：

```toml
[mcp_servers.electron-auto-test]
command = "npm"
args = ["--silent", "run", "mcp"]
```

4. 新开/重载项目会话后检查 `electron-auto-test`；本机 CLI 可用 `codex mcp get electron-auto-test` 核对实际配置。项目 Skill 在 `.agents/skills/electron-cdp-test`，Codex 从仓库根及当前目录的父级发现 `.agents/skills/`，不必全局复制。

也可以在仓库根跑 `npm --silent run mcp` 做 stdio 检查（不是网页服务）。npm 从当前项目目录向上找 `package.json`，脚本实际在包根执行；已用仓库根与 `docs/` 子目录验证握手、Tool 枚举和脚本解析。`--silent` 避免 npm 生命周期横幅污染 JSON-RPC stdout。

**给别人用**

对方把仓库克隆到自己电脑上的任意目录 → 用 Codex **打开克隆根目录** → 安装依赖 → 使用同一份 `.codex/config.toml` 与 `.agents/skills/`。不写死本机绝对路径，不为接入 MCP 再建 worktree。

项目仅维护 Codex 配置。原 Cursor MCP、settings、rules、skills 已删除；旧插件开关及权限列表不直接迁移，也不修改全局配置。

stdout 只给 JSON-RPC，诊断打 stderr。

[工具注册表](../../src/mcp/tool-catalog.ts)声明公开 MCP 工具及其参数。MCP 负责校验和分派，真实操作经工作台桥交给同一适配器。允许省略目标的探针兼容 `targetId: null`。要求显式目标的读取和恢复请求在 MCP 与桥上分别校验。

**产物是脚本 JSON**。主路径：`list_targets` / `snapshot` → 把 click/fill/waitUntil 写成步骤 → `script.open` → `actions.execute_steps`。`page.click` / `page.fill` / `page.wait` 是可选单步探针，不是第二条产品线。

MCP 可为一次整稿执行请求 `includeProgress`。工作台桥把选项交给持有该次运行的 `KernelSession`，内核用本次运行 ID 和本次进度表生成回执，经原请求返回。直接注入适配器的 MCP 调用从同一次执行器回调收集进度。步骤 ID 对应最后收到的状态，额外输出量随有进度的不同 ID 数增长。仅申请末态不产生执行轨迹。

`includeTrace` 启用单次运行内的额外记录。MCP 在工作台模式用专用 `playbackTrace` 请求，旧工作台无法识别时不会执行或降级重发。普通请求和详细请求共用内核。执行器在原进度回调中传递已求出的布尔值。工作台和直接执行共用收集逻辑，只取终态，计数随报告过的不同步骤数增长。环形缓冲区按条数和 ID 总长度保留尾部，累计处理时间与事件数成正比。结果按本次运行返回，不向其他客户端持续广播历史，也不修改脚本。

**会话（本机拉起，不要让用户自己敲 cmd）**

- Windows 的 `launch-target` 和手动 CMD 共用目录启动器。`target-process.ts` 隔离安装发现，按配置、安装记录及实际文件区分产品和更名版本。应用名不参与界面识别。`cdp/launch-process.ts` 负责端口、启动和就绪检查。显式启动的桌面应用自行决定初始窗口状态，并尽量保留被遮挡时的绘制。辅助命令保持隐藏。
- `app.discover` 从 MCP 会话直接调用 Windows 只读查询。系统层收集与指定名称关联的安装和实例线索，按进程核对监听表。匹配层按可执行文件与产品信息筛选并去重，输出不含进程命令行。查询本身不启动工作台或被测软件。Agent 从已核准的结果中选择连接或获准的启动路径。
- 目录启动先核实唯一监听进程与 CDP 报告的浏览器 PID。若常驻引导程序把工作交给另一进程，`launcher-handoff.ts` 只接管本次存活句柄的直接子进程，复核创建时间、唯一调试端口和独立配置目录。通过 `app.connect` 的 `appPath` 启动仍要求直接进程归属，断开或换连成功时由适配器请求结束自己启动的子进程。按端口接入只借用连接。
- Windows MCP 会话在应用独立启动后释放事件循环引用，保留显式停止句柄。标准输入结束（EOF）或服务关闭时，`server.ts` 仅调用一次会话清理，`session.ts` 关闭 RPC 并请求停止自建工作台，保留目录启动的应用。手动 CMD 启动的实例不进入 MCP 的启动记录。
- `target.stop` 用端口索引会话内的 `OwnedTarget`，按记录对象合并并发请求。发送 `Browser.close` 的同一条 WebSocket 须先核实浏览器身份。直接启动可在宽限期后用原句柄请求终止。经引导程序接管的主进程须按创建时间复核并确认退出，再清理原引导程序。不按查得的 PID 强制终止进程。仅在停止成功且记录仍相同时删除，防止旧请求移除复用端口的新实例。详见[启动与退出时序](../design/electron-coverage-and-replay.md#566-桌面软件更新后的安装与启动)。
- 其它平台从 `scripts/targets.json` 读取对应的平台配置，调用跨平台脚本启动并使用实际端口。
- `workbench.start` / `workbench.stop`：等价 `npm run ui`，返回打印出来的 URL（占用时可能不是 5173）。已在听则复用、stop 不杀外部实例。
- `script.open`：把 Script JSON 推进**当前工作台会话**（桥 `loadScript` + WS RPC `load-script`）。`script.import`（文件解析）与工作台「导入」按钮仍保留。

**观察 + 会话 + 回放**

- `app.connect` / `app.disconnect` / `app.list_targets`
- `app.restore_window` 经 `WorkbenchAdapter` 转发单个 `restoreWindow` 请求。工作台先检查空闲，适配器持有 `restoring` 互斥状态。`native-window.ts` 核对本地浏览器 PID 和端口归属，固定唯一可见顶层窗口句柄，再复查唯一普通页面及同一 CDP 目标。仅按请求还原或最大化，限时核实窗口状态并再次核对页面，最终释放互斥状态。无键鼠派发、脚本写入或自动重试。
- `page.snapshot`（可选 `targetId`，默认当前目标）
- `page.read_options` 通过 `readOptions` 读取唯一原生单选框，分页与写入规则见本文开头。
- 适配器按能力解释 `exists`、`visible`。真实 DOM 返回空值或含可见状态的节点，查询损坏时停止。旧式适配器保留语义快照判断。工作台经一次 `query` 把条件交给持有适配器的内核。精确名称或正文要在结构范围内核对。XPath 需要遍历候选并与其它线索求交，附加空间随 XPath 和 CSS 候选数增长。
- `page.read_text` 将必填 `targetId` 和可选 `locator` 合成一次 `readText` 请求。工作台直接绑定本次读取的渲染目标，不改共享选择。复用定位与渲染文本提取，在渲染端按码点限长。旧工作台缺少能力时明确报错。定位失败按值返回错误说明，防止内嵌页保留异常对象。一次同步查询内复用祖先检查和子树投影。普通正文按节点和输出长度遍历，多个包含关系的候选仍需分别拼接文字，开销与候选子树大小和文本长度之和相关。输出上限仅约束跨进程传输。
- 等待和断言与正文读取共用可见性检查、区域定位和草稿过滤。执行预检与只读请求共用定位字段规则。脚本的 `textContains` 和旧式文本等待在渲染端检查完整文字，匹配结果或有限的失败摘要跨进程返回。只在明确检查独立富文本编辑宿主时读取该处输入，失败不返回草稿。单轮无匹配时才诊断复合定位冲突，按给定线索求可见候选交集，忽略暂缺的线索。线索种类有固定上限，候选集额外占用的空间与页面元素数成正比。读失败不能当作条件为假。
- `page.screenshot`
- `script.import` / `script.export` / `script.open`
- `actions.execute_steps`（内核 `runCli`）

**可选单步探针**（与脚本步骤同一套原子）

- `page.click` / `page.fill` / `page.wait` / `page.waitUntil`
- `assert.run`
- `record.start` / `record.stop` / `record.get_steps`

**嵌套页面**：先 `app.list_targets`，再 `page.snapshot({ targetId })`，把该 id 写进脚本步骤的 `target` 字段。`targetId` 是 Tool 入参，**不是** Script schema 新字段；步骤里已有的 `target` 执行器照旧遵守。

**本期未封装**：`script.update_step`（改步仍走工作台或导出后再 `script.open`）。`agent.suggest_steps` / 视觉断言专用 Tool / 脚本版本库见 `docs/requirements/requirements.md`「以后的插件 / 非本轮」，不要当成当前 MCP 缺口清单里的下一刀功能。

**snapshot 与条件读取分工（通用，无 App CSS）**：快照用于 Agent 观察交互结构，节点文本可截断；`textContains` 经生产 DOM 查询读取指定元素或真实页面文本，不能把快照的 text/name/role 拼接当作条件真值。换靶机先跑 Skill `target-preflight`；普通文本缺失应检查查询能力与目标，不写某一款聊天 UI 的 class。

填写步骤沿已有目标绑定进入适配层。普通窗口和同源 Frame 共用 Playwright 定位，Frame 内的输入使用该 Frame 的元素。原生内嵌页将完整定位器交给选定渲染器，复用快照的对象识别，再在该对象执行编辑与读回。应用取消输入、立即改写结果和回执丢失分别保留原有失败语义。[内嵌页输入设计](../design/m2-webview-cdp.md)

### D. 步骤模型（概念）

每步由 id、type、source 标识，按需带定位、参数、后置条件、分组和说明。字段契约见[统一步骤模型](../design/design.md)。

文件选择遵循执行宿主的目录配置。浏览器与 MCP 共享的 `script/validate.ts` 只校验引用格式。持有 CDP 连接的 Node 进程在 `executor/script-files.ts` 中解析真实目录和链接、逐一试读、关闭句柄，按步骤 ID 保存本轮文件路径。只对不同引用做文件系统检查。绝对路径不进入 Script、进度或工作台 RPC。`cdp/native-file.ts` 在页面或 Frame 上固定一个真实输入节点，原生内嵌页复用同一定位条件并在 WebSocket 会话释放对象组。读取回执失败时不得再选一次。文件内容和业务效果由后续条件核对。

### E. 版本更新触发

|组件|选型|
|---|---|
|文件/版本监听|Python watchdog / Node chokidar；版本号可读 exe 或应用自有 version 文件|
|防抖与「更新完成」|延迟确认 + 进程状态 + 可选「连续 N 秒版本不变」|
|触发 Agent|调用宿主 API/CLI 创建任务（传入任务模板 ID、新版本号、连接参数）；或向队列投递任务由 Worker 拉起 Agent|
|触发脚本|直接调 MCP actions.execute_steps 或本地执行器 CLI|

**结论**：更新触发 Agent **可行**，关键是产品上提供「Agent 任务模板」与「脚本」两种可绑定对象，触发器只发事件。

### F. 录制与润色 UI

|阶段|建议|
|---|---|
|MVP|独立控制台：步骤列表编辑 + CDP 高亮元素；不强制应用内重蒙版|
|增强|透明叠加层显示序号；点选步骤定位|
|数据|全程步骤 JSON，导入导出与 MCP 一致|

**录制实现要点（M3，适配器层）**
- `PlaywrightCdpAdapter` 实现 `Recordable`：`startRecording` 向**全部已枚举 target**（主 page + 每个 webview）注入交互监听（`RECORD_INJECT`，累积于各 target 的 `window.__recBuf`），并开启浏览器级 CDP 监听 `Target.targetCreated`。
- **动态 webview 自动覆盖**：录制中途应用若动态新增 webview，浏览器广播 `Target.targetCreated` → 适配器重新枚举（`refreshTargets`）并将录制监听器注入新 target，新 target 的交互同样被录到（事件按 `target` 标注来源）。`startRecording` 先排空上一轮残留缓冲，避免跨会话串扰；`injectedTargets` 守卫保证不重复注入。
- 层级约束：部分 Electron 构建的浏览器级 target 不支持 `Target.createTarget`（"Not supported"），即测试/外部进程无法凭空铸造新 target；动态新增只能由应用自身运行时触发，走同一套 refresh+inject 路径。
- 该能力已由 `test/integration-dynamic-webview.test.ts`（LIVE 门控，真机验证监听激活 + 注入覆盖全部已枚举 target）覆盖。

**嵌入式点选实现要点（M3-R5，适配器层，spec §2.3）**
- 连接状态可用时，工作台桥在向内核派发捕获前检查连接。适配器在持有活动租约之前再次检查。录制在页面中复用委托监听，停录时断开根节点观察器并停止输入轮询。工作台对同一平铺脚本的追加和末尾输入合并复用现有卡片，结构复杂时走完整布局。
- 内嵌页连接层区分请求未发出与发出后未收到响应。只有实际写操作的回执丢失或部分点击才升级为动作未确认，执行器与共享会话沿用原有失败阶段和结果类型。正式 eval 步骤按可能写入处理，断言的只读求值、定位和点击前明确拒绝保留具体原因。文件选择沿用单独的文件派发与回执检查。
- `PlaywrightCdpAdapter` 实现 `Pickable`：`startPick(onPick)` 向已枚举的各个 target 注入 DOM 点选监听（`PICK_INJECT`），合法命中后编码实际观察 Element 的 locator 写入 `window.__pickResult`，适配器轮询 `PICK_DRAIN` 取回，经 `onPick` 回调上抛；`cancelPick` 注入 `PICK_STOP` 解绑。与录制仅共享编码，不提升观察对象为交互祖先。一次性命中即停，与录制会话通过 UI 和内核租约互斥。
- 跨 WS 边界：命中 locator 经 JSON 后 null 字段不丢，`sanitizePickLocator` 把 null 还原 undefined，避免下游 `loc.name ?? ''` 兜底失效（§4.1）。
- ISP：`Pickable` 为可选能力，旧内核不实现时 UI 侧「在软件中点选」按钮禁用（`kernel.startPick` 缺省即禁用），不崩溃。waitUntil/assert 的 `assertion.locator` 与选择组(if)的 `control.condition.locator` 三处共用一套点选子模式。

### G. 覆盖性与可靠性（回应两大顾虑）

|顾虑|产品+技术对策|
|---|---|
|能否识别全部可交互能力|UC-02/11：从同一脚本派生功能视图，记录已观察、已写入、已执行的不同证据及未探索前沿；有限快照不证明全软件功能穷尽，结构读取/覆盖契约缺口仍须补齐|
|更新后如何让 Agent 跑|UC-03/09：结合旧序列和新观察增量维护，再回归稳定功能；UC-04 的自动版本事件调度是后续增强，不是该流程前置|
|可靠性未验证|Agent 生成/维护须交付真实可执行 Script，MCP 与工作台同稿同内核并核对终态和副作用；人工修正/录制是补充，不用旧通过状态替代新稿验收|

### H. 存储与报告

- 脚本文件及必要运行证据；Git 式脚本版本库仍属后续插件，不是当前高频增量维护的前置
- 运行记录：日志、逐步截图、失败快照
- 运行期间按叶步骤更新配图。新图缺失时，已执行步的旧图从本次共享稿和工作台导出撤下，未运行步骤保留原图。失败画面和原因归属于该次运行结果。
- 步骤图、失败现场和截图断言都基于请求所选界面的像素。原生内嵌页走自己的 CDP 会话，同源 Frame 通过核对可见范围后截取宿主图中的对应区域。宿主可能显示内嵌页的临时高亮，同一适配器按次序完成画框、拍摄及清理。[截图设计](../design/m2-webview-cdp.md#35-步骤配图和失败现场)
- **截图落盘**：`CdpAdapter.screenshot` 支持 `savePath` 选项，截图字节直接写入磁盘（目录递归创建），用例以 `existsSync(savePath)` 校验产物真实存在，可被人工打开查看。报告（`./reports/*.md`）汇总步骤与实际结果，与 `fixtures/*-expected.md` 预期契约对照。
- （P2）成功基准快照用于 Diff

---

## 4 推荐实施路线

下表保留历史阶段名称；勾选表示曾有对应代码，不代表当前需求验收。当前投入顺序按需求 S1/S2/S3 高频主线，S4 人工录制低频增强。M5 名称不把 Agent 自己生成/维护 Script 延后到专用服务实现以后；M6 自动调度后续可选。

|阶段|交付|验证问题|
|---|---|---|
|**M1** ✅|CDP 连接 + 步骤执行器 + 断言 + 脚本导入导出 + 简易编辑|脚本能否稳定控目标 App|
|**M2**|可视化能力层及真实 Electron 接入|按受测应用、版本和内嵌界面的实际证据核实定位、截图和回放|
|**M3** ✅|Electron Flow Studio：CFG、录制回放、导入导出、运行全部、节点旁详情、步骤 `target`|脚本能否在中台闭环并被目标软件执行|
|**M4** ✅ 第一刀|仓库根 stdio MCP（`npm run mcp`）包装同一内核 + Skill 工作流。未做 `script.update_step` / 多标签 runId / 手动选连接 UI。视觉断言与脚本版本库见需求「以后的插件」|脚本能力能否经 MCP 对外暴露|
|**M5（当前高频主线的能力补齐）**|Agent 经现有 MCP 分析功能、生成并增量维护 Script；补齐可复用性、观察及覆盖证据缺口|真实功能序列能否由 Agent 生成、执行和维护，未知范围是否明确|
|**M6**|版本更新检测 + 更新触发 Agent 任务|版本更新后能否自动驱动脚本维护|

---

## 5 风险清单（产品需知情）

1. 正式安装包关闭 remote debugging → 需测试通道或启动参数策略。
2. 多窗口及内嵌页面可能出现同名控件。Agent 负责确认操作对象，必要时在对应步骤保留来源。用户按业务步骤理解和编辑脚本。功能覆盖按已执行的用户任务、结果以及待查入口核对。
3. Agent 任务触发依赖宿主（CLI/API）能力与配额，需在方案里写清集成方式。
4. 网页和 Electron 的状态提示可能只有纯文本。`textContains` 须能观察普通正文，定位到具体元素时禁止用无关区域的文字证明结果。
