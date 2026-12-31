// MCP Tool 注册表：名称与 design.md §6 / architecture §3-C 对齐。
// 描述写行为（模型怎么调），不写需求编号。

import { OPTION_ROWS, OPTION_POINTS } from '../cdp/option-observation';
import { TEXT_CLUES, TEXT_LIMIT } from '../cdp/text-observation';
import { PRODUCT_NAME } from '../product';
import { STEP_TYPE_LIST } from '../script/io';

export type JsonSchema = {
  type: 'object';
  properties?: Record<string, unknown>;
  additionalProperties?: boolean;
  required?: string[];
  oneOf?: { required: string[] }[];
};

export type ToolDef = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
};

const obj = (properties: Record<string, unknown> = {}, required?: string[]): JsonSchema => ({
  type: 'object',
  properties,
  additionalProperties: true,
  ...(required && required.length ? { required } : {}),
});

const matchingHelp = (field: 'locator' | 'highlight') =>
  `name 和 text 默认包含匹配。在 ${field} 内设 textExact: true 后，两项都要求完整匹配。`;
const locatorFields = (strict: boolean, field: 'locator' | 'highlight' = 'locator') => ({
  ...Object.fromEntries(TEXT_CLUES.map(key => [key, strict ? { type: 'string', pattern: '\\S' } : { type: 'string' }])),
  textExact: { type: 'boolean', description: matchingHelp(field) },
});

const actionTargetHelp =
  'CSS 要选中控件本身。例如 {css:"#results button",role:"button",name:"打开",textExact:true} 的条件须匹配同一控件。列表变化后重新用 page.snapshot 确认对象。';

const locatorProp = {
  type: 'object',
  description: '请提供能唯一定位控件的条件。' + actionTargetHelp,
  properties: locatorFields(false),
  additionalProperties: true,
};

const observationLocator = (description: string) => ({
  type: 'object', additionalProperties: false, description,
  properties: locatorFields(true),
  anyOf: TEXT_CLUES.map(key => ({ required: [key] })),
});

// STEP_TYPE_LIST 从 script/io 复用（那里由 STEP_TYPES 生成）：
// 全仓只有一处 join，描述与导入期校验不可能漂移。禁止在此手写字面量数组。

/**
 * 所有接受 Script JSON 的工具共用的一段约束说明。
 *
 * 为何要明说"不是 Playwright"：Agent 的步骤类型来自 Playwright 训练数据，
 * 会写 press/type/dblclick 这类方法名。过去描述里没列合法值，只能靠猜，
 * 而导入期又不校验，于是 script.import 一路绿灯、到 actions.execute_steps 才炸。
 */
const SCRIPT_JSON_RULES =
  `步骤 type 是封闭集合，只接受: ${STEP_TYPE_LIST}；不在列表内的一律在导入期拒绝。`
  + `用自有 Script JSON，勿写 Playwright 的 press/type/dblclick/check/uncheck/tap。最小稿 {schema:"electron-auto-test/step/v2",app:{name:"示例"},steps:[{id:"open",type:"click",source:"agent",locator:{role:"button",name:"打开"}}]}。动作的 locator 与 params 并列。变化需要时间时用 waitUntil 的 params.assertion 等待，assert 只检查当前状态。`
  + matchingHelp('locator') + actionTargetHelp
  + `核对区域文字时把 locator 放进条件。例 {type:"waitUntil",params:{assertion:{kind:"textContains",value:"已完成",locator:{css:"#results"}}}}。assert 用 expect.locator。省略范围会检查整页。`
  + `唯一主界面可省略 target。点击后新建的同源详情子页可用 target:{frameText:"订单 A17"}，填 page.read_text 中持续可见的唯一业务整行，条件和动作分别指定。首次等 5 秒，target 内可加 timeoutMs。`
  + `输入值用 fill，勾选用 click，原生下拉先用 page.read_options，select 步骤的 params.value 填实际值或 params.optionText 填唯一显示标签，等待用 wait/waitUntil。`
  + `snapshot 步骤只确认能读取控件清单，限定区域用步骤的 locator。空清单也能成功。核对业务结果要用 assert、expect 或 waitUntil。`
  + `选择组用 control.kind="if" 和 control.condition，步骤的 children[0] 对应真，children[1] 对应假，可省略假分支。多步用 sequence 组。不要另写 thenChildren 或 elseChildren。`
  + `选择文件用 selectFile，定位唯一的 input[type=file]，params.files 填 ATG_TEST_FILE_ROOT 下的相对路径数组。另行检查软件内结果。`;

