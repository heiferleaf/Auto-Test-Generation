# 编写脚本

按发现记录为每个用户任务写一个有名称的组。保留起点、操作、结果和不同入口。可逆操作探索后及时入组。正式写入前查[已有结果](maintain.md)，从第一次就用脚本。仅在前提明确且不会重复写入时[单独验证](run.md)。

交付前核对是否漏组。要先查结构或暂不执行，用 `script.export({script,requireRunnable:true})` 检查所有分支，不传路径就不写文件。运行时已经检查整稿，无需重复预检。执行前核对权限与已有结果。

## 字段速查

新稿用 v2。顶层为 `schema`、`app.name`、`steps`。每个节点都写唯一稳定的 `id`、`type` 和 `source:"agent"`，组也一样。组名填 `control.name`，备注填 `meta.note`。保留原稿中仍有效的 ID。控件用[真实定位](observe.md)。

| 需要 | 在步骤里写 |
| --- | --- |
| 顺序组 | `type:"wait"`、`control:{kind:"sequence",name:"…"}` 与 `children` |
| 选择组 | `type:"assert"`、`control:{kind:"if",condition:…}`。真分支为 `children[0]`，假分支为可选的 `children[1]`。一枝多步用顺序组包住 |
| 循环组 | `type:"repeat"`、`control:{kind:"while",loopCount:4,condition:…}` 与 `children`。每轮开始检查条件。可省条件做固定次数循环。次数是非负安全整数，省略时一次，零次不进入 |
| 点击、悬停、填写、选择、附件 | `click`、`hover`、`fill`、`select`、`selectFile`，定位放在 `locator`，参数放在 `params`。详见[具体操作](controls.md) |
| 等待固定时间 | `type:"wait"` 和 `params:{durationMs:500}`，不代替结果核对 |
| 等待条件 | `type:"waitUntil"` 和 `params:{assertion:条件,timeoutMs:5000}`。只轮询状态 |
| 确认区域能读取 | `type:"snapshot"`，在步骤上写 `locator` 限定控件清单。省略时读取整页。空区域也能读成功，步骤图仍展示界面全景 |
| 当下核实 | `type:"assert"` 和 `expect:条件`。组上的 `expect` 在组结束时检查一次，包括没走分支或循环体 |

**界面会变化时用等待。** 例如点开菜单，下一步用 `waitUntil` 等到具体选项可见。搜索后核对结果列表中的目标行，单独读一次列表或只检查输入框无法证明搜索生效。立即断言可能赶在渲染前失败。检查示例填入的内容时，先读框内实际文字，标题可能只是摘要。结果检查失败时先查明原因，保留验证意图。

`exists` 检查存在，`visible` 检查可见，都要给 `locator`。`textContains` 的 `value` 写预期文字。把 `locator` 放在条件内，例如 `expect:{kind:"textContains",value:"已完成",locator:{css:"#results"}}`。等待时把同样的条件放在 `params.assertion` 里。省略定位会检查整页。循环结束后另查待办确已清空。

组合条件可在可信稿里使用 `expr` 做同步只读检查。先在当前页试 `assert.run`，多个页面时用 `page.waitUntil({targetId,kind:"expr",value,timeoutMs:0})`。优先用 `querySelectorAll`、元素属性和真实显示状态。把“未找到”和“条件执行错误”分开，条件中不点击、不写值、不发请求。

## 可导入示例

示例假设工单详情有一个状态区和独立的提交按钮，允许从待提交和已提交两种状态开始。将定位和文字替换成实际观察后再运行。只要无法确认状态就停止。

```json
{
  "schema": "electron-auto-test/step/v2",
  "app": {"name": "工单示例"},
  "steps": [{
    "id": "review", "source": "agent", "type": "wait",
    "control": {"kind": "sequence", "name": "核对并提交工单 A17"},
    "children": [
      {"id": "ready", "source": "agent", "type": "waitUntil",
       "params": {"assertion": {"kind": "visible", "locator": {"testId": "status"}}, "timeoutMs": 5000}},
      {"id": "decide", "source": "agent", "type": "assert",
       "control": {"kind": "if", "name": "只处理待提交工单",
         "condition": {"kind": "visible", "locator": {"testId": "status", "text": "工单 A17 待提交", "textExact": true}}},
       "children": [
         {"id": "send", "source": "agent", "type": "click",
          "locator": {"role": "button", "name": "提交工单 A17", "textExact": true}}
       ]},
      {"id": "receipt", "source": "agent", "type": "waitUntil",
       "params": {"assertion": {"kind": "visible",
         "locator": {"testId": "status", "text": "工单 A17 已提交", "textExact": true}}, "timeoutMs": 5000}}
    ]
  }]
}
```

用 `script.import({json})` 导入原文。检查执行轨迹中 `send` 是否实际发生，另核实提交次数。已有结果时只计复查。
