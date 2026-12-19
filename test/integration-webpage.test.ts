// 网页靶机夹具（本文件用 WEBPAGE_LIVE 门控）。
//
// 为什么要有这个测试：本平台原本只为 Electron 桌面壳设计。但 CDP 是浏览器通用协议，
// `chromium.connectOverCDP` 连用户自起的 Chrome 与连 Electron 走的是同一条路。
// 这个夹具要钉死"普通网页也能跑通"，并回答一个评估点名的风险：
//   旧版按宽度挑选可填节点，可能把未定位成功的内容误填进另一个输入框。
//
// 所以 fixture 刻意放**多个输入框**，且让"错误的那个"更宽——如果兜底挑错，测试会红。
//
// 无 WEBPAGE_LIVE=1 时 skip（项目纪律：真机/浏览器集成测试必须环境变量门控）。
//
// 跑法：
//   set WEBPAGE_LIVE=1 && npm test -- test/integration-webpage.test.ts

import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import { SCRIPT_SCHEMA } from '../src/types/step';
import type { Script } from '../src/types/step';
import { resolveAssetPath } from '../src/util/path';

const LIVE = process.env.WEBPAGE_LIVE === '1';
const live = LIVE ? describe : describe.skip;

let profile: string;
let context: BrowserContext;
let page: Page;
let adapter: PlaywrightCdpAdapter;
const report: string[] = [];

function reportPath(): string {
  const dir = resolveAssetPath('./reports/', import.meta.url);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return resolveAssetPath(
    `./reports/webpage-run-${new Date().toISOString().replace(/[:.]/g, '-')}.md`,
    import.meta.url,
  );
}

/**
 * 测试用 fixture：一个带搜索框的普通网页。
 *
 * #q 比 #wide-note 窄。定位失败时两者都要保持原值，连短暂的错误输入也不能发生。
 */
const FIXTURE_HTML = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>ATG 网页夹具</title>
<style>
  body { font-family: sans-serif; padding: 24px; }
  input, button { font-size: 14px; padding: 6px; margin: 6px 0; }
  #wide-note { width: 640px; height: 28px; }
  #q { width: 220px; }
  #result { margin-top: 16px; color: #0a0; font-weight: 600; }
  #echo { margin-top: 8px; color: #333; }
</style>
</head>
<body>
  <h1>ATG 网页夹具</h1>
  <label for="q">搜索</label>
  <input id="q" name="q" type="text" placeholder="输入关键词" />
  <button id="go" type="button">搜索</button>

  <div>
    <label for="wide-note">备注（这个框最宽，但语义上不该被挑中）</label>
    <input id="wide-note" name="note" type="text" placeholder="备注" />
  </div>

  <div id="result" role="status" hidden>搜索完成</div>
  <div id="echo" role="status"></div>
  <div id="plain-result"></div>

  <script>
    window.inputEvents = [];
    document.addEventListener('input', event => window.inputEvents.push(event.target.id));
    document.getElementById('go').addEventListener('click', () => {
      document.getElementById('result').hidden = false;
      document.getElementById('echo').textContent = '你搜了：' + document.getElementById('q').value;
    });
  </script>
</body>
</html>`;

/** 用独立浏览器连接检查两个实际输入框和事件记录，避免通过被测定位器自证。 */
async function inputs() {
  return {
    q: await page.locator('#q').inputValue(),
    note: await page.locator('#wide-note').inputValue(),
    events: await page.evaluate('window.inputEvents'),
  };
}

beforeAll(async () => {
  if (!LIVE) return;
  const requestedPort = Number(process.env.WEBPAGE_CDP_PORT ?? 0);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) throw new Error('Invalid WEBPAGE_CDP_PORT');
  const executablePath = process.env.INDEPENDENT_CHROME_EXE || process.env.ATG_CHROME_PATH ||
    ['C:/Program Files/Google/Chrome/Application/chrome.exe', chromium.executablePath()].find(path => existsSync(path));
  profile = await mkdtemp(join(tmpdir(), 'atg-webpage-'));
  context = await chromium.launchPersistentContext(profile, {
    executablePath, headless: true, args: [`--remote-debugging-port=${requestedPort}`],
  });
  page = context.pages()[0] ?? await context.newPage();
  await page.setContent(FIXTURE_HTML);
  const port = requestedPort || Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
  // 指定的端口可能已有别的浏览器在监听。先核对本次启动页的实际 ID，再允许适配器连接。
  const local = await context.newCDPSession(page);
  try {
    const { targetInfo } = await local.send('Target.getTargetInfo');
    const response = await fetch(`http://127.0.0.1:${port}/json/list`, { redirect: 'error', signal: AbortSignal.timeout(3000) });
    const targets = await response.json() as { id: string }[];
    expect(targets.map(t => t.id)).toContain(targetInfo.targetId);
  } finally { await local.detach(); }
  report.push(`- chromium port=${port}, title=${await page.title()}`);
  adapter = new PlaywrightCdpAdapter();
  await adapter.connect({ port });
}, 60_000);

