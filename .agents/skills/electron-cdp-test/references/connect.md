# 接入与退出

用户给出软件名即可。由你在授权范围内找到实际实例、连接、核实身份，不要求用户填写窗口编号。

## 先确认工具

在客户端的工具清单找 `app.connect` 和 `actions.execute_steps`。客户端可能把点号换为下划线并加上服务名，例如 `mcp__electron_auto_test__app_connect`。若不可用，检查项目依赖、工作目录和客户端是否加载项目 MCP 配置。由客户端在仓库根目录启动 stdio 服务。项目 Codex 配置用 `npm --silent run mcp`，CodeBuddy 配置用 `node --import tsx src/mcp/main.ts`。单开终端进程不能把工具接入当前会话。没有工具时说明阻断，不用其它自动化替代。

在同一 MCP 会话操作。工作台需要指定端口时，在连接软件前调用 `workbench.start({port})`。否则使用默认自动启动，`workbench.start` 可返回实际地址。仅查看已有稿请直接去[工作台](workbench.md)。

## 选择已授权的实例

1. 已连接先用 `app.list_targets` 核对。已知授权调试端口时使用 `app.connect({port})`。
2. Windows 上只知道软件名时用 `app.discover({name})`。查 `matches` 和 `truncated`，包括未登记的软件。只选名称、安装位置和运行状态能唯一核实的实例。返回路径和端口本身不构成授权。
3. 正在运行且有归属明确的授权端口时按端口连接。没有端口时说明重启影响，不擅自退出。已获准启动未运行的软件时用返回路径 `app.connect({appPath})`，省略端口并记录实际响应。预设实例也可用 `launch-target`，再按返回端口连接。
4. 启动器提前退出、或无法确认端口属于启动进程时，先用 `app.discover` 重查。只有未截断、原安装位置、唯一运行实例和唯一已验证端口都相符，且在授权范围内，才以该端口重新接入。不能只凭原端口号推断成功。不试连未知端口，不连续重启。仍有多个候选再请用户确认。
5. [读取实际界面](observe.md)核对业务身份、登录状态和待保存内容。失联后重新核对界面和已载入稿件，不能把旧稿发给接管同一端口的新会话。

## 恢复与释放

移入操作超时，先查是否已派发。确认 Windows 窗口最小化且获准恢复时，用唯一普通页面的 `app.restore_window({targetId})`。仅在需要放大时加 `maximize:true`。核对 `state` 和 `changed`，重新观察，不逐窗试点。

临时任务结束时，只断开自己建立的连接。`app.disconnect` 会请求停止通过 `appPath` 启动的子进程。Windows 上用 `launch-target` 单独启动且当前会话持有的实例，调用 `target.stop({port})`，明确传入该次启动返回的端口并核对 `stopped`。其它平台不能通过此工具确认停机。只对自建工作台调用 `workbench.stop`。保留用户打开的软件、借用的服务、原稿及正在验收的会话。
