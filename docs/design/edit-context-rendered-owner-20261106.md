# 可见编辑器与零宽 EditContext 输入宿主

## 来自真实功能序列的反例

独立 Agent 经当前 MCP 在隔离 VS Code 1.145.0 中完成欢迎引导、Manage→Settings，再把搜索动作持久为 `explore-05-search-fill.json` 并 open/execute。实际失败为 `FILL: 未找到可填充元素`，不能据此把设置检索当已通过。

原生只读诊断排除了 XPath 没命中：`//*[@role='dialog']//*[@role='textbox']` 实际命中一个 DIV，具有原生 EditContext、当前焦点归该节点、CSS 可见且未 aria-hidden，但宽0/高20；其祖先 role=code 是宽821/高20的真实可见编辑区域。旁边另有 aria-hidden textarea，不是可随意替代的输入。Chat 的通用 textbox 也不能作为备用目标。证据在独立验收树 `test/reports/agent-mcp-preflight-20261106/workflow-real-vscode-20261106/run-3/readonly-search-xpath-diagnosis.json`，全部诊断只读，没有借 eval 输入或调用私有命令。

## 冻结的需求与时序

用户需要填充软件里实际可见的编辑器；输入宿主的几何宽度不必等于可见编辑区域。不能仅凭“0宽”拒绝实际输入，也不能因此把任意隐藏节点或另一个编辑器当作目标。

1. 继续按步骤 locator 精确解析、去重实际编辑宿主，保持多目标歧义在派发前拒绝。
2. 对原生 input/textarea/contenteditable 的现有规则保持不变。针对具有实际 EditContext 的宿主，正常可见宿主仍走原路径；零宽宿主只有在同一局部编辑结构内存在可信、可见的编辑 owner 时才可接纳。
3. 本批有证据的 owner 是宿主祖先 role=code；必须与命中的实际 EditContext 属于这条明确祖先链，不全局扫描/评分/按名称或坐标猜另一输入框，不从隐藏 textarea 跳到无关 Chat。owner 本身有真实尺寸及可见样式，祖先/宿主的 aria-hidden、inert、隐藏、禁用或只读语义不能被外层可见容器掩盖。找不到可信 owner 保持明确失败。
4. 一次选定目标后只对该编辑器执行替换/清空；实际软件中的逻辑内容及结果必须正确。程序调用 EditContext.updateSelection 不能被当作已选中应用自身模型的证明，EditContext 内部缓冲也不能未经验证就等同整个编辑器内容。原生输入、应用文本/选择状态和只读确认的具体时序须由原生受控反例及真实软件结果证明；不为取得确认再次派发动作，也不写缓冲伪造读回。派发后错误直接上报，不换候选或重发。
5. 运行 Script 的 fill JSON 与公共接口不变；owner 信息仅为适配器内部解析，不写入 Step/Script，不新增应用私有 selector 或新 StepType。

## 测试先行与完成条件

- 独立测试作者先保留真实失败稿及源 SHA，并构造真实浏览器原生 EditContext 的零宽宿主/可见 role=code owner 反例。非空替换、清空、实际 textupdate 与结果区分别核对，不能给 fill 返回理想成功。
- 负例覆盖隐藏或无可信 owner、只读/禁用结构、两个匹配编辑器；不向 Chat 或任意备用框写入，副作用次数为0。保持原来可见 EditContext、普通输入和 Shadow 输入的既有反例。
- 实施只在独立 worktree 的 fill 宿主解析层改动。renderer 回调必须在实际 node --import tsx 路径自包含，不能引用转译辅助函数。
- 独立 review 检查 DOM 局部归属、唯一性、序列化、单次派发与资源/复杂度。主代理完整回归后，独立 Agent 使用同一实际 VS Code 设置检索序列复验“搜索结果变化→清空恢复→完整重跑”，截图、脚本和真实终态一并交付。
- 本项不关闭一般定位基数、AX完整性、任意框架 owner、跨重启 target 或全功能扫描缺口。若实际 readonly 事实反驳方案，先修设计并由独立测试复核，不按当前实现倒推预期。

## 真实软件复验推翻的输入假设（2026-11-06）

候选 `778abdc` 已通过独立26项原生浏览器反例、独立源码审查、整合800项默认回归和类型检查；这些证据只证明所列场景。真实 VS Code 设置搜索随后产生新的失败，不能将上述结果写成该功能已验收。

- 同一唯一宿主从空串填入 `font size` 一次，软件可见查询为单份，真实设置结果过滤为24项；原生 EC 读回为双份，工具返回结果未确认。独立代理保留同一宿主、owner和EC引用作有界只读采样，双份缓冲持续存在，不据此直接判断只是短暂同步或放宽成功条件。
- 后续仅执行一次明确恢复步骤 `fill ''`，实际可见查询变成 `font siz`，没有清空；EC为 `font sizfont size`。这已证明原先“程序选取EC缓冲→Backspace”不能保证应用模型选中，不能仅修改读回规则使工具成功。后续步骤未执行，没有自动重发。
- 原26项夹具主要直接根据原生EC文本更新展示；新反例须独立覆盖应用维护文本模型、选择状态及模型→EC同步的真实浏览器行为，并以实际可见内容和结果恢复作预期。原测试、首红及本次实际失败均保留，新增测试另行冻结。

原始 MCP 返回、输入稿、只读诊断、截图与资源收尾由独立验收树 `test/reports/vscode-settings-search-runtime-20261106/` 保存；正式报告未完成前不登记为通过。内部操作时序待独立反例证明后再实施，不新增 Script 或 MCP 字段。

正式原红及最小证据已归档至 `docs/audit/evidence/vscode-settings-search-runtime-20261106/`，完整153项产物按独立SHA清单保存在集成树报告目录。技术参照为 [EditContext API规范](https://www.w3.org/TR/edit-context/) 的内部文本、updateSelection和文本更新事件定义；应用模型与内部状态的对应关系必须另由实际行为证明。

## 原生操作控制组进一步修正证据解释

随后独立代理用两个全新VSCode实例比较正常逐字符键入和一次原生insertText，不调用fill或EC更新API。两者都真实完成搜索，并在一次原生全选/Backspace后清空查询、恢复结果；EC仍分别保留倒序尾部或原词。可信事件、精确脚本、原图、全部进程退出和源SHA见 `docs/audit/evidence/vscode-native-text-primitives-20261106/`。因此不能将“EC不等于可见内容/清空后非空”本身登记为适配器造成的错误，更不能据此强写交换缓存。原fill仍因错误内容判据中断、原清空仍未正确作用应用选择，这两个真实失败继续保留。

新的职责与原生选取时序见 `edit-context-native-selection-20261106.md`。候选 `73a43c8` 已实现并整合，通过独立50项原生复验和同 SHA 源码审查；原业务断言保留，计数 helper 仅由独立作者修正全选准备与文本派发的分类并封存历史。集成后完整默认回归 800 passed / 171 skipped、类型检查退出0；真实 VS Code 设置搜索、非空替换、清空恢复及关闭复原的18步同稿两轮均已通过，正式证据在 `docs/audit/evidence/vscode-settings-search-runtime-v2-20261106/`，限显式当前main和同活动会话。动作完成与Script真实功能条件分别核验；零宽宿主视觉高亮仍不可用、录制及其它软件差异未完整验证，A43继续部分修复。
