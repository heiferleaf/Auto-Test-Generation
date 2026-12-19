# 在 WorkBuddy 生成月报并检查 Word 和 PPT 的分享菜单

[示例脚本](./workbuddy-office-delivery.script.json)使用一组虚构数据创建一次任务。工作台分组显示提交、等待交付、打开 Word、打开 PPT。每次打开预览后，脚本检查该文件的分享菜单里有“发送链接”“发送文件到微信”“发送文件到企业微信”，随后关闭菜单。

## 首次执行

1. 使用项目 MCP 的 `workbench.start` 启动工作台，`app.connect` 连接已授权的调试端口。通过 `app.list_targets` 列出当前页面，用 `page.snapshot({targetId})` 确认 WorkBuddy 主界面。打开一条空白新任务，选择 Hy4 flash。实机样本使用 WorkBuddy 5.11.3。
2. 为本次合成数据分配唯一的 `CASE_ID`，例如 `WB-OFC-20261202-A01`，仅使用英文字母、数字和短横线。创建独立空目录，将其完整路径作为 `OUTPUT_DIR`。用上一步核实的目标 ID 作为 `HOST_TARGET_ID`。这三项是示例模板中的占位符，由 Agent 绑定。工作台执行绑定后的标准 Script。
3. 解析模板后再替换字符串值，保存该次绑定稿。代号还会进入选择器和表达式，输出目录还会进入双引号包裹的 XPath 字面量。使用下例校验输入，保留 Windows 路径中的反斜杠。不要把外部输入直接拼入 JSON 或表达式。

```js
function bindScript(template, bindings) {
  return JSON.parse(JSON.stringify(template), (_key, value) => {
    if (typeof value !== 'string') return value;
    return value.replace(/\{\{([A-Z_]+)\}\}/g, (_token, key) => {
      const text = bindings[key];
      if (typeof text !== 'string' || !text.trim() || /[\u0000-\u001f]/.test(text)) {
        throw new Error('缺少有效的 ' + key);
      }
      if (key === 'CASE_ID' && !/^[A-Za-z0-9-]+$/.test(text)) throw new Error('代号格式有误');
      if (key === 'OUTPUT_DIR' && text.includes('"')) throw new Error('目录不能含双引号');
      if (key === 'TASK_TITLE' && text.includes("'")) throw new Error('标题需要单独构造 XPath');
      return text;
    });
  });
}
const script = bindScript(JSON.parse(templateText), {
  CASE_ID: caseId, OUTPUT_DIR: outputDir, HOST_TARGET_ID: targetId,
});
```

4. 用 `script.open({script})` 在工作台查看稿件，再用 `actions.execute_steps({script, includeProgress: true})` 执行同一稿。等待的是本次任务的具名交付卡。合成任务刚写出本地文件时，演示文稿仍可能继续增加页面。首个交付卡最多等候 12 分钟，工作台回放时限为 900 秒。直接使用 MCP SDK 时，可在 `client.callTool` 的第三个参数传入 `{ timeout: 930000 }`，给最终结果留出返回时间。

填写前必须只有一个可见的空白任务编辑框，且发送按钮禁用。嵌套在其他可编辑区域内的空框不能证明整份草稿为空。发送前会核对包括目录、两个完整文件名和全部指令在内的全文。修改任务时同步更新 `write-material`、`check-draft`、`dispatch-once` 的原文。若已存在草稿、检查失败或编辑区不唯一，保留现场，另开空白任务核实。不要从写入或发送步骤单独续跑。

## 等待超时后继续

回到原会话，用 `page.snapshot` 查找本次代号和两个具名产物。若原回放仍在运行，等它结束。用 `page.read_text` 检查同一结果区有无本次新增回执。仅有草稿回显、历史文件或动作返回时，不重发。确认原任务已提交且当前界面仍在该任务后，用同一份绑定稿和以下起点继续。重启 WorkBuddy 后先重新核实主界面目标并更新原绑定稿的 `target`。

```js
actions.execute_steps({ script, fromStepId: 'wait-delivery-files', includeProgress: true })
```

在 802 CSS 像素宽的 WorkBuddy 窗口中，右侧文件预览可能盖住会话里的“查看所有产物”。实测该按钮仍会出现在快照中，点击却受遮挡。遇到这种布局时先最大化测试窗口。WorkBuddy 重启后，用两张含本次代号的交付卡确认会话归属，重新绑定对应页面。

## 再查资料库或分享

[后续操作模板](./workbuddy-personal-library-and-link.script.json)含几项独立任务。先选择本次获准执行的一组，绑定变量，再将选出的稿件交给 `script.import`、`script.open` 与 `actions.execute_steps`。原任务的标题填入 `TASK_TITLE`。没有新建任务的授权时，不运行生成组。仅需查找文件时，可以直接使用下例。

```js
const template = JSON.parse(templateText);
const steps = template.steps.filter(group => group.id === 'find-library-word');
if (steps.length !== 1) throw new Error('需要唯一的资料库查询组');
const lookup = bindScript({ ...template, steps }, { CASE_ID: caseId, HOST_TARGET_ID: targetId });
```

