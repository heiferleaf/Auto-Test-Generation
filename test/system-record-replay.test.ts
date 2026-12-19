import { describe, expect, it } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { Recorder } from '../src/recorder/recorder';
import { importScript, exportScript } from '../src/script/io';
import { runCli } from '../src/cli';
import { recordReplayForm } from '../scripts/fixtures/record-replay-form';

const live = process.env.CODEBUDDY_LIVE === '1' ? describe : describe.skip;
live('S4 录制、导出、导入和回放', () => {
  it('重新导入的两个动作在原目标各生效一次', async () => {
    const adapter = new PlaywrightCdpAdapter();
    await adapter.connect({ port: Number(process.env.CODEBUDDY_PORT ?? 9222) });
    try {
      const form = recordReplayForm(adapter.listTargets());
      adapter.selectTarget(form.target);
      await adapter.eval(form.mount);
      try {
        adapter.startRecording();
        let events;
        try {
          await adapter.fill(form.input, form.text);
          await adapter.click(form.button);
        } finally {
          events = await adapter.stopRecording();
        }
        form.checkSteps(events);
        const recorder = new Recorder();
        events.forEach(event => recorder.record(event));
        const script = recorder.buildScript({ name: '受控表单' });
        const imported = importScript(exportScript(script));
        form.checkSteps(imported.steps);
        expect(imported.steps).toEqual(script.steps);
        form.checkResult(await adapter.eval(form.read));
        await adapter.eval(form.reset);
        form.checkReset(await adapter.eval(form.read));
        expect(await runCli({ adapter, script: imported })).toEqual({ ok: true });
        form.checkResult(await adapter.eval(form.read));
      } finally { await adapter.eval(form.remove); }
    } finally { await adapter.disconnect(); }
  }, 30_000);
});
