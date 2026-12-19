import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { UnconfirmedClickError } from '../src/cdp/click-handler';
import { runCli } from '../src/cli';
import { createMcpServer } from '../src/mcp/server';
import { createLiveSession } from '../src/mcp/session';
import type { RunResultWithProgress } from '../src/types/run';
import type { Assertion, Script, Step } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { JSDOM } from './helpers/dom';

const pending: Assertion = { kind: 'exists', locator: { css: '#pending' } };
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const draft = (...steps: Step[]): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: 'Invoice queue' }, steps,
});
function repeat(control: { loopCount?: number; condition?: Assertion }, ...children: Step[]): Step {
  return { id: 'process', type: 'repeat', source: 'agent', control: { kind: 'while', ...control }, children };
}

// Only the application event handler consumes invoices. Keep its ledger independent of progress reports.
function queue(size: number) {
  const { window } = new JSDOM(`
    <ol>${'<li class="invoice"></li>'.repeat(size)}</ol>
    <button id="submit">Submit</button><button id="cancel">Cancel</button>
    <button id="finish">Finish</button><button id="begin">Begin</button>
  `, { runScripts: 'outside-only' });
  onTestFinished(() => window.close());
  const { document } = window;
  document.querySelector('.invoice')?.setAttribute('id', 'pending');
  const events: string[] = [];
  for (const button of document.querySelectorAll('button')) {
    button.onclick = () => {
      events.push(button.id);
      if (button.id === 'submit') {
        document.querySelector('#pending')?.remove();
        document.querySelector('.invoice')?.setAttribute('id', 'pending');
      }
    };
  }

  const unexpected = () => { throw new Error('Unexpected adapter call'); };
  const adapter: BridgeAdapter = {
    connect: vi.fn(async () => {}), disconnect: async () => {},
    listTargets: () => [], selectTarget: unexpected,
    eval: async code => window.eval(code),
    query: async locator => {
      events.push('read ' + locator.css);
      return document.querySelector(locator.css!);
    },
    click: async locator => document.querySelector<HTMLButtonElement>(locator.css!)!.click(),
    playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId }),
    screenshot: async () => Buffer.from('scene'), captureClickScene: async () => Buffer.from('before'),
    fill: unexpected, select: unexpected, hover: unexpected, wait: unexpected, snapshot: unexpected,
    startPick: unexpected, cancelPick: unexpected, startRecording: unexpected, stopRecording: unexpected,
    locateVisual: unexpected,
  };
  return { adapter, events, remaining: () => document.querySelectorAll('.invoice').length };
}

// Keep the SDK and shared workbench WebSocket path real, including JSON, preflight and run ownership.
async function connect(adapter: BridgeAdapter) {
  const http = createServer();
  const bridge = attachKernelBridge(http, undefined, adapter);
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const workbenchUrl = 'http://127.0.0.1:' + (http.address() as AddressInfo).port;
  const session = createLiveSession(undefined, { workbenchUrl });
  const server = createMcpServer(session);
  const client = new Client({ name: 'conditional-loop', version: '1' });
  const [local, remote] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => {
    await client.close();
    await server.close();
    await session.dispose();
    await bridge.close();
    await new Promise<void>(resolve => http.close(() => resolve()));
  });
  await server.connect(remote);
  await client.connect(local);
  async function call(name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const payload = Array.isArray(result.content) && result.content[0];
    if (payload?.type !== 'text') throw new Error('Missing MCP text response');
    if (result.isError) throw new Error(payload.text);
    return JSON.parse(payload.text);
  }
  async function run(authored: Script, fromStepId?: string): Promise<RunResultWithProgress> {
    const script = await call('script.import', { json: JSON.stringify(authored) });
    expect(script.steps).toEqual(authored.steps);
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    expect(bridge.getState().script?.steps).toEqual(authored.steps);
    const result = await call('actions.execute_steps', { script, fromStepId, includeProgress: true });
    expect(result.runId).toEqual(expect.any(String));
    expect(bridge.getState().run).toMatchObject({ id: result.runId, steps: result.progress });
    return result;
  }
  return { run, call, state: bridge.getState };
}

