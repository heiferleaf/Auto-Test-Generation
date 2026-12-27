import { File } from 'node:buffer';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, afterEach, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { contractDom } from './helpers/independent-ui-contract';
import { replyText } from './helpers/read-text-failure';

const client = new Client({ name: 'script-file-handoff', version: '1' });
beforeAll(async () => {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'],
  }));
}, 30_000);
afterAll(async () => { await client.close(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function explainsFileHandoff(description: string) {
  // Keep each action with its own object. Warnings about saving the envelope can follow the instruction.
  const instructions = description.split(/[，,。；;\n]|\.(?=\s|$)/)
    .map(part => part.split(/不要|不得|不可|不应|不能|无需|禁止|勿|别|\b(?:never|not|don't|avoid|instead of)\b/i)[0]);
  // A dotted property counts only as a source, as in "save result.json".
  const field = /(?<![.\w])json\b(?!\s*字段名)/;
  const property = /(?:将|把|\b(?:save|write|store)\s+)\s*(?:result|response|output|exported|data)\.json\b/i;
  const save = /保存|写入|写出|存盘|落盘|存为|存入|\b(?:save|write|store)\b/i;
  const raw = /原样|原文|直接|不变|\b(?:as[- ]is|verbatim|directly|unchanged|raw)\b/i;
  const encode = /(?:二次|再次|重新|再)(?:进行)?(?:编码|序列化|转义)|\b(?:stringify|double[- ]encode|re[- ]encode)\b/i;
  const report = /报告|运行结果|\breports?\b/i;
  const separate = /另存|另行|单独|分开|独立文件|\bseparate(?:ly)?\b/i;
  const envelope = /(?:整个|全部|完整的?)\s*(?:响应|结果|返回|对象)|\b(?:whole|entire|full)\s+(?:response|result|envelope)\b/i;
  const misleading = instructions.some(part => {
    if (encode.test(part)) return true;
    return save.test(part) && (envelope.test(part) || (report.test(part) && !separate.test(part)));
  });
  return !misleading
    && instructions.some(part => (field.test(part) || property.test(part)) && save.test(part) && raw.test(part))
    && instructions.some(part => report.test(part) && separate.test(part))
    && instructions.some(part => /\bscript\.import\b/.test(part) && /\bpath\b|路径|读回|读取文件|readFile/i.test(part));
}

it.each([
  ['将 json 字段原样写入文件，不要保存整个响应。报告另存。按路径用 script.import 读回。', true],
  ['将 json 原文保存为 result.json，禁止二次编码。运行报告另行保存。用 script.import 按路径读回。', true],
  ['Save result.json as-is to a file. Keep reports separate. Use script.import({path}) to reopen it.', true],
  ['将 json 二次编码后保存。用 script.import 按路径读回。', false],
  ['将 json 字段名原样写入文件。报告另存。按路径用 script.import 读回。', false],
  ['将 json 字段原样写入文件，再进行二次编码。报告另存。用 script.import 按路径读回。', false],
  ['将 json 字段原样写入文件，也可执行 JSON.stringify(json)。报告另存。按路径用 script.import 读回。', false],
  ['保存为 result.json，报告另存。用 script.import 按路径读回。', false],
  ['原样保存为 result.json，报告另存。用 script.import 按路径读回。', false],
  ['原样保存到 result.json。报告另存。用 script.import 按路径读回。', false],
  ['原样保存为 `result.json`，报告另存。用 script.import 按路径读回。', false],
  ['将 json 保存为脚本。报告另存。用 script.import 按路径读回。', false],
  ['Save as result.json. Store reports separately. Use script.import({path}).', false],
  ['原样保存 json 字段及运行报告到同一文件。报告另存。按路径用 script.import 读回。', false],
  ['将 json 原样保存为脚本。按路径用 script.import 读回。', false],
  ['将 json 原样保存为脚本。报告另存。用 script.import 导入。', false],
  ['不要原样保存 json，应保存整个响应。报告另存。再用 script.import 按 path 导入。', false],
  ['Save the entire response containing json as-is. Keep reports separate. Use script.import({path}).', false],
  ['原样保存为 ticket.json，报告另存。再用 script.import 按 path 导入。', false],
  ['将 json 原样写入文件。报告另存。不要调用 script.import({path})。', false],
] as const)('区分可操作的交付说明和误导指引 %s', (text, expected) => {
  expect(explainsFileHandoff(text)).toBe(expected);
});

it('script.export 的公开说明指出原文保存的字段、报告另存和从文件重新导入的方法', async () => {
  const { tools } = await client.listTools();
  const description = tools.find(tool => tool.name === 'script.export')?.description ?? '';
  expect(explainsFileHandoff(description), description).toBe(true);
});

function explainsDraftProblem(diagnostic: string) {
  const structure = /\b(?:schema|steps|object)\b|对象|脚本格式|脚本结构/i;
  const issue = /缺少|缺失|必须|应为|需要|不支持|无效|不符合|不是|\b(?:missing|required|must|expected|invalid|unsupported|malformed)\b/i;
  // A useful diagnostic binds the problem to the expected shape. Bare JSON
  // keys in a following payload cannot turn a generic error into a diagnosis.
  return diagnostic.split(/[{}\r\n]/).some(part => structure.test(part) && issue.test(part));
}

it.each([
  ['脚本缺少 schema 字段', true],
  ['Expected a script object', true],
  ['script.import', false],
  ['Invalid script', false],
  ['schema steps object', false],
  ['Invalid input: {"schema":"electron-auto-test/step/v2","steps":[]}', false],
  ['导入失败\n' + JSON.stringify({ script: { schema: 'electron-auto-test/step/v2', steps: [] } }, null, 2), false],
] as const)('导入失败应指出可修正的结构问题 %s', (message, expected) => {
  expect(explainsDraftProblem(message)).toBe(expected);
});

it('同一交付文件可由 MCP 和工作台直接导入，保留控制组、定位与断言参数，拒绝报告包和二次编码', async () => {
  const script = {
    schema: 'electron-auto-test/step/v2', app: { name: '工单示例' },
    steps: [{
      id: 'ticket', type: 'wait', source: 'agent',
      control: { kind: 'sequence', name: '提交工单' },
      children: [
        { id: 'submit', type: 'click', source: 'agent', locator: { role: 'button', name: '提交' } },
        { id: 'receipt', type: 'waitUntil', source: 'agent', params: {
          assertion: { kind: 'textContains', locator: { testId: 'status' }, value: '工单 "A17" 已提交' },
        } },
      ],
    }],
  };
  const exported = await client.callTool({ name: 'script.export', arguments: { script } });
  expect(exported.isError, replyText(exported)).not.toBe(true);
  const { json } = JSON.parse(replyText(exported));
  expect(typeof json).toBe('string');
  expect(JSON.parse(json)).toStrictEqual(script);

  const directory = await mkdtemp(join(tmpdir(), 'uc07-'));
  const path = join(directory, '回归 工单.json');
  const importFile = async (contents: string) => {
    await writeFile(path, contents, 'utf8');
    return client.callTool({ name: 'script.import', arguments: { path } });
  };
  try {
    // Change only the file contents so a stale in-memory draft cannot pass the readback.
    for (const invalid of [{ script, report: '尚未运行' }, { json }, json]) {
      const rejected = await importFile(JSON.stringify(invalid));
      expect(rejected.isError, replyText(rejected)).toBe(true);
      // A filename, tool name or echoed input alone cannot diagnose a malformed draft.
      const diagnostic = replyText(rejected).replaceAll(path, '').replaceAll(JSON.stringify(invalid), '')
        .replaceAll('script.import', '');
      expect(explainsDraftProblem(diagnostic), diagnostic).toBe(true);
    }
    const changed = structuredClone(script);
    changed.steps[0].children[1].params!.assertion.value = '工单 "B18" 已提交';
    const modified = await importFile(JSON.stringify(changed));
    expect(modified.isError, replyText(modified)).not.toBe(true);
    expect(JSON.parse(replyText(modified))).toStrictEqual(changed);
    const imported = await importFile(json);
    expect(imported.isError, replyText(imported)).not.toBe(true);
    expect(JSON.parse(replyText(imported))).toStrictEqual(script);

    // Pass the saved bytes through the picker, without reserializing the MCP import result.
    const file = new File([await readFile(path)], basename(path), { type: 'application/json' });
    const app = await contractDom(1);
    onTestFinished(app.close);
    await vi.waitFor(() => expect(app.document.querySelector('[data-action="toggle-record"]:enabled')).toBeTruthy());
    const picker = app.document.querySelector<HTMLInputElement>('input[type="file"][data-import-file]')!;
    const choose = vi.spyOn(picker, 'click');
    app.click('import');
    expect(choose).toHaveBeenCalledOnce();
    Object.defineProperty(picker, 'files', { configurable: true, value: [file] });
    picker.dispatchEvent(new app.dom.window.Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      for (const id of ['ticket', 'submit', 'receipt']) {
        expect(app.document.querySelectorAll(`[data-cfg-node="${id}"]`)).toHaveLength(1);
      }
    });
    // The DOM fake captures the export Blob for content checks only. Actual
    // browser download behavior is verified by the browser tests.
    const saved = await app.exported();
    expect(saved).toMatchObject({ schema: script.schema, app: script.app });
    expect(saved.steps).toStrictEqual(script.steps);
    const plays = () => app.requests.filter(request => request.method === 'playback');
    expect(plays()).toHaveLength(0);
    app.click('run-all');
    await vi.waitFor(() => expect(plays()).toHaveLength(1));
    const [draft, from] = plays()[0].args;
    expect(from).toBeNull();
    expect(draft.steps).toStrictEqual(script.steps);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
