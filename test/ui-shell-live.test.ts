// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import WebSocket from 'ws';
import type { RpcSocket } from '../src/transport/rpc-client';
import { WsKernel } from '../src/ui/ws-kernel';
import { attachKernelBridge } from '../src/ui/bridge-server';
import { UiShell } from '../src/ui/shell';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { recordReplayForm } from '../scripts/fixtures/record-replay-form';

const live = process.env.CODEBUDDY_LIVE === '1' ? describe : describe.skip;
live('工作台壳录制并回放导入的脚本', () => {
  it('在实际目标上保留输入和点击，导入后再次执行且只点击一次', async () => {
    const adapter = new PlaywrightCdpAdapter();
    const port = Number(process.env.CODEBUDDY_PORT ?? 9222);
    const server = createServer();
    const bridge = attachKernelBridge(server, port, adapter);
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('测试工作台没有 TCP 端口');
    const kernel = new WsKernel(`ws://127.0.0.1:${address.port}/kernel-ws`, { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    const shell = new UiShell({ kernel, mount: document.createElement('div') });
    try {
      await shell.connect({ port });
      expect(shell.isConnected()).toBe(true);
      const form = recordReplayForm(adapter.listTargets());
      adapter.selectTarget(form.target);
      await adapter.eval(form.mount);
      try {
        await shell.startRecording();
        try {
          expect(shell.isRecording()).toBe(true);
          await adapter.fill(form.input, form.text);
          await adapter.click(form.button);
        } finally { await shell.stopRecording(); }
        expect(shell.isRecording()).toBe(false);
        const recorded = shell.getScript().steps;
        form.checkSteps(recorded);
        form.checkResult(await adapter.eval(form.read));
        const exported = shell.exportScript();
        shell.importScript(exported);
        expect(shell.getScript().steps).toEqual(recorded);
        await adapter.eval(form.reset);
        form.checkReset(await adapter.eval(form.read));
        expect(await shell.playback()).toEqual({ ok: true });
        form.checkResult(await adapter.eval(form.read));
      } finally { await adapter.eval(form.remove); }
    } finally {
      kernel.close();
      await bridge.close();
      await adapter.disconnect();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 30_000);
});
