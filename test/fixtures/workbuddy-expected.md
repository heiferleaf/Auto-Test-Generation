# WorkBuddy 集成测试预期结果

`test/integration-workbuddy.test.ts` 使用普通 MCP SDK 客户端，通过标准输入输出调用仓库中的 MCP 服务。未开启 `WORKBUDDY_LIVE` 时运行离线的端口、主界面识别和维护稿选组用例。

## 定时任务搜索、清除和恢复

默认验收 Windows 上 WorkBuddy 5.11.3 的定时任务搜索流程。让已启用调试端口的 WorkBuddy 显示中文“新建任务”页。这个样例需要当前账户的定时任务结果区有可见的“已暂停”分组，以便验证清除筛选后原列表恢复。默认连接 9233，启动器返回其他端口时将 `CDP_PORT` 设为实际值。PowerShell 示例

```powershell
# 若本次实际端口为 9234，先执行 $env:CDP_PORT = '9234'
$env:WORKBUDDY_LIVE = '1'
npm test -- test/integration-workbuddy.test.ts
```

- MCP 客户端新建独立工作台，连接指定端口。目标列表须有唯一主页面，标题可以是“WorkBuddy”或带空格后缀的标题，例如“WorkBuddy 资料库”。该页面快照须显示品牌版本链接、“新建任务”和“创作文档”。搜索用例还须在起点看到“定时任务”页签。识别失败时测试在点击前报错。
- 从该主页面取得 PNG，解码后至少有两种可见像素颜色，磁盘上的文件内容须与 MCP 返回的图像一致。每次截图写入独立的 `test/reports/workbuddy-main-*.png`。
- 测试通过 `script.import` 导入[当前 WorkBuddy 业务稿](../../examples/workbuddy.script.json)，取其中的 `search-scheduled-tasks` 组，使用 `script.open` 和 `actions.execute_steps` 回放这一整组。进入定时任务后，结果区须显示“已暂停”。前置检查失败时，报告列出所需分组、实际失败步骤 `require-schedule-list` 和 MCP 返回的错误。整稿的其它业务组、起点和实机结果见[交付审查](../../docs/audit/2026-11-21-open-requirements.md)。
- 输入脚本中的测试词后，结果区应提示“没有匹配的定时任务”。清除查询后，“已暂停”分组应重新出现。返回新建任务后，独立快照应显示“创作文档”，定时任务区已关闭。

旧命令设置的 `WORKBUDDY_SCHEDULED_FIXTURE=1` 仍可照用。运行上述默认业务仅需开启 `WORKBUDDY_LIVE`。

## 可选的“更多操作”菜单交互

当验收范围包含展开和收起菜单时，追加 `$env:WORKBUDDY_MENU_INTERACTION = '1'` 后运行上述命令。样本从菜单已收起、可见“更多操作”按钮的新建任务页开始。覆盖的操作是展开和收起，菜单项文字用于验证所打开的菜单。

- 经 `script.import`、`script.open`、`actions.execute_steps` 回放完整的“更多操作”脚本。在新建任务页展开菜单可见“添加文件、模式、专家、技能、连接器”，收起后仍在新建任务页。
- 再次用 MCP 在该主页面上打开菜单，独立快照应显示这五项。这时从头执行同一份脚本应在 `menu-initially-absent` 等待条件超时，结果 JSON 给出 `ok: false`、步骤 ID 和条件错误。MCP 工具错误或传输错误应使该用例失败。
- 首次整稿回放或后续反例结束后，核对原窗口。如果仍显示本组菜单项，先确认存在唯一可见、含“添加文件”子项的菜单容器，再从收起步骤执行一次，并核对五项全部消失。菜单即使少了“技能”也能按已确认的容器收起。容器缺失或身份有歧义时保留现场和原始错误，同时报告恢复失败。

## 旧版内嵌编辑器

单独使用有嵌入式对话编辑器的 WorkBuddy 实例，设置其实际 `CDP_PORT`、`WORKBUDDY_LIVE=1` 和 `WORKBUDDY_EMBEDDED_EDITOR=1`，运行同一命令。测试只读枚举 webview 并检查其快照中是否有可见 textbox。显式指定该夹具却缺少 webview 或 textbox 时应报告失败。默认的 5.11.3 主页面验收跳过此项，无 webview 的结果不能用作内嵌编辑器的覆盖证据。

测试只连接已运行的目标，结束时关闭本次创建的工作台和 SDK 客户端。上述流程均无须提交任务、运行定时任务或修改账户设置。
