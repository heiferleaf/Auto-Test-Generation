// 通过生产桥、Recorder、脚本 I/O 验证一次录制与回放。
import { deepStrictEqual, ok } from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { chromium } from 'playwright';
import { tsImport } from 'tsx/esm/api';

const { RpcClient } = await tsImport('../src/transport/rpc-client.ts', import.meta.url);
const { Recorder } = await tsImport('../src/recorder/recorder.ts', import.meta.url);
const { importScript, exportScript } = await tsImport('../src/script/io.ts', import.meta.url);
const { decodePng } = await tsImport('../src/executor/png-decoder.ts', import.meta.url);
const { recordReplayForm } = await tsImport('./fixtures/record-replay-form.ts', import.meta.url);

const { attachKernelBridge } = await tsImport('../src/ui/bridge-server.ts', import.meta.url);
const { PlaywrightCdpAdapter } = await tsImport('../src/cdp/adapter.ts', import.meta.url);
const port = Number(process.env.CDP_PORT);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请用 CDP_PORT 显式指定受控测试实例');
const server = createServer();
const adapter = new PlaywrightCdpAdapter();
const bridge = attachKernelBridge(server, port, adapter);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const rpc = new RpcClient('ws://127.0.0.1:' + server.address().port + '/kernel-ws', { createSocket: address => new WebSocket(address), requestTimeoutMs: 30_000 });
const call = (name, ...args) => rpc.call(name, args);

let browser;
try {
  await call('connect', { port });
  const state = await call('session.state');
  deepStrictEqual(state.connectedPort, port);
  const form = recordReplayForm(await call('listTargets'));
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  let page;
  for (const candidate of browser.contexts().flatMap(context => context.pages())) {
    const session = await candidate.context().newCDPSession(candidate);
    try {
      if ((await session.send('Target.getTargetInfo')).targetInfo.targetId === form.target) { page = candidate; break; }
    } finally { await session.detach(); }
  }
  ok(page, '桥与真实软件必须指向同一个原生 Page');
  await call('selectTarget', form.target);
  await call('eval', form.mount);
  try {
    const shot = await call('screenshot', { target: form.target });
    const image = decodePng(Buffer.from(shot.__base64, 'base64'), '工作台截图');
    ok(image.width > 0 && image.height > 0);
    await call('startRecording');
    await page.getByTestId(form.input.testId).fill(form.text);
    await page.getByTestId(form.button.testId).click();
    const events = await call('stopRecording');
    form.checkSteps(events);
    form.checkResult(await call('eval', form.read));
    const recorder = new Recorder();
    events.forEach(event => recorder.record(event));
    const script = importScript(exportScript(recorder.buildScript({ name: '受控表单' })));
    form.checkSteps(script.steps);
    await call('eval', form.reset);
    form.checkReset(await call('eval', form.read));
    const result = await call('playback', script);
    deepStrictEqual(result, { ok: true });
    form.checkResult(await call('eval', form.read));
    console.log(JSON.stringify({ target: form.target, shot: [image.width, image.height], steps: script.steps.map(step => step.type), result, clicks: 1 }));
  } finally { await page.evaluate(form.remove); }
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  rpc.close();
  // The private bridge releases a recording when its owning socket closes.
  const deadline = Date.now() + 10_000;
  while (bridge.getState().mode === 'recording' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  try { await bridge.close(); }
  finally {
    try { await new Promise(resolve => server.close(resolve)); }
    finally {
      try { await adapter.disconnect(); }
      finally { await browser?.close(); }
    }
  }
}
