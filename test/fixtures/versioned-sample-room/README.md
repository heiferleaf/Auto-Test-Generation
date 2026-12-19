# 跨版本脚本样例：云汀样品室

这个小型 Electron 应用有两个可独立启动的版本。以值班员身份分析功能，写稿时只观察界面。`shift.script.json` 是完整班次的功能脚本。`temperature-regression.script.json` 是 2.0 版的独立冷藏班次回归。两份稿件各自从空班次开始。

当前 `shift.script.json` 对应 2.0。用 `git show c4ccc27:test/fixtures/versioned-sample-room/shift.script.json` 可读取同一文件的 1.0 稿，将其 JSON 传给下述 MCP 工具即可在旧版回放。对两版都从头运行完整稿，错版或已有记录的班次会在首次提交前停止。从中间叶步骤直接执行会跳过它之前的前置检查。

## 启动和执行

在仓库根目录使用可用的 Electron 可执行文件。以下 PowerShell 示例使用空闲的本机端口 9322，并为本次实例创建单独的数据目录。

```powershell
$sampleProfile = Join-Path ([IO.Path]::GetTempPath()) ([IO.Path]::GetRandomFileName())
electron ./test/fixtures/versioned-sample-room/main.cjs --release=2.0 --remote-debugging-port=9322 "--user-data-dir=$sampleProfile"
```

`--release=1.0` 启动旧版。在自动检查中可追加 `--hidden`，窗口离屏绘制，工作台仍能采集步骤截图。这个样例在每次重新载入页面时清空班次；检查同班次重跑时保持同一个页面打开。

1. 用 `workbench.start` 准备工作台，`app.connect` 连接该实例的调试端口。用 `app.list_targets` 和 `page.snapshot` 确认应用身份，静态文本与展开后的界面可对照 `page.screenshot`。
2. 通过 `script.import` 读取选定文件的绝对路径。把返回的 Script 对象分别传给 `script.open` 和 `actions.execute_steps` 的 `script` 参数。核对执行返回的 `ok`、实际班次记录和工作台的逐步结果。
3. 在工作台选择来件输入步骤。保存的现场应显示 `A-17`，高亮框应落在“来件编号”输入框；之后提交表单会清空输入框。

## 独立核对业务结果

使用仓库的 Node 和 Playwright，从另一个终端针对同一专用端口读取可见班次记录和实际写入次数。

```powershell
node test/fixtures/versioned-sample-room/verify.cjs http://127.0.0.1:9322 2.0
```

完整班次在两个版本都登记来件 `A-17`、完成 A 架盘点。1.0 另外补发交接联。2.0 的用户可见版本说明确认停用补发，盘点要打开并提交盘点单，另可登记冷藏温度 `4 °C`。每项操作都应恰好发生一次。管理员设置在值班员身份下不可操作。

独立冷藏回归覆盖空班次、同班次重跑、已有一笔、读数不符和已有三笔。可以从界面准备后面三种状态。分别在执行前、后调用以下判据，将 `fresh` 改为 `rerun`、`partial`、`mismatch` 或 `excess` 即可检查相应场景。

```powershell
node test/fixtures/versioned-sample-room/verify-temperature.cjs http://127.0.0.1:9322 fresh before
node test/fixtures/versioned-sample-room/verify-temperature.cjs http://127.0.0.1:9322 fresh after
```

空班次运行后应出现两笔 4 °C 记录。同一页面立即重跑应保留原两笔。已有一笔 4 °C、已有 4 °C 和 14 °C 各一笔、已有三笔 4 °C 时，脚本均应失败且新增写入为零。

本机装有 Google Chrome 时，运行 `node test/fixtures/versioned-sample-room/visibility-regression.cjs` 可复查明细行隐藏和提交次数错误的反例。该测试自建临时浏览器实例。

Windows 上已用 Electron 45.4.1 经正式 MCP 在两个版本执行完整稿，分别检查了错版和同班次重跑。冷藏回归的五种初始状态均已复验。独立 Chrome 另将明细行或整个列表隐藏，验证可见行与业务事件能分别检出问题。样例中的登记同步生效，异步数据到达、网络回执及其它应用的兼容性仍需各自的场景。逐次结果（本地记录） · 选中冷藏温度输入步骤的工作台截图（本地记录）