`fromStepId` 会继续执行后面的组，不能用它限制结束位置。恢复时也只传入允许执行的部分。完整文件名和代号应与本次任务一致。若界面与模板有差异，先查快照并更新相关步骤，再调用写入操作。示例使用单引号包裹标题。遇到含单引号的标题，先按实际内容重新构造合法的 XPath 字符串字面量，再用只读步骤核对唯一命中。

| 分组 | 执行前提与检查结果 |
|---|---|
| `upload-personal-word` | 确认是未上传的合成文件且已获上传授权。从该文件工具栏打开上传菜单，只选其中的“资料库”。点击后另查入库结果。 |
| `find-library-word` | 确认没有其他搜索弹窗，在资料库按需展开侧栏，确认“我的资料”。只填写唯一可见、名称或占位文案为“搜索文件”且检查时为空的输入框。核对完整文件名、位置和摘要中的代号后停在列表。另行打开文件并确认正文后才能报告已重新打开。 |
| `create-file-link` | 关闭搜索框，确认有单文件链接授权且尚未创建。核对正确的会话和产物后，从文件预览选择“发送链接”。完整文件名必须与复制、关闭按钮同级，或两个按钮同在文件操作区的直接子页脚内。只点一次“复制链接”。不要选择联系人或跟随外部网址。 |
| `check-and-revoke-file-link` | 旧组名保留以供定位。它只查记录。若面板还在，先把 `confirm-own-share-panel` 至 `open-settings-for-link` 的叶步骤单独放入 `steps`，核对面板后关闭并打开设置。重新列举界面，绑定含“数据管理”的页面为 `DATA_MANAGEMENT_TARGET_ID`，再单独执行从 `data-management-ready` 开始的检查。等待“分享的文件”选中页签控制的面板加载完成，查找唯一的同名记录。确认撤销入口及授权后，在软件内另行执行撤销并刷新核对。 |

单文件分享面板只接受两种已核对的布局。文件标题、关闭和复制按钮可以同级，或标题下有一个直接包含两项操作的页脚。出现多份文件、其它同级按钮、可见文字与辅助名称不一致，或按钮使用尚未解析的 `aria-labelledby` 时，先重新确认面板结构。不要删除检查来绕过停顿。

**搜索框的保护范围**取决于读取时机。模板检查填写前的当前值，已有内容时停止。检查与填写分两步执行。如果软件在输入框获得焦点后才恢复历史搜索，模板无法保证保留恢复的值。遇到这种界面，先单独展开搜索框并聚焦，观察恢复完成后的值。已有内容或状态不确定时保留现场，停止填写。

上传和分享菜单须由文件工具栏按钮的 `aria-controls` 或菜单的 `aria-labelledby` 明确关联。多个文件按钮共用同一菜单时，菜单必须明确指回本次按钮。操作标题须完整匹配，可另带说明。若菜单项设置了 `aria-label`，它也必须与标题一致。遇到关系缺失、对象重复、加载未结束或布局不同，先停下重新观察。

当前分享记录示例识别表格行和单元格。记录已失效、过期或撤销时不能据此认定链接有效。单条记录也无法证明本次创建成功，需对照操作前后的同一结果区。超时后先查状态，不能重复上传、复制或撤销。

## 已实测的范围

WorkBuddy 5.11.3 早期样本曾从等待产物开始连续完成 24 步，分别检查两份文件的分享菜单。回看历史任务时，即使本地文件已失效，软件仍可展示文件名与分享按钮。现稿按该版本布局检查文件工具栏附近的可见错误。若软件调整容器结构，先重新核实预览范围。预览区域未显示错误仍不足以证明正文加载成功，尤其要留意异步报错和独立预览页。

在 5.11.3 复测时，曾通过项目 MCP 重新打开旧任务，点击“查看所有产物”并找到对应 Word 行。新合成任务提交一次，写出 Word 和三页 PPT。等待过程中界面切换到旧任务，由另一个 MCP 会话按本次任务标题返回，未重发对话。当时的 30 步稿前八步通过，第九步“查看所有产物”在鼠标移入阶段超时。下面的页签和标题来自另行观察。加入草稿和面板检查后的两份模板尚未在 WorkBuddy 中完整复测。

| 要验证的结果 | 实际看到的结果 | 还需核对 |
|---|---|---|
| 生成并打开 | 两张交付卡，本次 Word 页签和独立页面标题相符。另查本地文件，Word 中收样 12 件、已完成 9 件、待复核 3 件，PPT 三页标题依次为“概况”“结果”“下一步”。 | 从软件的预览区读到本次正文。 |
| 上传到个人资料库 | 此前上传的合成文件可按文件名在“我的资料”中查到，摘要含对应代号。新 Word 的工具栏有“上传到云端”。 | 在新 Word 上完成上传，重新进入资料库打开同一个文件，核对正文。 |
| 创建单文件分享链接 | 历史样本能打开文件分享菜单。新 Word 的工具栏有对应文件的分享按钮。 | 在软件内创建链接，核实唯一记录，再撤销并确认记录失效。 |

新 Word 的上传和分享分别尝试过一次。主界面报告隐藏，鼠标移入等待超时，未按下按钮。两次尝试都没有进入提交环节。
