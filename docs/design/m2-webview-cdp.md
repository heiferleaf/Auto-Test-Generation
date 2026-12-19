# M2-webview-CDP 设计文档：沙箱 webview 元素可达（方案 C）

> 阶段：M2（可视化能力层）的延伸修复 —— 让所有可交互元素（含 Electron 沙箱 webview 内的 UI）对自动化执行器可达。
> 依据：CODEBUDDY.md §5（测试先行）、§4（SOLID/GoF 审查）、用户确认「第二个就按照你说的改」。

## 1. 问题背景与实证

CodeBuddy / WorkBuddy 是 VS Code 系 Electron 应用。其 UI 由若干 `webview` 承载（右侧对话、编辑器、设置面板等）。

**关键实证（真机探针，端口 9222）：**
- `/json` 列出 1 个 `page` + 3 个 `iframe`（CDP 把 webview 归类为 `iframe`）。
- 每个 webview 有独立 `webSocketDebuggerUrl`，直连后其 `document` 是 **webview host 外壳页**（内容是 bootstrap 脚本，约 43018 字符）。
- 真实 UI 在 webview 的**内层 iframe execution context** 中。实证：对话 webview 有 2 个 execution context（`ctx 1` 空 / `ctx 3` 承载 UI），输入框为 `<div role="textbox" contenteditable="true">`，class `input-module_editable_gNSDL`（CSS module hash，不稳定）。
- **已验证**：在 `ctx 3` 中 `document.querySelector('[role="textbox"]')` 成功写入「你好」并读回。

**结论**：方案 C 成立 —— 必须为每个 webview 建立独立 CDP 会话，并在会话内切换到内层 execution context，才能真正操作 webview UI。

## 2. 设计目标

1. `selectTarget(webviewId)` 后，`fill/click/snapshot` 作用于 webview 内层真实 UI。
2. 所有元素可达：page、webview（含其内层 context）。
3. 不破坏既有 page 控制路径（Playwright `connectOverCDP` 对 page 仍稳定）。
4. 测试先行：先写 mock 单测 + 真机集成测试（受 `CODEBUDDY_LIVE` 控制），再实现。

## 3. 架构设计（SOLID / GoF）

### 3.1 抽象：CdpTarget（ISP）

将「一个可被操作的目标」抽象为接口，page 与 webview 各自实现，避免 fat adapter。

```ts
interface CdpTarget {
  readonly id: string;
  readonly type: TargetType;
  listContexts(): Promise<ExecContext[]>;
  /** 默认作用域句柄：page 返回 Page；webview 返回内层 context 的 evaluate 代理 */
  evaluate<T>(expr: string, ctxId?: number): Promise<T>;
  snapshot(): Promise<SerializedNode[]>;
}
```

### ：
- **PlaywrightPageTarget**：page 目标，内部持有 Playwright `Page`，`evaluate` 委托 `page.evaluate`。
- **WebviewCdpTarget**：webview 目标，内部持有 native `WebSocket` CDP 会话（`ws` 库），维护 `executionContexts`；`evaluate(expr, ctxId?)` 向指定（默认内层）context 发 `Runtime.evaluate`。

### 3.2 工厂（Factory / OCP）

`enumerateTargets` 升级为工厂：
- `page` → `PlaywrightPageTarget`（复用现有 Playwright Browser）。
- `webview` → `WebviewCdpTarget`（用 `webSocketDebuggerUrl` 建 native 会话）。
- 新增 target 类型（如 `worker`）只需扩展工厂分支，不动操作核心 → 符合 OCP。

### 3.3 适配器（Adapter）

`PlaywrightCdpAdapter` 用当前绑定的界面分派操作。普通页面和同源 Frame 在各自范围内定位。原生内嵌页通过自己的 CDP 会话求值，在该页编辑控件中替换并读回。点击继续使用原有的指针派发路径。

刷新同一调试连接时，相同目标标识和端点可保留仍可用的原生 WebSocket。端点更换、目标移除或连接断开时关闭已退役的通道。已有原生目标时，一次发现接口错误或不可解析的响应须保留原连接，并向观察者报告具体错误。有效空列表才确认目标已经移除。一个连接代次内按顺序刷新，旧连接的结果不能写入新连接的目标表。保留 Map 核对目标，常驻连接数随当前可访问的原生内嵌页数量增长。

### 3.4 策略（Strategy，输入框写入）

`fill` 根据元素类型选择策略：
- `<input>/<textarea>` → 设值 + 触发 `input`/`change`。
- `contenteditable` 在选定渲染器内核对可见性和编辑权限，聚焦并选中原文，向实际对象派发可取消的 `beforeinput`，执行一次局部编辑并读回。宿主仍有键盘焦点时，向 guest WebSocket 发送 `Input.insertText` 可能写入宿主。当前行为和事件范围见[输入设计](electron-coverage-and-replay.md#523-在实际填写对象中替换或清空)。

### 3.5 步骤配图和失败现场

原生内嵌页通过其 CDP 会话采集当前可见视口。所选文档和所拍视口须使用同一坐标系。元素断言从该图按实际像素比例裁切。独立 Electron 实验中，强行截取长文档会重复或漏掉业务色块，还可能触发 resize。因此只有文档完整位于视口时才支持此处的整页截图。

同源 Frame 须检查宿主中的真实可见范围、滚动和遮挡，然后采集该 Frame 的内容区域。截图期间位置发生变化或无法核实完整视口时返回原因。点击配图先定位并框住将要操作的对象，在动作派发前取图。同一适配器中的捕获和临时框清理依次完成，避免宿主的普通截图拍到内嵌页中的框。

## 4. 关键接口变更

| 现有 | 变更 |
|---|---|
| `TargetEntry { info, page, frame? }` | → `TargetEntry { target: CdpTarget }` |
| `enumerateTargets(browser, rawTargets?)` | 工厂：webview 走 native CDP 会话 |
| `adapter.scope()` 返回 `Page|Frame` | → `adapter.current.evaluate()` |
| `resolveLocator` 依赖 Playwright `Locator` | → 内层 context 按快照角色、名称或结构定位确定编辑对象（webview） |

## 5. 风险与缓解

- 按值求值失败时，CDP 仍可在结果和异常中各留下一个远程对象。会话对两处标识去重后各释放一次，清理响应受会话超时约束，不能拖延或替换调用方收到的原始错误。正常按值返回不增加往返。用 `test/webview-evaluate-release.test.ts` 检查连续报错、单处或两处持有、重复标识、释放失败和后续成功。

- **内层 context 时机**：`Runtime.executionContextCreated` 可能在 connect 后才到；缓解：connect 后 `Runtime.enable` + 轮询直到出现非空 context。
- 富文本替换和清空均核对目标的实际内容。应用取消输入或在输入监听器的微任务中改写最终值时，调用返回失败。
- 独立原生内嵌页测试由 `ATG_RENDERED_TEXT_ELECTRON` 指定 Electron 可执行文件。CodeBuddy 发行版验收单列。

## 6. 验收标准

1. 单测：mock 下 `WebviewCdpTarget` 能列出 contexts、切内层 context、`evaluate` 正确转发 `contextId`。
2. 在独立 Electron 中让宿主保有草稿和焦点，填写内嵌页同名编辑器。在已有不同内容的情况下执行替换、清空和还原，按每次实际值及业务事件次数核对，宿主草稿和邻近字段保持原值。
3. 既有全量测试保持通过。