describe('bounded conditional loops through MCP', () => {
  it('checks before the first action, skips a false body and continues after the loop', async () => {
    const { adapter, events } = queue(0);
    const { run } = await connect(adapter);
    const result = await run(draft(repeat({ condition: pending, loopCount: 3 }, click('submit')), click('finish')));
    expect(events).toEqual(['read #pending', 'finish']);
    expect(result).toMatchObject({ ok: true, progress: { process: 'pass', finish: 'pass' } });
    expect(result.progress).not.toHaveProperty('submit');
  });

  it('checks again after each chosen branch, stops on the first false and records only visited actions', async () => {
    const { adapter, events, remaining } = queue(2);
    const { run } = await connect(adapter);
    const branch: Step = {
      id: 'choose', type: 'assert', source: 'agent',
      control: { kind: 'if', condition: { kind: 'exists', locator: { css: '#cancelled' } } },
      children: [click('cancel'), click('submit')],
    };
    const result = await run(draft(repeat({ condition: pending, loopCount: 5 }, branch), click('finish')));
    expect(events).toEqual([
      'read #pending', 'read #cancelled', 'submit',
      'read #pending', 'read #cancelled', 'submit',
      'read #pending', 'finish',
    ]);
    expect(remaining()).toBe(0);
    expect(result).toMatchObject({ ok: true, progress: { process: 'pass', choose: 'pass', submit: 'pass', finish: 'pass' } });
    expect(result.progress).not.toHaveProperty('cancel');
  });

  it('rejects an incomplete condition inside an unselected branch before any previous action', async () => {
    const { adapter, events } = queue(1);
    const { run, state } = await connect(adapter);
    const conditional: Step = {
      id: 'choose', type: 'assert', source: 'agent', control: { kind: 'if', condition: pending },
      children: [click('submit'), repeat({ condition: { kind: 'exists' }, loopCount: 0 }, click('cancel'))],
    };
    await expect(run(draft(click('begin'), conditional))).rejects.toThrow(/condition|locator/);
    expect(events).toEqual([]);
    expect(adapter.connect).not.toHaveBeenCalled();
    expect(state().run).toBeUndefined();
  });

  it.each([
    { control: { loopCount: 0, condition: pending }, expected: [] },
    { control: { condition: pending }, expected: ['read #pending', 'submit'] },
    { control: { loopCount: 2, condition: pending }, expected: ['read #pending', 'submit', 'read #pending', 'submit'] },
    { control: { loopCount: 2 }, expected: ['submit', 'submit'] },
  ])('respects $control without evaluating after the bound', async ({ control, expected }) => {
    const { adapter, events } = queue(3);
    const { run } = await connect(adapter);
    const result = await run(draft(repeat(control, click('submit')), click('finish')));
    expect(events).toEqual([...expected, 'finish']);
    expect(result.ok).toBe(true);
    expect(result.progress.submit).toBe(expected.length ? 'pass' : undefined);
    expect(result.progress.process).toBe(expected.includes('read #pending') ? 'pass' : undefined);
  });

  it('attributes a broken second condition read to the loop and never dispatches the next action', async () => {
    const { adapter, events, remaining } = queue(2);
    const { run, state } = await connect(adapter);
    const read = adapter.query;
    adapter.query = async locator => {
      const hit = await read(locator);
      if (remaining() === 1) throw new Error('Invoice queue disconnected');
      return hit;
    };
    const result = await run(draft(repeat({ condition: pending, loopCount: 4 }, click('submit')), click('finish')));
    expect(events).toEqual(['read #pending', 'submit', 'read #pending']);
    expect(result).toMatchObject({
      ok: false, failedStepId: 'process', error: expect.stringContaining('Invoice queue disconnected'),
      progress: { process: 'fail', submit: 'pass' },
    });
    expect(result.progress).not.toHaveProperty('finish');
    expect(state().run?.failure?.stepId).toBe('process');
  });

  it('does not repeat a submission after losing its acknowledgement', async () => {
    const { adapter, events } = queue(3);
    const { run, state } = await connect(adapter);
    const submit = adapter.click;
    adapter.click = async locator => {
      await submit(locator);
      throw new UnconfirmedClickError(new Error('Receipt timeout'));
    };
    const result = await run(draft(repeat({ condition: pending, loopCount: 3 }, click('submit')), click('finish')));
    expect(events).toEqual(['read #pending', 'submit']);
    expect(result).toMatchObject({ ok: false, failedStepId: 'submit', progress: { submit: 'fail' } });
    expect(result.error).toContain('Receipt timeout');
    expect(result.progress).not.toHaveProperty('finish');
    expect(state().run?.status).toBe('unknown');
  });

  it('does not bypass a false condition to reach an explicitly requested body action', async () => {
    const { adapter, events } = queue(0);
    const { run } = await connect(adapter);
    const result = await run(draft(repeat({ condition: pending, loopCount: 3 }, click('submit')), click('finish')), 'submit');
    expect(events).toEqual(['read #pending']);
    expect(result.ok).toBe(false);
    expect(result.progress).not.toHaveProperty('submit');
    expect(result.progress).not.toHaveProperty('finish');
  });

  it('leaves skipped loops untouched when starting after them', async () => {
    const { adapter, events } = queue(1);
    const { run } = await connect(adapter);
    const result = await run(draft(repeat({ condition: pending, loopCount: 3 }, click('submit')), click('finish')), 'finish');
    expect(events).toEqual(['finish']);
    expect(result).toMatchObject({ ok: true, progress: { finish: 'pass' } });
    expect(result.progress).not.toHaveProperty('submit');
  });
});

