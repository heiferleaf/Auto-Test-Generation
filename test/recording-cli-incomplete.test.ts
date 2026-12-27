import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { expect, it, onTestFinished, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { main } from '../src/cli-main';
import type { Step } from '../src/types/step';
import { JSDOM } from './helpers/dom';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { reportsMissingSubmitter } from './helpers/missing-submitter';

it('命令行录制遇到无法复现的表单提交时，返回失败且不覆盖已有完整稿', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'atg-cli-incomplete-'));
  const output = join(folder, 'recorded.json');
  onTestFinished(async () => { vi.restoreAllMocks(); await rm(folder, { recursive: true, force: true }); });
  let submits = 0;
  async function record(action: 'saved' | 'incomplete' | 'retry') {
    const { window } = new JSDOM(`<button data-testid="${action}">查看订单 ${action}</button>
      <button data-testid="other">其他订单</button><form><input data-testid="order"></form>`,
      { runScripts: 'outside-only' });
    window.document.addEventListener('submit', event => { event.preventDefault(); submits++; });
    let acted = false;
    prepareTransportConnection(async source => {
      const value = await window.eval(source);
      if (!acted && window.eval('window.__recActive && window.__recInstalled')) {
        acted = true;
        if (action === 'incomplete') {
          const input = window.document.querySelector('input')!;
          input.focus();
          input.value = 'new-order';
          input.dispatchEvent(new window.InputEvent('input', { bubbles: true }));
          input.blur();
          window.document.querySelector('form')!.requestSubmit();
        } else window.document.querySelector('button')!.click();
      }
      return value;
    });
    vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected extra connection'));
    const discover = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, init) => String(url).endsWith('/json')
      ? discover('http://127.0.0.1:9222/json', init) : Promise.resolve(Response.json({})));
    try {
      const code = await main(['record', '--port', '34781', '--out', output, '--wait-ms', '0']);
      if (action !== 'incomplete') {
        const steps: Step[] = JSON.parse(await readFile(output, 'utf8')).steps;
        expect(steps).toHaveLength(1);
        const [{ type, target, locator }] = steps;
        expect([type, target ?? 'main']).toEqual(['click', 'main']);
        if (locator?.role) expect(locator.role).toBe('button');
        const matches = [...window.document.querySelectorAll('button')].filter(button =>
          (!locator?.name || locator.name === button.textContent) &&
          (!locator?.text || locator.text === button.textContent) &&
          (!locator?.css || button.matches(locator.css)) &&
          (!locator?.testId || locator.testId === button.dataset.testid));
        expect(matches.map(button => button.dataset.testid)).toEqual([action]);
      }
      return code;
    }
    finally { window.close(); }
  }
  expect(await record('saved')).toBe(0);
  const saved = await readFile(output, 'utf8');
  const messages = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
  const status = await record('incomplete');
  expect(submits).toBe(1);
  expect.soft(status).toBeGreaterThan(0);
  const diagnostic = messages.flatMap(spy => spy.mock.calls).flat().join(' ');
  expect.soft(reportsMissingSubmitter(diagnostic), diagnostic).toBe(true);
  expect(await readFile(output, 'utf8')).toBe(saved);
  expect(await record('retry')).toBe(0);
});

function lossTarget(cutDuringStop = false) {
  const { window } = new JSDOM('<button data-testid="partial">本次操作</button>', { runScripts: 'outside-only' });
  onTestFinished(() => { window.close(); vi.restoreAllMocks(); });
  let stopRequested = false, lostAt = '';
  const active = () => window.eval('window.__recActive && window.__recInstalled');
  async function loseConnection() {
    const browser = await vi.mocked(chromium.connectOverCDP).mock.results[0].value;
    if (!browser.isConnected()) throw new Error('测试目标已经断开');
    lostAt = stopRequested ? '停录' : '等待';
    await browser.close();
  }
  prepareTransportConnection(async source => {
    const value = await window.eval(source);
    if (source.includes('/*atg-record-stop*/')) {
      stopRequested = true;
      // 页面已执行停用，回执尚未交给适配器。这一份有效回执不能掩盖中途断线。
      if (cutDuringStop && !lostAt) await loseConnection();
    }
    return value;
  });
  vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected extra connection'));
  const discover = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation((url, init) => String(url).endsWith('/json')
    ? discover('http://127.0.0.1:9222/json', init) : Promise.resolve(Response.json({})));
  return {
    loseConnection, lostAt: () => lostAt,
    async click() {
      await vi.waitFor(() => expect(active()).toBe(true), { timeout: 2500 });
      expect(stopRequested).toBe(false);
      window.document.querySelector('button')!.click();
    },
  };
}

it.each(['等待', '停录'])('命令行录制在%s期间断开连接，报告未完成且不写入旧稿', async phase => {
  const folder = await mkdtemp(join(tmpdir(), 'atg-cli-loss-'));
  onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const output = join(folder, 'orders.json');
  const saved = JSON.stringify({
    schema: 'electron-auto-test/step/v2', app: { name: '订单' },
    steps: [{ id: 'previous', type: 'click', source: 'recorded', locator: { testId: 'archived' } }],
  });
  await writeFile(output, saved);
  const target = lossTarget(phase === '停录');
  const messages = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
  const recording = main(['record', '--port', '34781', '--out', output, '--wait-ms', '600']);
  void recording.catch(() => {});
  let status: number;
  try {
    await target.click();
    if (phase === '等待') await target.loseConnection();
  } finally { status = await recording; }
  expect(target.lostAt()).toBe(phase);
  expect.soft(status).toBeGreaterThan(0);
  const diagnostic = messages.flatMap(spy => spy.mock.calls).flat().join(' ');
  expect.soft(diagnostic).toMatch(/录制(?:不完整|未完成|中断|不全)|未收齐|未完整录制|RECORDING[_ ]INCOMPLETE/i);
  expect(await readFile(output, 'utf8')).toBe(saved);
});

it('连接丢失后，直接调用适配器仍能读到断开前已交付的历史', async () => {
  const target = lossTarget();
  const adapter = new PlaywrightCdpAdapter();
  const received: unknown[] = [];
  try {
    await adapter.connect({ port: 34781 });
    adapter.startRecording(event => received.push(event));
    await target.click();
    await vi.waitFor(() => expect(received).toMatchObject([
      { type: 'click', target: 'main', locator: { testId: 'partial' } },
    ]), { timeout: 2500 });
    const before = structuredClone(received);
    await target.loseConnection();
    expect(adapter.getConnectionState().connected).toBe(false);
    expect(await adapter.stopRecording()).toEqual(before);
  } finally { await adapter.disconnect(); }
});