export const TOOL_DEFS: ToolDef[] = [
  {
    name: 'app.discover',
    description: 'Windows 上按具体软件名只读查找安装和运行实例，未登记也可查。返回 matches（name、appPath、running、已核实归属的 ports）和 truncated。不会启动软件。只连接已授权的唯一实例，运行中无端口不要擅自重启，未运行且获准时用 app.connect({appPath})。接入后核实界面。',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['name'],
      properties: { name: { type: 'string', description: '具体应用名称，1 至 120 个字符。不接受路径或通配符' } },
    },
  },
  {
    name: 'launch-target',
    description:
      '按当前平台启动已登记的 Electron 桌面应用并返回本次实例的实际调试端口。目录外应用可使用 app.connect 的 appPath，或直接连接已授权调试端口。',
    inputSchema: obj({
      name: { type: 'string', description: '项目启动目录 scripts/targets.json 中登记的应用 name' },
      port: { type: 'number', description: '显式指定调试端口；占用则拒绝。省略按应用默认端口选择可用端口' },
    }),
  },
  {
    name: 'target.stop',
    description: '仅停止本会话 launch-target 保存句柄的被测实例。端口只用于索引该句柄，拒绝停止外部连接的实例。',
    inputSchema: obj({
      port: { type: 'number', description: '省略则用本会话上次 launch-target 返回的端口' },
    }),
  },
  {
    name: 'workbench.start',
    description:
      `启动 ${PRODUCT_NAME} 网页工作台（等价 npm run ui），返回实际 URL（端口占用时可能不是 5173）。`,
    inputSchema: obj({
      port: { type: 'number', description: 'UI_PORT 覆盖' },
    }),
  },
  {
    name: 'workbench.stop',
    description: '停止本会话拉起的工作台进程。未由本会话启动的实例不会被杀掉。',
    inputSchema: obj(),
  },
  {
    name: 'app.connect',
    description:
      '通过 CDP 连接已授权调试端口的 Chromium 内核进程（Electron 软件或 Chrome）。'
      + 'port 用 launch-target 的返回值；省略则走内核探测，不要口播 9222。'
      + '只在应用未运行且获准启动时传 appPath，取 app.discover 核实的路径。此时省略 port 会自动选择空闲端口。断开会请求停止经 appPath 启动的子进程。',
    inputSchema: obj({
      port: { type: 'number' },
      appPath: { type: 'string', description: '被测软件可执行文件完整路径（非目录）；macOS 下是 .app/Contents/MacOS 里的二进制' },
    }),
  },
  {
    name: 'app.disconnect',
    description: '断开 CDP 连接。',
    inputSchema: obj(),
  },
  {
    name: 'app.list_targets',
    description:
      '列出当前连接的 page 和 webview。用 page.snapshot({ targetId }) 观察相关界面。脚本在唯一可信主界面执行的步骤可省略 target；同源子页的 id 以 frame- 开头，脚本可用 target:{frameText:"稳定业务整行"}。新会话重新识别字符串编号。',
    inputSchema: obj(),
  },
  {
    name: 'app.restore_window',
    description: 'Windows 上恢复已连接软件的唯一最小化窗口，默认保留现有布局。仅显式要求时最大化。返回 {state,changed}。不执行脚本，恢复后重新观察业务结果，禁止盲目重发操作。',
    inputSchema: {
      type: 'object', required: ['targetId'], additionalProperties: false,
      properties: {
        targetId: { type: 'string', pattern: '\\S', description: 'app.list_targets 中唯一普通 page 的 id' },
        maximize: { type: 'boolean', description: '需要最大化时才填 true' },
      },
    },
  },
  {
    name: 'page.snapshot',
    description:
      '列出当前已挂载的候选控件。限定区域时同时给 targetId 和 locator，只返回该可见区域及其子控件，不改变当前观察位置。浮层可能单独挂载。整页可省略 targetId 或用 null。原生模态对话框后的控件可见时仍为 enabled=false。自绘遮罩需另查。text 预览至多 200 个 UTF-16 码元，同前缀条目可能相同。',
    inputSchema: obj({
      targetId: { type: ['string', 'null'], description: 'list_targets 的 id；省略/null=当前页' },
      locator: observationLocator('所有线索须指向同一可见区域。指定区域时须同时给 targetId。'),
    }),
  },
  {
    name: 'page.read_text',
    description:
      `只读指定界面或唯一可见结果区的正文，查找快照未列出的说明、记录和提交回执。返回 {text,truncated}，最多 ${TEXT_LIMIT} 个 Unicode 码点，截断时用 locator 缩小范围。排除隐藏内容和编辑草稿。对比操作前后的本次记录，结果不明时不要重发。`,
    inputSchema: {
      type: 'object', required: ['targetId'], additionalProperties: false,
      properties: {
        targetId: { type: 'string', pattern: '\\S', description: 'app.list_targets 返回的当前界面 id' },
        locator: observationLocator('省略时读取该界面正文。多个条件须共同指向一个可见区域。'),
      },
    },
  },
  {
    name: 'page.read_options',
    description:
      `只读原生单选下拉框。返回 {disabled, options:[{label,value,group,disabled,selected}], nextOffset}。每页最多 ${OPTION_ROWS} 项、${OPTION_POINTS} 个码点。用 nextOffset 续读至 null。select 步骤按唯一实际值 params.value 或唯一显示标签 params.optionText 选择。再读取 selected，并另查业务回执。`,
    inputSchema: {
      type: 'object', required: ['targetId', 'locator'], additionalProperties: false,
      properties: {
        targetId: { type: 'string', pattern: '\\S', description: 'app.list_targets 返回的当前界面 id' },
        locator: observationLocator('定位到唯一可见的原生单选 select'),
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: '从 0 开始的选项偏移' },
      },
    },
  },
  {
    name: 'page.click',
    description:
      '可选单步探针：在指定 target 上点一次，确认 locator。整条测试请写成 Script JSON 后走 actions.execute_steps。',
    inputSchema: obj({
      locator: locatorProp,
      targetId: { type: ['string', 'null'] },
    }),
  },
  {
    name: 'page.fill',
    description:
      '可选单步探针：在指定 target 上填一次，value 需显式传字符串，传空串清空。整条测试请写成 Script JSON 后走 actions.execute_steps。',
    inputSchema: obj({
      locator: locatorProp,
      value: { type: 'string' },
      targetId: { type: ['string', 'null'] },
    }),
  },
  {
    name: 'page.wait',
    description: '等待时长或页面出现某段文本。',
    inputSchema: obj({
      durationMs: { type: 'number', minimum: 0, description: '等待的毫秒数。带 text 时为等待上限，默认 10000，零只检查一次。' },
      text: { type: 'string' },
      targetId: { type: ['string', 'null'] },
    }),
  },
  {
    name: 'page.waitUntil',
    description:
      '轮询直到断言成立，可带 targetId。textContains 默认读取整页。限定区域时把 locator 和 kind 放在一起。嵌套写法用 assertion.locator。等待期间不会重发先前动作。',
    inputSchema: obj({
      kind: { type: 'string', description: '如 textContains / exists / visible' },
      value: { type: 'string' },
      locator: locatorProp,
      assertion: { type: 'object', additionalProperties: true },
      timeoutMs: { type: 'number', minimum: 0, description: '条件等待上限，单位为毫秒，默认 10000，零只检查一次。' },
      targetId: { type: ['string', 'null'] },
    }),
  },
  {
    name: 'page.screenshot',
    description: '截图。targetId 可指定界面，highlight 接收定位对象。返回 pngBase64 和 byteLength。',
    inputSchema: obj({
      targetId: { type: ['string', 'null'] },
      highlight: { ...locatorProp, properties: locatorFields(false, 'highlight') },
      fullPage: { type: 'boolean' },
      savePath: { type: 'string' },
    }),
  },
  {
    name: 'actions.execute_steps',
    description: '执行脚本，传 path 或 script 其中一项。遵守步骤的 target，可按需返回本次运行的步骤状态。' + SCRIPT_JSON_RULES,
    inputSchema: obj({
      script: { description: 'Script 对象或 JSON 字符串' },
      path: { type: 'string', pattern: '\\S', description: 'MCP 所在主机上的脚本文件。执行调用时读取的内容，不传输历史配图，不修改文件。' },
      fromStepId: { type: ['string', 'null'], description: '按精确步骤 ID 指定起点，后续组仍会执行。只复验一组时，传入仅含该组的独立 Script。省略或 null 表示从头执行。循环内起点只在首轮跳过前序步骤，后续轮仍可能写入。' },
      includeTrace: { type: 'boolean', description: '传 true 会运行脚本并返回 runId、progress 和 trace。counts 按 ID 统计结束次数，events 按序列出最近最多 100 次结束及条件判断 decision，omitted 为省略条数。求值成功也可能为 false。实际写入请另查软件回执。' },
      includeProgress: { type: 'boolean', description: '为 true 时另返回 runId 和 progress。progress 按步骤 ID 记录本次最后实际报告的 running、pass 或 fail。' },
    }),
  },
  {
    name: 'script.import',
    description: '用 path 读取脚本文件，或用 json 传入文件原文。两者只能选一项。返回校验后的 Script 对象。只看稿件用 script.preview，需要在线编辑时用 script.open。' + SCRIPT_JSON_RULES,
    inputSchema: obj({
      json: { type: 'string' },
      path: { type: 'string' },
      includeShots: { type: 'boolean', description: '默认保留配图。分析或修改带图脚本时传 false，仅从本次返回的脚本去掉 shots。' },
    }),
  },
  {
    name: 'script.preview',
    description: '传 path 或 script 其中一项，返回本机只读查看链接 url 和顶级步骤数 steps。无需连接软件，不替换在线稿或执行脚本。工作台只保留最近四份预览，关闭后链接失效。' + SCRIPT_JSON_RULES,
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        path: { type: 'string', pattern: '\\S', description: 'MCP 所在主机上的脚本文件路径' },
        script: { type: ['object', 'string'], description: 'Script 对象或 JSON 字符串' },
      },
      oneOf: [{ required: ['path'] }, { required: ['script'] }],
    },
  },
  {
    name: 'script.export',
    description: '按用户指定位置保存新的 UTF-8 脚本文件，不覆盖已有文件。可逆流程可先用手中稿试跑，确认后再写入目标文件。传 {script,path} 保存手中稿并返回绝对路径 path。'
      + '交付前用 {script,requireRunnable:true} 检查全部步骤必填字段，可加 path 同时保存。不会执行或验证业务效果。省略开关可保存未完成稿。'
      + '传 {runId,path} 保存当前已结束的整稿及本轮配图，另返回 runId、capturedStepIds、missingStepIds、notRunStepIds 和 noTargetStepIds。'
      + '用 actions.execute_steps 开启 includeProgress 取得 runId。勿为配图重跑。'
      + '只传 {script} 时，把返回的 json 字段原样写入 UTF-8 脚本文件。报告另存，勿包装响应或再次编码。用 script.import({path}) 读回刚保存的文件并核对 steps。' + SCRIPT_JSON_RULES,
    inputSchema: obj({
      script: { type: ['object', 'string'], description: 'Script 对象或 JSON 字符串，与 runId 互斥' },
      requireRunnable: { type: 'boolean', description: '只和 script 同用，检查每个分支和循环的执行字段' },
      runId: { type: 'string', pattern: '\\S', description: '当前整稿的运行标识，必须同时提供 path' },
      path: { type: 'string', pattern: '\\S', description: 'MCP 所在主机上的新文件路径，包含文件名' },
    }),
  },
  {
    name: 'script.open',
    description:
      '用 script 传入唯一的 Script 对象或 JSON 字符串，载入当前在线工作台。会替换共享稿件，请先确认没有未保存的编辑。只看稿件用 script.preview。'
      + SCRIPT_JSON_RULES,
    inputSchema: obj({
      script: { description: 'Script 对象或 JSON 字符串' },
    }),
  },
  {
    name: 'assert.run',
    description: '执行单条断言（含 textContains）。限定文字范围时把 locator 和 kind 放在一起。嵌套写法用 assertion.locator。',
    inputSchema: obj({
      kind: { type: 'string' },
      value: { type: 'string' },
      locator: locatorProp,
      assertion: { type: 'object', additionalProperties: true },
      waitMs: { type: 'number' },
    }),
  },
  {
    name: 'record.start',
    description: '开始内核录制（注入全部已枚举 target）。Agent 不必录制，但原子已暴露。',
    inputSchema: obj(),
  },
  {
    name: 'record.stop',
    description: '停止本会话的录制，返回 { events: InteractionEvent[] }。空闲时读取上一份完整归档。报告中断或结果未确认后不要重发停录，不要把旧稿交成本轮结果。',
    inputSchema: obj(),
  },
  {
    name: 'record.get_steps',
    description: '读取本会话最近一次已完成的录制，返回 { steps: Step[] }。将 steps 数组放入 Script 后保存。',
    inputSchema: obj(),
  },
];

export const TOOL_NAMES: readonly string[] = TOOL_DEFS.map((t) => t.name);