it.skipIf(process.env.CONDITIONAL_LOOP_LIVE !== '1')(
  'uses trusted Chrome clicks and stops sending invoices when the queue empties', async () => {
    // The temporary profile and browser belong to this test. Read only this instance's OS-assigned port.
    const context = await chromium.launchPersistentContext('', {
      executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true, args: ['--enable-automation', '--remote-debugging-port=0'],
    });
    const adapter = new PlaywrightCdpAdapter();
    try {
      const page = context.pages()[0];
      const cdp = await context.newCDPSession(page);
      const { arguments: args } = await cdp.send('Browser.getBrowserCommandLine');
      await cdp.detach();
      const profile = args.find(arg => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
      if (!profile) throw new Error('Cannot identify the isolated Chrome profile');
      const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0]);
      await page.setContent(`
        <title>Invoice queue</title>
        <ol><li>One</li><li>Two</li></ol><button id="submit">Submit</button><button id="finish">Finish</button>
        <output></output>
        <script>
          for (const button of document.querySelectorAll('button')) {
            button.onclick = event => {
              document.querySelector('output').textContent += (event.isTrusted ? button.id : 'synthetic') + ' ';
              if (button.id === 'submit') document.querySelector('li')?.remove();
            };
          }
        </script>
      `);
      const { run, call } = await connect(adapter);
      await call('app.connect', { port });
      const script = draft(repeat({
        condition: { kind: 'exists', locator: { css: 'li:first-child' } }, loopCount: 4,
      }, click('submit')), click('finish'));
      const first = await run(script);
      expect(first.ok, first.error).toBe(true);
      expect(await page.locator('output').textContent()).toBe('submit submit finish ');
      expect(await page.locator('li').count()).toBe(0);
      expect(first).toMatchObject({ ok: true, progress: { process: 'pass', submit: 'pass', finish: 'pass' } });

      // The empty queue is the precondition for a second run. Its receipt cannot reuse the first submission.
      const second = await run(script);
      expect(second.runId).not.toBe(first.runId);
      expect(second).toMatchObject({ ok: true, progress: { process: 'pass', finish: 'pass' } });
      expect(second.progress).not.toHaveProperty('submit');
      expect(await page.locator('output').textContent()).toBe('submit submit finish finish ');
    } finally {
      try { await adapter.disconnect(); } finally { await context.close(); }
    }
  }, 30_000,
);

function nestedQueue(depth: number) {
  let body: Step = click('submit');
  const reads: string[] = [];
  const groups: string[] = [];
  for (let i = depth - 1; i >= 0; i--) {
    const css = '#pending:not(.processed-' + i + ')';
    const condition: Assertion = { kind: 'exists', locator: { css } };
    const id = 'level-' + i;
    reads.unshift('read ' + css);
    groups.unshift(id);
    body = i % 2 === 0
      ? { ...repeat({ condition, loopCount: 1 }, body), id }
      : { id, type: 'assert', source: 'agent', control: { kind: 'if', condition },
          children: [body, click('cancel-' + i)] };
  }
  const unrelated = repeat({ condition: { kind: 'exists', locator: { css: '#begin' } }, loopCount: 1 }, click('begin'));
  return { script: draft(unrelated, body, click('finish')), reads, groups };
}

it('reads only the selected ancestors once when starting at a deeply nested leaf through MCP', async () => {
  const { adapter, events, remaining } = queue(1);
  const { run } = await connect(adapter);
  const { script, reads, groups } = nestedQueue(12);
  const result = await run(script, 'submit');
  expect(events).toEqual([...reads, 'submit', 'finish']);
  expect(remaining()).toBe(0);
  expect(result.ok).toBe(true);
  expect(result.progress).toEqual(Object.fromEntries([...groups, 'submit', 'finish'].map(id => [id, 'pass'])));
});

// Count observable property reads in-process. JSON would replace the getters with plain values.
async function countIdReads(depth: number) {
  const { adapter, events } = queue(1);
  const { script, reads } = nestedQueue(depth);
  let count = 0;
  function instrument(step: Step) {
    const id = step.id;
    Object.defineProperty(step, 'id', { enumerable: true, get: () => { count++; return id; } });
    step.children?.forEach(instrument);
  }
  script.steps.forEach(instrument);
  const result = await runCli({ adapter, script, fromStepId: 'submit' });
  expect(result.ok).toBe(true);
  expect(events).toEqual([...reads, 'submit', 'finish']);
  return count;
}

it('keeps start-step lookup near linear as the number of nested controls doubles', async () => {
  const shallow = await countIdReads(64);
  const deep = await countIdReads(128);
  expect(shallow).toBeGreaterThan(0);
  expect(deep).toBeLessThan(shallow * 3);
});
