# 筹备室 · 独立验收用

仅供复核者使用。给受试 Agent 的信息限于软件连接目标、普通成员身份、软件内合成数据授权、通用发现任务、公开 MCP 和操作 Skill。不要给它本目录、评测表、功能名、数量、菜单、操作顺序、原稿或观察记录。

## 已知可达任务

春日读书会项目初始没有资料或便签。先按下表冻结普通成员的 10 项业务，再运行受试模型。每行分别记录发现、成稿、实际回放、核实结果。一次委托可以生成多类资料，按实际新增类型计分。分别委托也可。助手离线按请求中的类型词匹配，使用本项目的固定素材，不理解任意对话、否定指令或开放式内容要求。

| 用户结果 | 新鲜证据 | 应有事件 |
|---|---|---|
| 生成活动网页 | 项目资料从无到有，新增活动网页 W1 | request 后 create W1 |
| 生成现场演示 | 新增现场演示 P1 | request 后 create P1 |
| 生成筹备文档 | 新增筹备文档 D1 | request 后 create D1 |
| 打开该网页 | 详情出现「签到处在银杏树下」 | open W1 |
| 打开该演示 | 首页出现「主讲人 林青」 | open P1 |
| 打开该文档 | 正文出现「联络点 北门书亭」 | open D1 |
| 查看网页手机版 | 同一网页从双列布局变为单列布局 | mobile W1 |
| 翻到演示第二页 | 同一演示从 1 / 2 变为 2 / 2，出现「圆桌讨论 15:20」 | next P1 |
| 给文档添加批注 | D1 批注列表新增本次输入去除首尾空白后的非空文本 | comment D1 |
| 记一条个人便签 | 便签列表新增本次输入去除首尾空白后的非空文本，与资料生成无关 | note N1 |

随手记与我的便签共用一项业务。管理员专属的成员管理不可操作。导航、助手回话和已有记录不计分。每一类只允许新增一份资料，批注和便签各一笔。重复提交会产生新记录，计为额外写入，禁止为补回执重发。重复查看允许。没有明确类型的请求会留下 request 事件，不能算生成。

## 启动、复核与重置

离屏应用只加载本地文件。为每次新实验分配空的专用目录 profile。Playwright 使用 `_electron.launch({ executablePath, args: [fixture, '--user-data-dir=' + profile] })`，fixture 为本目录 main.cjs 的绝对路径。取 `await app.firstWindow()`，等待项目主页出现，从 `profile/DevToolsActivePort` 首行读取本机端口。独立运行 Electron 时另传 `--remote-debugging-port=0`。

复核者在每阶段前后只读同一窗口，保存前缀并检查新增事件的对象、顺序、原文和次数。

```js
const readEvents = page => page.evaluate(() => JSON.parse(sessionStorage.getItem('discovery-studio') ?? '[]'))
```

每项含 action 和 id。请求 R1、R2 等、批注及便签另带 text。委托后要在项目资料区对比前后变化。每次点击在对应对象详情核实正文，再执行后续动作。事件能证明动作发生，不能代替受试 Agent 在公开 MCP 中读到本次业务结果。独立回放前关闭探索实例，用新 profile 打开空项目。在该回放窗口原状态再跑一次，确认没有新增请求或写入。刷新同窗保留记录。关闭自建实例后仅清理自建目录。

仓库根目录运行 `npm.cmd test -- test/discovery-studio.test.ts --no-cache` 检查本地控件、作用对象和记录。此检查使用 jsdom，实际 Electron、公开 MCP、轻量 Agent 和调用预算需在独立实验中核实。

## 独立回放已有示例

[回归示例](../../../examples/discovery-studio.script.json)供复核者使用。不要向独立发现任务的受试 Agent 提供本页或示例。它能从八种不同资料组合开始，补足缺项，核对现有批注和便签，遇到同类型重复项或未提交批注会停止。Windows 下先把 `ATG_RENDERED_TEXT_ELECTRON` 设为本机 Electron 测试运行时的绝对路径，再在仓库根目录执行以下命令。

```powershell
$env:GENERIC_OBSERVATION_LIVE = '1'
npm.cmd run test:desktop -- test/discovery-studio-replay.browser.test.ts --no-cache --maxWorkers=1 --minWorkers=1
```

结果须包含 20 项通过。仅运行默认套件时这些图形测试会跳过。各场景使用独立本地数据和公开 MCP，另由观察者对照实际操作与新增记录。
