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

早期稿提交了一次合成任务，等候 8 分钟后超时。现稿在同一已完成任务中，从 `wait-delivery-files` 连续跑完 24 步。Word 和 PPT 的三项渠道分别来自各自预览按钮所关联的菜单。结束时选中本次 PPT，菜单已关闭。现稿从提交到关闭两个菜单的 30 步连续新任务仍待实测。脚本检查了文件入口、打开的页签和菜单。月报正文数据、幻灯片实际数量及页序仍需在各文件的预览内逐项核对。打开分享菜单也不能证明已创建链接、发送文件或撤销分享。
