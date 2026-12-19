import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { Recorder } from '../src/recorder/recorder';
import { runCli } from '../src/cli';

describe.skipIf(process.env.CODEBUDDY_LIVE !== '1')('CodeBuddy controlled recording and replay', () => {
  const adapter = new PlaywrightCdpAdapter();
  beforeAll(async () => {
    const port = Number(process.env.CDP_PORT ?? process.env.CODEBUDDY_PORT);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Provide the controlled CodeBuddy CDP port');
    await adapter.connect({ port });
  }, 30_000);
  afterAll(async () => { await adapter.disconnect(); });

  it('records fill then click, then replays exactly one submission with the recorded value', async () => {
    const requested = process.env.LIVE_TARGET_ID;
    const pages = adapter.listTargets().filter(target => target.type === 'page' && (!requested || target.id === requested));
    expect(pages, 'provide LIVE_TARGET_ID when the controlled process has multiple pages').toHaveLength(1);
    const main = pages[0];
    adapter.selectTarget(main.id);
    const id = 'atg-record-' + randomUUID();
    const inputId = id + '-input';
    const buttonId = id + '-button';
    const boxNode = `document.getElementById(${JSON.stringify(id)})`;
    await adapter.eval(`(() => {
      if (${boxNode}) throw new Error('Fixture id already in use');
      const box = document.createElement('div'); box.id = ${JSON.stringify(id)};
      box.style.cssText = 'position:fixed;top:20px;left:20px;z-index:2147483647;background:white;padding:8px';
      const input = document.createElement('input'); input.dataset.testid = ${JSON.stringify(inputId)};
      input.setAttribute('aria-label', input.dataset.testid);
      const button = document.createElement('button'); button.dataset.testid = ${JSON.stringify(buttonId)};
      button.setAttribute('aria-label', button.dataset.testid); button.textContent = button.dataset.testid;
      box.dataset.submissions = '[]';
      button.onclick = () => { box.dataset.submissions = JSON.stringify([...JSON.parse(box.dataset.submissions), input.value]); };
      box.append(input, button); document.body.appendChild(box);
    })()`);
    const submissions = () => adapter.eval(`JSON.parse(${boxNode}.dataset.submissions)`);
    try {
      adapter.startRecording();
      await vi.waitFor(async () => expect(await adapter.eval('!!window.__recInstalled && !!window.__recActive')).toBe(true));
      await adapter.fill({ testId: inputId }, '你好');
      await adapter.click({ testId: buttonId });
      const events = await adapter.stopRecording();
      expect(events).toEqual([
        expect.objectContaining({ target: main.id, type: 'fill', params: { value: '你好' }, locator: expect.objectContaining({ name: inputId, testId: inputId }) }),
        expect.objectContaining({ target: main.id, type: 'click', locator: expect.objectContaining({ name: buttonId, testId: buttonId }) }),
      ]);
      expect(await submissions()).toEqual(['你好']);
      await adapter.eval(`(() => {
        const box = ${boxNode};
        box.querySelector('input').value = ''; box.dataset.submissions = '[]';
      })()`);
      const recorder = new Recorder();
      for (const event of events) recorder.record(event);
      const result = await runCli({ adapter, script: recorder.buildScript({ name: 'CodeBuddy' }) });
      expect(result.ok).toBe(true);
      expect(await submissions()).toEqual(['你好']);
    } finally {
      try { await adapter.stopRecording(); }
      finally { await adapter.eval(`${boxNode}?.remove()`); }
    }
  }, 30_000);
});
