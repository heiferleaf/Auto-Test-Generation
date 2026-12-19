// Electron 真机夹具（本文件用 VSCODE_LIVE 门控，因本机常用 VS Code 当通用 Electron 靶机）。
// 无 VSCODE_LIVE=1 时 skip。验收走通用 CDP：连接、枚举、role+name 点击、waitUntil exists、fill 录制。
// 禁止硬编码某一款 App 的聊天/编辑器 css。

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import { ScriptEditor } from '../src/editor/editor';
import { SCRIPT_SCHEMA } from '../src/types/step';
import type { Script } from '../src/types/step';
import { resolveAssetPath } from '../src/util/path';

const LIVE = process.env.VSCODE_LIVE === '1';
const PORT = Number(process.env.CDP_PORT ?? 9244);
const live = LIVE ? describe : describe.skip;

let adapter: PlaywrightCdpAdapter;
const report: string[] = [];

function reportPath(): string {
  const dir = resolveAssetPath('./reports/', import.meta.url);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return resolveAssetPath(`./reports/vscode-run-${new Date().toISOString().replace(/[:.]/g, '-')}.md`, import.meta.url);
}

beforeAll(async () => {
  if (!LIVE) return;
  adapter = new PlaywrightCdpAdapter();
  await adapter.connect({ port: PORT });
}, 40_000);

afterAll(async () => {
  if (!LIVE) return;
  writeFileSync(reportPath(), `# VS Code 真机\n\n${report.join('\n')}\n`);
  await adapter.disconnect().catch(() => undefined);
});

live('Electron 真机夹具：连接 / 导入 / 运行全部 / 通用 locator', () => {
  it('连接后能枚举 page 目标', () => {
    const targets = adapter.listTargets();
    report.push(`- targets: ${targets.length}`);
    targets.slice(0, 12).forEach((t) => report.push(`  - ${t.type} ${t.title}`));
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.some((t) => t.type === 'page')).toBe(true);
  });

  it('主窗口 snapshot 非空', async () => {
    const nodes = await adapter.snapshot();
    report.push(`- snapshot nodes: ${nodes.length}`);
    expect(nodes.length).toBeGreaterThan(0);
  });

  it('导入 wait 脚本并 runScript（运行全部）成功', async () => {
    const script: Script = {
      schema: SCRIPT_SCHEMA,
      app: { name: 'vscode', version: 'live' },
      steps: [{
        id: 'w1', type: 'wait', source: 'manual',
        params: { durationMs: 200 },
        control: { kind: 'sequence', name: '等待' },
      }],
    };
    const json = ScriptEditor.save(script);
    const loaded = ScriptEditor.load(json);
    await runScript(adapter, loaded);
    report.push('- runScript wait: ok');
    const viaPlayback = await adapter.playback(loaded);
    expect(viaPlayback.ok).toBe(true);
    report.push('- playback wait (runCli, 不重连 9222): ok');
  });

  it.skipIf(process.env.VSCODE_WORKSPACE_FIXTURE !== '1')('预置 README 工作区：click treeitem 会改 document.title', async () => {
    const before = String(await adapter.eval('document.title') ?? '');
    expect(before, 'start the fixture with another document active').not.toMatch(/README/i);
    await adapter.click({ role: 'treeitem', name: 'README.md' });
    const after = await vi.waitFor(async () => {
      const title = String(await adapter.eval('document.title') ?? '');
      expect(title).toMatch(/README/i);
      return title;
    }, { timeout: 8000 });
    report.push(`- title before=${before} after=${after}`);
    expect(after).toMatch(/README/i);
  }, 20_000);

  it.skipIf(process.env.VSCODE_WORKSPACE_FIXTURE !== '1')('预置 README 工作区：waitUntil 元素存在', async () => {
    const script: Script = {
      schema: SCRIPT_SCHEMA,
      app: { name: 'electron-fixture', version: 'live' },
      steps: [{
        id: 'wu1', type: 'waitUntil', source: 'manual',
        params: {
          timeoutMs: 8000,
          assertion: { kind: 'exists', locator: { role: 'treeitem', name: 'README.md' } },
        },
      }],
    };
    await runScript(adapter, script);
    report.push('- waitUntil exists treeitem README.md: ok');
  }, 20_000);

  it('受控 input：真实填充值与录制的最终值一致，失败不能吞掉', async () => {
    const main = adapter.listTargets().find(target => target.type === 'page');
    expect(main).toBeTruthy();
    adapter.selectTarget(main!.id);
    const id = `atg-live-record-${Date.now()}`;
    await adapter.eval(`(() => {
      const input = document.createElement('input'); input.id = ${JSON.stringify(id)};
      input.setAttribute('data-testid', ${JSON.stringify(id)});
      input.style.cssText = 'position:fixed;top:100px;left:100px;z-index:2147483647;background:white;color:black';
      document.body.append(input);
    })()`);
    try {
      adapter.startRecording();
      await adapter.fill({ testId: id }, 'atg-live-final');
      const events = await adapter.stopRecording();
      expect(events.filter(event => event.type === 'fill' && event.locator?.testId === id))
        .toEqual([expect.objectContaining({ target: main!.id, params: { value: 'atg-live-final' } })]);
      expect(await adapter.eval(`document.getElementById(${JSON.stringify(id)}).value`)).toBe('atg-live-final');
      report.push('- controlled input: actual value and captured final fill both verified');
    } finally {
      await adapter.stopRecording();
      await adapter.eval(`document.getElementById(${JSON.stringify(id)})?.remove()`);
    }
  }, 30_000);

  it('snapshot 节点带 rect（宽高为数）', async () => {
    const nodes = await adapter.snapshot();
    const withBox = nodes.find(n => n.rect && [n.rect.width, n.rect.height].every(Number.isFinite));
    expect(withBox).toBeTruthy();
    report.push(`- snapshot rect sample: ${JSON.stringify(withBox?.rect)}`);
  });
});

const scenarioLive = LIVE && process.env.VSCODE_WORKSPACE_FIXTURE === '1' ? describe : describe.skip;
scenarioLive('agent-generated-if：显式 LIVE + 预置工作区后才运行场景', () => {
  it('adapter.playback if/while 夹具', async () => {
    const port = PORT;
    const json = readFileSync(new URL('../scripts/fixtures/agent-generated-if.json', import.meta.url), 'utf8');
    const script = ScriptEditor.load(json);
    const a = new PlaywrightCdpAdapter();
    await a.connect({ port });
    try {
      const hasSettings = Boolean(await a.query({ role: 'treeitem', name: 'settings.json' }));
      const passes: string[] = [];
      const res = await a.playback(script, (id, status) => { if (status === 'pass') passes.push(id); });
      expect(passes.filter(id => id === 'agent-while-wait')).toHaveLength(2);
      const branch = passes.filter(id => id === 'agent-if-true-click' || id === 'agent-if-false-wait');
      expect(branch).toEqual([hasSettings ? 'agent-if-true-click' : 'agent-if-false-wait']);
      if (hasSettings) expect(String(await a.eval('document.title'))).toMatch(/settings\.json/i);
      report.push(`- agent-generated-if playback port=${port} ok=${res.ok} failed=${res.failedStepId ?? '-'}`);
      expect(res.ok).toBe(true);
    } finally {
      await a.disconnect().catch(() => undefined);
    }
  }, 40_000);
});
