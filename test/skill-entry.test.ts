import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { expect, it } from 'vitest';

const entry = resolve('.agents/skills/electron-cdp-test/SKILL.md');
const buddy = resolve('.codebuddy/skills/electron-cdp-test/SKILL.md');
const references = join(dirname(entry), 'references');
const topics = existsSync(references)
  ? readdirSync(references, { recursive: true, encoding: 'utf8' })
    .filter(name => name.endsWith('.md')).map(name => join(references, name))
  : [];
// Match whichever starts first, so a fenced sample stays literal and a commented-out sample stays hidden.
const markdownBlocks = /<!--[\s\S]*?(?:-->|(?![\s\S]))|^ {0,3}(`{3,}|~{3,})[ \t]*([^\n]*)\n([\s\S]*?)^ {0,3}\1[ \t]*$/gm;
function read(file: string) {
  const text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  return file.endsWith('.md') ? text.replace(markdownBlocks, (block, fence) => fence ? block : '') : text;
}
// The task list is independent of the directory, so deleting both a topic and its link still fails.
const tasks = [
  { name: '功能分析', topic: /分析|梳理|拆解|功能发现|发现功能|任务覆盖/, tools: [] },
  { name: '接入与退出', topic: /接入|连接|启动|启停|退出/, tools: ['app.connect', 'app.disconnect'] },
  { name: '观察与定位', topic: /观察|定位|查找|找控件|找对象/, tools: ['page.snapshot', 'page.read_text'] },
  { name: '编写脚本', topic: /编写|写稿|写脚本|成稿|脚本结构|组稿/, tools: ['script.import'] },
  { name: '具体操作', topic: /操作|动作|交互|点击|输入/, tools: ['page.click', 'page.fill'] },
  { name: '执行与复验', topic: /执行|运行|回归|回放|重放|复验/, tools: ['actions.execute_steps'] },
  { name: '维护与防重', topic: /维护|改稿|更新|增量|防重|去重|修订/, tools: [] },
  { name: '工作台', topic: /工作台|查看|预览|录制/, tools: ['script.open', 'record.start', 'record.stop'] },
];
const parameters = /\b(?:targetId|includeTrace|fromStepId|cdpPort|timeoutMs)\b|\b(?:page|script|app|actions|record|workbench)\.\w+\s*\(\s*\{/;
const jsonBlocks = (file: string) => [...read(file).matchAll(markdownBlocks)]
  .filter(([, , language, code]) => /^json$/i.test(language.trim()) || /^\s*\{[\s\S]*?"(?:schema|steps)"\s*:/.test(code))
  .map(([, , , code]) => code);
const prose = (file: string) => read(file).replace(markdownBlocks, '').replace(/`[^`\n]+`/g, '');
const body = (file: string) => prose(file).replace(/^#+\s+.*$|\[[^\]\n]*\]\([^)]+\)/gm, '');

function links(file: string) {
  // The guides use inline relative file links. Code samples and images are not navigation.
  const result: { label: string; file: string }[] = [];
  const text = read(file).replace(markdownBlocks, '');
  for (const [, label, href] of text.matchAll(/`[^`\n]+`|(?<!!)\[([^\]\n]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    if (!href || /^(?:https?:|mailto:|#)/i.test(href)) continue;
    const path = decodeURIComponent(href.split(/[?#]/)[0]);
    const target = resolve(dirname(file), path);
    const context = relative('.', file) + ' → ' + href;
    expect(isAbsolute(path) || relative('.', target).startsWith('..'), context).toBe(false);
    expect(statSync(target, { throwIfNoEntry: false })?.isFile(), context).toBe(true);
    result.push({ label, file: target });
  }
  return result;
}

function reachable(start: string) {
  const seen = new Set([start]);
  for (const file of seen) {
    if ([entry, buddy, ...topics].includes(file)) {
      for (const link of links(file)) seen.add(link.file);
    }
  }
  return seen;
}

const entries = () => links(buddy).some(link => link.file === entry) ? [entry] : [entry, buddy];

it.each([
  {
    name: '首次说明网页工作台的可视化能力',
    separator: /\n(?=#)/,
    cues: [/首次|第一次|初次|新用户/, /告知|告诉|说明|介绍|提醒|先说/, /MCP/i, /网页|浏览器|Web/i, /工作台/,
      /可视化|图形/, /新建|创建|编写|制作/, /查看|浏览|预览/, /编辑|修改|调整/, /运行|执行|回放/, /脚本|稿件/],
  },
  {
    name: '生成脚本前请用户确认保存位置',
    separator: /[。；\n]/,
    cues: [/(?:生成|写稿|编写|成稿|写脚本).*前|先.*再生成/, /问用户|用户(?:来|先)?(?:确认|指定|选定|选择|决定)/,
      /保存|存放|写入|放到|另存/, /位置|路径|目录|文件|哪里|哪儿|去向/],
  },
  {
    name: '沿用用户已经指定的文件或目录',
    separator: /[。；\n]/,
    cues: [/已(?:经)?(?:有|给|指定|明确|提供)|用户(?:指定|明确|给出|提供)/,
      /文件|目录|位置|路径|保存指令/, /沿用|照办|照用|直接用|继续用|直接使用|按原|按其|按指定/],
  },
])('入口直接提供 $name', ({ cues, separator }) => {
  for (const file of entries()) {
    const sections = prose(file).replace(/^---\n[\s\S]*?\n---/, '')
      .replace(/\[[^\]\n]*\]\([^)]+\)/g, '').split(separator);
    expect(sections.some(section => cues.every(cue => cue.test(section))), file).toBe(true);
  }
});

it('两处入口可达同一套任务页及示例，入口不展开参数和整稿', () => {
  const main = reachable(entry);
  const alternate = reachable(buddy);
  for (const file of topics) expect(main.has(file), file).toBe(true);
  const materials = (files: Set<string>) => [...files].filter(file => topics.includes(file) || file.endsWith('.json')).sort();
  expect(materials(alternate)).toEqual(materials(main));
  for (const file of [entry, buddy]) {
    expect(parameters.test(read(file)), file).toBe(false);
    expect(jsonBlocks(file), file).toHaveLength(0);
  }
});

function taskRoutes(start: string) {
  const routes = new Map<string, string>();
  const menu = links(start);
  for (const { name, topic, tools } of tasks) {
    const route = menu.find(({ label, file }) => topics.includes(file) && topic.test(label)
      && topic.test(read(file).match(/^#\s+(.+)$/m)?.[1] ?? '')
      && tools.every(tool => read(file).includes(tool)));
    expect(route, relative('.', start) + ' → ' + name).toBeDefined();
    routes.set(name, route!.file);
  }
  return routes;
}

it('从任务导航到对应主题，方法和工具参数分开', () => {
  for (const start of entries()) {
    const routes = taskRoutes(start);
    expect(new Set(routes.values()).size).toBe(tasks.length);
    const method = routes.get('功能分析')!;
    expect(body(method)).toMatch(/任务|业务|对象|用户/);
    expect(body(method)).toMatch(/终态|结果|回执|证据|产物/);
    const maintenance = body(routes.get('维护与防重')!);
    expect(maintenance).toMatch(/旧稿|原稿|旧脚本|已有|现有|版本|变更|变化|差异/);
    expect(maintenance).toMatch(/防重|重复|重发|再发|重试|补做|补缺|幂等/);
    expect(parameters.test(read(method)), method).toBe(false);
    expect(read(method)).not.toMatch(/\bpage\.(?:click|fill)\b/);
    expect(jsonBlocks(method), method).toHaveLength(0);
    expect(parameters.test(read(routes.get('观察与定位')!))).toBe(true);
  }
});

// Check the keys of each flat example separately. An unrelated path cannot qualify a runId-only export.
function exampleKeys(text: string, method: 'preview' | 'export') {
  const argument = /(?:[^,'"]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')+/g;
  return [...text.matchAll(/\bscript\.(preview|export)\s*\(\s*\{([^{}]*)\}\s*\)/g)]
    .filter(([, name]) => name === method)
    .map(([, , args]) => (args.match(argument) ?? [])
      .map(arg => arg.split(':')[0].replace(/["'\s]/g, '')).filter(Boolean).sort());
}

const workbenchNotes = (start: string) => read(taskRoutes(start).get('工作台')!).replace(/[`*]/g, '').split(/\n(?=#)|\n\n/);

it('仅查看文件用独立预览，不连接、不执行、不替换在线稿', () => {
  for (const start of entries()) {
    const view = workbenchNotes(start).filter(note => /(?:仅|只|离线|单独|静态)[^\n。]*(?:看|览|展示|审阅|打开)/.test(note));
    const offline = /(?:无须|无需|不用|不必|不需要|不要|(?<!不能|不得|禁止)不)(?:先|再)?(?:(?:连接|接入)(?:到)?(?:被测|受测|目标|待测)?(?:软件|应用|程序|客户端|目标)|(?:调用)?\s*app\.connect)/;
    const guidance = view.filter(note => offline.test(note) && /(?:无|不|禁用|没有)[^。；\n]*(?:运行|执行)/.test(note));
    expect(guidance.flatMap(note => exampleKeys(note, 'preview'))).toContainEqual(['path']);
    expect(view.some(note => /(?:script\.open|app\.connect|actions\.execute_steps)\s*\(/.test(note))).toBe(false);
  }
});

it('录制中断时说明 record.get_steps 可能仍是上一批', () => {
  for (const start of entries()) {
    const interrupted = workbenchNotes(start).filter(note => /中断|断开|断线|失败|超时/.test(note));
    expect(interrupted.some(note => note.includes('record.get_steps') && /上一|上次|上批|前一|旧|最近.*完成/.test(note))).toBe(true);
  }
});

it('交付已运行稿及步骤图时，script.export 同时传入 runId 和 path', () => {
  for (const start of entries()) {
    const routes = taskRoutes(start);
    const delivery = ['执行与复验', '编写脚本', '工作台'].map(name => read(routes.get(name)!));
    expect(delivery.flatMap(text => exampleKeys(text, 'export'))).toContainEqual(['path', 'runId']);
  }
});

it('所有入门脚本可直接经公开 script.import 导入并保留非空步骤', async () => {
  const examples = topics.flatMap(file => jsonBlocks(file).filter(json => {
    // A tool argument example can itself contain a nested script. Only import top-level scripts.
    const value = JSON.parse(json);
    return value && typeof value === 'object' && ('steps' in value || 'schema' in value);
  }).map(json => ({ file, json })));
  for (const file of new Set([...reachable(entry), ...reachable(buddy)])) {
    if (file.endsWith('.json')) examples.push({ file, json: read(file) });
  }
  expect(examples.length, '参考资料应提供完整的 JSON 入门脚本').toBeGreaterThan(0);
  const client = new Client({ name: 'skill-examples', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'],
    }));
    for (const { file, json } of examples) {
      const result = await client.callTool({ name: 'script.import', arguments: { json } });
      const block = (result.content as { type: string; text?: string }[]).find(item => item.type === 'text');
      expect(result.isError, file + ' ' + block?.text).not.toBe(true);
      const imported = JSON.parse(block?.text ?? '');
      expect(imported.steps, file).toBeInstanceOf(Array);
      expect(imported.steps.length, file).toBeGreaterThan(0);
      expect(imported.steps, file).toEqual(JSON.parse(json).steps);
    }
  } finally {
    await client.close();
  }
}, 20_000);