afterAll(async () => {
  if (!LIVE) return;
  try {
    await adapter?.disconnect();
  } finally {
    try { await context?.close(); }
    finally {
      if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 3 });
      writeFileSync(reportPath(), `# 网页靶机\n\n${report.join('\n')}\n`);
    }
  }
});

live('网页靶机：连接 / snapshot / fill / click / waitUntil', () => {
  beforeEach(async () => {
    await page.goto('about:blank');
    await page.setContent(FIXTURE_HTML);
  });

  it('连上后能枚举出 page 目标，且主目标就是 fixture 页', () => {
    const targets = adapter.listTargets();
    report.push(`- targets: ${targets.length}`);
    targets.slice(0, 12).forEach((t) => report.push(`  - ${t.type} ${t.title}`));
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.filter(t => t.type === 'page').map(t => t.title)).toEqual(['ATG 网页夹具']);
  });

  it('snapshot 能列出 fixture 上的控件（含搜索框与按钮）', async () => {
    const nodes = await adapter.snapshot();
    report.push(`- snapshot nodes: ${nodes.length}`);
    nodes.slice(0, 15).forEach((n) =>
      report.push(`  - role=${n.role ?? '-'} tag=${n.tag ?? '-'} name=${n.name ?? '-'} text=${(n.text ?? '').slice(0, 30)}`),
    );
    expect(nodes.length).toBeGreaterThan(0);
    // 语义控件必须在快照里：搜索输入框 + 搜索按钮 + 备注输入框。
    expect(nodes.filter(n => n.tag === 'input' && n.visible)).toHaveLength(2);
    expect(nodes.some((n) => n.tag === 'button')).toBe(true);
  });

  it('fill 命中语义目标 #q，而不是更宽的 #wide-note', async () => {
    // 给的是语义 locator（role=textbox + name=搜索），不是 css。
    // 若 fillOnPage 走兜底（按宽度挑），会填进 #wide-note —— 这是评估点名的风险。
    await adapter.fill({ role: 'textbox', name: '搜索' }, 'atg-web');

    const values = await inputs();
    report.push(`- after fill: q="${values.q}" note="${values.note}"`);

    expect(values).toEqual({ q: 'atg-web', note: '', events: ['q'] });
  }, 20_000);

  it('找不到指定输入框时拒绝填充，两个输入框均不接收输入', async () => {
    await page.locator('#q').evaluate(input => { (input as HTMLInputElement).value = '保留原文'; });
    const before = await inputs();
    expect(before).toEqual({ q: '保留原文', note: '', events: [] });
    await expect(adapter.fill({ name: '页面上不存在的输入框' }, 'fallback-hit')).rejects.toThrow(/FILL|定位|未找到/);
    const after = await inputs();
    report.push(`- 未命中输入框后 ${JSON.stringify(after)}`);
    expect(after).toEqual(before);
  }, 20_000);

  it('click 按钮后 waitUntil(textContains) 能通过——验证操作带来的新结果', async () => {
    await adapter.fill({ role: 'textbox', name: '搜索' }, 'atg-web');
    expect(await page.locator('#result').isVisible()).toBe(false);
    await adapter.click({ role: 'button', name: '搜索' });

    const script: Script = {
      schema: SCRIPT_SCHEMA,
      app: { name: 'webpage-fixture', version: 'live' },
      steps: [{
        id: 'wu1', type: 'waitUntil', source: 'manual',
        params: {
          timeoutMs: 5000,
          assertion: { kind: 'textContains', value: '搜索完成' },
        },
      }],
    };
    await runScript(adapter, script);
    expect(await page.locator('#result').isVisible()).toBe(true);
    report.push('- waitUntil textContains 搜索完成: ok');

    // 断言的是操作产生的新结果，不是自己刚做的事：echo 来自输入框的值。
    const echo = await adapter.eval(`document.getElementById('echo').textContent`);
    report.push(`- echo: ${String(echo)}`);
    expect(String(echo)).toContain('atg-web');
  }, 20_000);

  it('逐层快照：selectTarget(id) 后 snapshot 不串层', async () => {
    const targets = adapter.listTargets();
    const first = targets.find((t) => t.type === 'page');
    expect(first).toBeTruthy();
    adapter.selectTarget(first!.id);
    const nodes = await adapter.snapshot();
    expect(Array.isArray(nodes)).toBe(true);
    report.push(`- selectTarget(${first!.id}) → snapshot nodes: ${nodes.length}`);
  });

  it('未知 target id 报 CDP_TARGET_NOT_FOUND，不静默', () => {
    expect(() => adapter.selectTarget('__no_such_target__')).toThrow(/CDP_TARGET_NOT_FOUND/);
    report.push('- selectTarget(未知 id) 抛 CDP_TARGET_NOT_FOUND: ok');
  });

  // 这条用例是本次"网页拓展"评估最有价值的副产品，也是主分支就有的真缺陷的回归门禁。
  //
  // 网页上"操作产生的新结果"绝大多数是纯文本提示，放在无 role 的 div/p/span 里。
  // 而 textContains 原本只搜 snapshot 节点，SNAPSHOT_COLLECT 又只挑交互元素与带 role 的元素，
  // 于是"断言写了、页面上也确实有那段字、但断言过不了"，waitUntil 轮询到超时。
  // 这与 Skill 铁律「断言必须验证操作产生的新结果」直接冲突，故必须修实现。
  //
  // 修法不是放宽断言，而是给断言补视野：snapshot 未命中时，经 adapter 层的 pageText()
  // 兜底一次全 DOM 文本查询（见 src/executor/assert.ts）。
  it('textContains 能看到纯 div 里的文字（snapshot 未命中时回落到整页文本）', async () => {
    // 往一个无 role 的 div 里写文字，模拟网页上最常见的"操作结果提示"。
    await page.locator('#plain-result').evaluate(el => { el.textContent = '纯DIV提示语'; });

    // 页面上确实有这段字。
    const bodyText = String(await adapter.eval(`document.body.innerText`));
    expect(bodyText).toContain('纯DIV提示语');

    // 断言也必须能看到它——这是修完实现后的期望行为。
    const script: Script = {
      schema: SCRIPT_SCHEMA,
      app: { name: 'webpage-fixture', version: 'live' },
      steps: [{
        id: 'wu-plain', type: 'waitUntil', source: 'manual',
        params: {
          timeoutMs: 3000,
          assertion: { kind: 'textContains', value: '纯DIV提示语' },
        },
      }],
    };
    await runScript(adapter, script);
    report.push('- 纯 div 文字：body 里有，textContains 也断言得到');

    // 反过来证伪：找一个页面上确定不存在的串，必须失败。
    // 防止兜底被写成"永远返回 true"来骗绿。
    const missScript: Script = {
      schema: SCRIPT_SCHEMA,
      app: { name: 'webpage-fixture', version: 'live' },
      steps: [{
        id: 'wu-plain-miss', type: 'waitUntil', source: 'manual',
        params: {
          timeoutMs: 1200,
          assertion: { kind: 'textContains', value: '页面上绝不存在的一段字XYZ' },
        },
      }],
    };
    await expect(runScript(adapter, missScript)).rejects.toThrow(/waitUntil 超时/);
    report.push('- 反例：不存在的文本仍断言失败（兜底未放宽语义）');
  }, 20_000);

  // 上一条覆盖了"整页搜"。这条覆盖带 locator 的分支：
  // 有 locator 时语义是"只搜该节点"，此时**不能**因为整页能找到就判通过，
  // 否则 locator 的限定作用被架空，textContains 会退化成整页包含。
  it('textContains 带 locator 时仍只搜该节点，不被整页兜底架空', async () => {
    await page.locator('#plain-result').evaluate(el => { el.textContent = '纯DIV提示语'; });
    expect(await page.locator('#plain-result').innerText()).toBe('纯DIV提示语');
    const script: Script = {
      schema: SCRIPT_SCHEMA,
      app: { name: 'webpage-fixture', version: 'live' },
      steps: [{
        id: 'wu-loc', type: 'waitUntil', source: 'manual',
        params: {
          timeoutMs: 1200,
          // 页面上"纯DIV提示语"确实存在，但它在 div#plain-result 里，
          // 不在 button 里。若兜底不看 locator 就会误判通过。
          assertion: {
            kind: 'textContains',
            value: '纯DIV提示语',
            locator: { role: 'button', name: '搜索' },
          },
        },
      }],
    };
    await expect(runScript(adapter, script)).rejects.toThrow(/waitUntil 超时/);
    report.push('- locator 限定：纯 div 文字不会因整页兜底而错判进 button');
  }, 20_000);
});
