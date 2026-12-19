// Opt-in live check: node test/fixtures/remote-ack-replay.mjs [project-root]
// ATG_CHROME_PATH can point to an existing Chrome/Chromium executable.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join, resolve } from 'node:path';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { WebSocket, WebSocketServer } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = resolve(process.argv[2] ?? fileURLToPath(new URL('../../', import.meta.url)));
const require = createRequire(join(root, 'package.json'));
const tsx = pathToFileURL(require.resolve('tsx')).href;
const evidence = join(root, 'test', 'reports', 'commit-ack', 'result.json');
const installedChrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const chrome = process.env.ATG_CHROME_PATH || (existsSync(installedChrome) ? installedChrome : chromium.executablePath());
const report = { cases: [], received: [], writes: 0, ports: {}, cleanup: {}, result: 'running' };
const cleanup = [];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const origin = port => 'http://127.0.0.1:' + port;
const websocket = port => 'ws://127.0.0.1:' + port + '/kernel-ws';
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
async function closeServer(server) {
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await closed;
}
async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}
// A refused TCP connection is closure evidence. A timeout or malformed HTTP response is not.
async function confirmClosed(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const finish = error => {
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket.once('connect', () => finish(new Error('Port ' + port + ' still accepts connections')));
    socket.once('error', error => finish(error.code === 'ECONNREFUSED' ? undefined : error));
    socket.setTimeout(1000, () => finish(new Error('Timed out checking port ' + port)));
  });
}
async function until(read, description, ms = 10000) {
  const deadline = Date.now() + ms;
  do {
    const value = await read();
    if (value) return value;
    await pause(25);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for ' + description);
}
function parseTool(response) {
  const text = response.content[0].text;
  if (response.isError) return { kind: 'tool-error', text };
  return { kind: 'tool-result', data: JSON.parse(text) };
}
const compressError = error => ({ kind: 'client-error', code: error.code, text: error.message });
const pageTitle = 'Private commit ack fixture';
const targetHtml = `<!doctype html>
  <title>${pageTitle}</title>
  <button data-testid="submit">Submit once</button>
  <output data-testid="receipt">Waiting</output>
  <span data-testid="gate">Closed</span>
  <script>
    window.clicks = 0;
    document.querySelector('button').onclick = async () => {
      window.clicks++;
      const receipt = await fetch('/writes', { method: 'POST' });
      document.querySelector('output').textContent = 'Receipt ' + await receipt.text();
    };
  </script>`;
const modes = ['bridge-close-after-write', 'client-deadline-before-ack', 'stdio-graceful-after-write', 'stdio-terminated-after-write'];

try {
  const fixture = createServer((req, res) => {
    if (req.url === '/writes' && req.method === 'POST') {
      res.end(String(++report.writes));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(targetHtml);
  });
  const fixturePort = await listen(fixture);
  report.ports.fixture = fixturePort;
  cleanup.push(() => closeServer(fixture));
  const targetPort = await freePort();
  const targetBrowser = await chromium.launch({ executablePath: chrome, headless: true, args: ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=' + targetPort] });
  cleanup.push(() => targetBrowser.close());
  const target = await targetBrowser.newPage();
  await target.goto(origin(fixturePort));
  const initialList = await (await fetch(origin(targetPort) + '/json/list')).json();
  const ownedTarget = initialList.find(entry => entry.type === 'page' && entry.url === target.url());
  assert(ownedTarget, 'Only connect to the newly launched fixture window');
  report.ports.target = targetPort;
  const uiPort = await freePort();
  const uiServer = spawn(process.execPath, ['--import', tsx, join(root, 'src/ui/serve.ts')], { cwd: root, env: { ...process.env, CDP_PORT: String(targetPort), UI_PORT: String(uiPort) }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  const collectLog = part => { logs = (logs + String(part)).slice(-5000); };
  uiServer.stdout.on('data', collectLog);
  uiServer.stderr.on('data', collectLog);
  let spawnError;
  uiServer.once('error', error => { spawnError = error; });
  cleanup.push(async () => {
    if (uiServer.pid && uiServer.exitCode === null && uiServer.signalCode === null) {
      const done = once(uiServer, 'exit', { signal: AbortSignal.timeout(5000) });
      uiServer.kill();
      await done;
    }
  });
  await until(() => {
    if (spawnError) throw spawnError;
    if (uiServer.exitCode !== null || uiServer.signalCode !== null) throw new Error('Workbench exited: ' + logs);
    return logs.includes('http://localhost:' + uiPort + ' ');
  }, 'owned workbench startup');
  report.ports.workbench = uiPort;
  const uiBrowser = await chromium.launch({ executablePath: chrome, headless: true });
  cleanup.push(() => uiBrowser.close());
  const ui = await uiBrowser.newPage();
  ui.setDefaultTimeout(8000);
  await ui.goto(origin(uiPort) + '/?live=1&cdp=' + targetPort);
  await ui.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
  const proxy = createServer(async (req, res) => {
    if (req.url !== '/health') { res.writeHead(404).end(); return; }
    try {
      const source = await fetch(origin(uiPort) + '/health', { signal: AbortSignal.timeout(3000) });
      res.writeHead(source.status, { 'Content-Type': 'application/json' });
      res.end(await source.text());
    } catch {
      res.writeHead(502).end();
    }
  });
  const sockets = new WebSocketServer({ server: proxy, path: '/kernel-ws' });
  const proxyPort = await listen(proxy);
  report.ports.proxy = proxyPort;
  cleanup.push(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise(resolve => sockets.close(resolve));
    await closeServer(proxy);
  });
  const pairs = [];
  let holdReply = false;
  let heldReply;
  sockets.on('connection', peer => {
    const upstream = new WebSocket(websocket(uiPort));
    const pair = { peer, ordinal: pairs.length + 1 };
    pairs.push(pair);
    const pending = [];
    const methods = new Map();
    peer.on('message', data => {
      const raw = String(data);
      const req = JSON.parse(raw);
      report.received.push({ connection: pair.ordinal, method: req.method });
      methods.set(req.id, req.method);
      if (upstream.readyState === WebSocket.OPEN) upstream.send(raw);
      else pending.push(raw);
    });
    upstream.on('open', () => { for (const raw of pending) upstream.send(raw); });
    upstream.on('message', data => {
      const raw = String(data);
      const msg = JSON.parse(raw);
      const method = methods.get(msg.id);
      methods.delete(msg.id);
      if (method === 'playback' && holdReply) {
        holdReply = false;
        heldReply = { message: msg, deliver: () => peer.send(raw) };
        return;
      }
      if (peer.readyState === WebSocket.OPEN) peer.send(raw);
    });
    upstream.on('error', () => peer.terminate());
    peer.on('error', () => upstream.terminate());
    peer.on('close', () => upstream.terminate());
    upstream.on('close', () => peer.terminate());
  });

  async function newClient() {
    const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', tsx, join(root, 'src/mcp/main.ts')], cwd: root, stderr: 'pipe' });
    const client = new Client({ name: 'private-commit-ack-observer', version: '1' });
    cleanup.push(() => client.close());
    await client.connect(transport);
    const call = (name, args, timeout = 20000) => client.callTool({ name, arguments: args }, undefined, { timeout }).then(parseTool, compressError);
    const started = await call('workbench.start', { port: proxyPort, cdpPort: targetPort });
    assert.equal(started.data?.reused, true);
    return { client, call, transport };
  }
  let { client, call, transport } = await newClient();
  assert.equal((await call('app.connect', { port: targetPort })).data.port, targetPort);
  const targets = (await call('app.list_targets', {})).data;
  const targetInfo = targets.find(entry => entry.id === ownedTarget.id);
  assert(targetInfo && targetInfo.title === pageTitle, 'MCP target must match the fixture CDP identity and title');
  report.target = { id: targetInfo.id, title: targetInfo.title };
  const counts = async () => ({
    writes: report.writes,
    clicks: await target.evaluate(() => window.clicks),
    playbackRequests: report.received.filter(request => request.method === 'playback').length,
  });
  for (const [i, mode] of modes.entries()) {
    const n = i + 1;
    const step = 'write-' + n;
    const gate = 'read-' + n;
    const sequence = [
      { id: step, type: 'click', source: 'agent', target: targetInfo.id, locator: { testId: 'submit' } },
      { id: gate, type: 'waitUntil', source: 'agent', target: targetInfo.id, params: { timeoutMs: 18000, assertion: { kind: 'textContains', locator: { testId: 'gate' }, value: 'Release ' + n } } },
    ];
    const script = { schema: 'electron-auto-test/step/v2', app: { name: pageTitle }, steps: sequence };
    assert.equal((await call('script.open', { script })).data.opened, true);
    await ui.locator('[data-cfg-node="' + step + '"]').waitFor();
    const late = mode === 'client-deadline-before-ack';
    holdReply = late;
    let settled = false;
    const sent = call('actions.execute_steps', { script }, late ? 5000 : 20000).then(outcome => {
      settled = true;
      return outcome;
    });
    await until(async () => report.writes === n && await target.getByTestId('receipt').innerText() === 'Receipt ' + n, 'visible receipt');
    const stateDuring = await counts();
    assert.deepEqual(stateDuring, { writes: n, clicks: n, playbackRequests: n });
    assert.equal(settled, false, 'The client must still be awaiting the write when the fault is injected');
    if (mode === 'bridge-close-after-write') pairs.at(-1).peer.terminate();
    if (mode === 'stdio-graceful-after-write') await client.close();
    if (mode === 'stdio-terminated-after-write') {
      const ownedPid = transport.pid;
      assert(Number.isInteger(ownedPid) && ownedPid > 0);
      process.kill(ownedPid);
    }
    const releaseGate = () => target.getByTestId('gate').evaluate((el, value) => { el.textContent = value; }, 'Release ' + n);
    if (late) {
      await releaseGate();
      await until(() => heldReply, 'captured successful playback ACK');
      assert.equal(heldReply.message.ok, true);
      assert.equal(heldReply.message.result?.ok, true);
      assert.equal(settled, false, 'A successful business result must already exist before the client deadline');
    }
    const observed = await sent;
    if (mode.startsWith('stdio-')) ({ client, call, transport } = await newClient());
    if (late) {
      heldReply.deliver();
      heldReply = undefined;
    }
    const readText = () => call('assert.run', { kind: 'textContains', locator: { testId: 'receipt' }, value: 'Receipt ' + n });
    const earlyText = await readText();
    const snapshot = await call('page.snapshot', {});
    const receipt = snapshot.data?.find(node => node.testId === 'receipt' && node.visible);
    assert.equal(receipt?.text, 'Receipt ' + n, JSON.stringify(snapshot));
    if (!late) await releaseGate();
    await ui.locator('[data-cfg-node="' + gate + '"][data-cfg-status="pass"]').waitFor();
    await ui.reload();
    await ui.locator('[data-cfg-node="' + gate + '"][data-cfg-status="pass"]').waitFor();
    const recovered = await readText();
    assert.equal(recovered.data?.passed, true, JSON.stringify(recovered));
    const stateAfter = await counts();
    report.cases.push({ mode, observed, stateDuring, stateAfter, earlyText, snapshotReceipt: receipt.text, readReceipt: recovered.data, refreshedFinalStep: 'pass' });
    assert.deepEqual(stateAfter, { writes: n, clicks: n, playbackRequests: n });
    // A graceful stdio shutdown can deliver the tool error before stdout closes.
    if (mode === 'bridge-close-after-write' || (mode === 'stdio-graceful-after-write' && observed.kind === 'tool-error')) {
      assert.equal(observed.kind, 'tool-error');
      assert.match(observed.text, /未确认/);
    } else {
      assert.equal(observed.kind, 'client-error');
      assert.equal(observed.code, mode === 'client-deadline-before-ack' ? -32001 : -32000);
    }
  }
} catch (error) {
  report.error = error.stack ?? String(error);
} finally {
  for (const undo of cleanup.reverse()) {
    try { await undo(); }
    catch (error) { (report.cleanup.errors ??= []).push(String(error)); }
  }
  for (const [name, port] of Object.entries(report.ports)) {
    try {
      await confirmClosed(port);
      report.cleanup[name] = 'closed';
    } catch (error) {
      report.cleanup[name] = 'not confirmed';
      (report.cleanup.errors ??= []).push(String(error));
    }
  }
  report.result = report.error || report.cleanup.errors ? 'failed' : 'pass';
  if (report.result === 'failed') process.exitCode = 1;
  try {
    await mkdir(join(root, 'test', 'reports', 'commit-ack'), { recursive: true });
    await writeFile(evidence, JSON.stringify(report, null, 2));
  } catch (error) {
    console.error('Unable to write ' + evidence, error);
    process.exitCode = 1;
  }
  console.log(JSON.stringify({ ...report, received: report.received.length }, null, 2));
}
