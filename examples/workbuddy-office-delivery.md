# 在 WorkBuddy 生成月报并检查 Word 和 PPT 的分享菜单

[示例脚本](./workbuddy-office-delivery.script.json)使用一组虚构数据创建一次任务。工作台分组显示提交、等待交付、打开 Word、打开 PPT。每次打开预览后，脚本检查该文件的分享菜单里有“发送链接”“发送文件到微信”“发送文件到企业微信”，随后关闭菜单。

## 首次执行

1. 使用项目 MCP 的 `workbench.start` 启动工作台，`app.connect` 连接已授权的调试端口。通过 `app.list_targets` 列出当前页面，用 `page.snapshot({targetId})` 确认 WorkBuddy 主界面。打开一条空白新任务，选择 Hy4 flash。实机样本使用 WorkBuddy 5.11.3。
2. 为本次合成数据分配唯一的 `CASE_ID`，例如 `WB-OFC-20261202-A01`，仅使用英文字母、数字和短横线。创建独立空目录，将其完整路径作为 `OUTPUT_DIR`。用上一步核实的目标 ID 作为 `HOST_TARGET_ID`。这三项是示例模板中的占位符，由 Agent 绑定。工作台执行绑定后的标准 Script。
3. 在读取模板时替换 JSON 字符串值，保存该次绑定稿。下面的例子接收调用方提供的模板文本和三个绑定值，可保留 Windows 路径中的反斜杠。

```js
const bindings = { CASE_ID: caseId, OUTPUT_DIR: outputDir, HOST_TARGET_ID: targetId };
const script = JSON.parse(templateText, (_key, value) =>
  typeof value === 'string'
    ? value.replace(/\{\{(CASE_ID|OUTPUT_DIR|HOST_TARGET_ID)\}\}/g, (_match, key) => bindings[key])
    : value
);
```

4. 用 `script.open({script})` 在工作台查看稿件，再用 `actions.execute_steps({script, includeProgress: true})` 执行同一稿。等待的是本次任务的具名交付卡。合成任务刚写出本地文件时，演示文稿仍可能继续增加页面。首个交付卡最多等候 12 分钟，工作台回放时限为 900 秒。直接使用 MCP SDK 时，可在 `client.callTool` 的第三个参数传入 `{ timeout: 930000 }`，给最终结果留出返回时间。

## 等待超时后继续

回到原会话，用 `page.snapshot` 查找本次代号和两个具名产物。若原回放仍在运行，等它结束。确认原任务已提交且当前界面仍在该任务后，用同一份绑定稿和以下起点继续。重启 WorkBuddy 后先重新核实主界面目标并更新原绑定稿的 `target`。

```js
actions.execute_steps({ script, fromStepId: 'wait-delivery-files', includeProgress: true })
```

在 802 CSS 像素宽的 WorkBuddy 窗口中，右侧文件预览可能盖住会话里的“查看所有产物”。实测该按钮仍会出现在快照中，点击却受遮挡。遇到这种布局时先最大化测试窗口。WorkBuddy 重启后，用两张含本次代号的交付卡确认会话归属，重新绑定对应页面。

## 再查资料库或分享

[后续操作模板](./workbuddy-personal-library-and-link.script.json)含几项独立任务。先选择本次获准执行的一组，绑定变量，再将选出的稿件交给 `script.import`、`script.open` 与 `actions.execute_steps`。原任务的标题填入 `TASK_TITLE`。没有新建任务的授权时，不运行生成组。仅需查找文件时，可以直接使用下例。

```js
const template = JSON.parse(templateText, (_key, value) =>
  typeof value === 'string'
    ? value.replace(/\{\{(CASE_ID|HOST_TARGET_ID)\}\}/g, (_match, key) => bindings[key])
    : value
);
const steps = template.steps.filter(group => group.id === 'find-library-word');
if (steps.length !== 1) throw new Error('需要唯一的资料库查询组');
const lookup = { ...template, steps };
```

`fromStepId` 会继续执行后面的组，不能用它限制结束位置。恢复时也只传入允许执行的部分。完整文件名和代号应与本次任务一致。若界面与模板有差异，先查快照并更新相关步骤，再调用写入操作。示例使用单引号包裹标题。遇到含单引号的标题，先按实际内容重新构造合法的 XPath 字符串字面量，再用只读步骤核对唯一命中。

| 分组 | 执行前提与检查结果 |
|---|---|
| `upload-personal-word` | 确认是未上传的合成文件且已获上传授权。直接操作文件工具栏并选择资料库。点击成功后另查入库结果。 |
| `find-library-word` | 确认没有其他搜索弹窗，在资料库展开必要的侧栏，确认“我的资料”，只在资料库的搜索弹层里核对文件名、位置和摘要中的代号。结果停在搜索列表。另行打开文件、确认正文后才能报告已重新打开。 |
| `create-file-link` | 关闭搜索框，确认有单文件链接授权且尚未创建。核对正确的会话和产物后，从文件预览选择“发送链接”，只点一次“复制链接”。不要选择联系人或跟随外部网址。 |
| `check-and-revoke-file-link` | 旧组名保留以供定位。它只查记录。若面板还在，先执行关闭面板至打开设置的部分。重新列举界面，绑定含“数据管理”的页面为 `DATA_MANAGEMENT_TARGET_ID`，再单独运行从 `data-management-ready` 开始的只读检查。没有唯一记录时停止。确认撤销入口及授权后，在软件内另行执行撤销并刷新核对。 |

## 已实测的范围

WorkBuddy 5.11.3 早期样本曾从等待产物开始连续完成 24 步，分别检查两份文件的分享菜单。回看历史任务时，即使本地文件已失效，软件仍可展示文件名与分享按钮。现稿按该版本布局检查文件工具栏附近的可见错误。若软件调整容器结构，先重新核实预览范围。预览区域未显示错误仍不足以证明正文加载成功，尤其要留意异步报错和独立预览页。

在 5.11.3 复测时，曾通过项目 MCP 重新打开旧任务，点击“查看所有产物”并找到对应 Word 行。新合成任务提交一次，写出 Word 和三页 PPT。等待过程中界面切换到旧任务，由另一个 MCP 会话按本次任务标题返回，未重发对话。前八步通过，第九步“查看所有产物”在鼠标移入阶段超时。下面的页签和标题来自另行观察。完整 30 步尚未连续通过。

| 要验证的结果 | 实际看到的结果 | 还需核对 |
|---|---|---|
| 生成并打开 | 两张交付卡，本次 Word 页签和独立页面标题相符。另查本地文件，Word 中收样 12 件、已完成 9 件、待复核 3 件，PPT 三页标题依次为“概况”“结果”“下一步”。 | 从软件的预览区读到本次正文。 |
| 上传到个人资料库 | 此前上传的合成文件可按文件名在“我的资料”中查到，摘要含对应代号。新 Word 的工具栏有“上传到云端”。 | 在新 Word 上完成上传，重新进入资料库打开同一个文件，核对正文。 |
| 创建单文件分享链接 | 历史样本能打开文件分享菜单。新 Word 的工具栏有对应文件的分享按钮。 | 在软件内创建链接，核实唯一记录，再撤销并确认记录失效。 |

新 Word 的上传和分享分别尝试过一次。主界面报告隐藏，鼠标移入等待超时，未按下按钮。两次尝试都没有进入提交环节。
