import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, expect, it, onTestFinished } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { useOrderSession } from './helpers/independent-order-session';

const title = 'Parcel drafts';
const written = ['Leave at reception', 'Keep upright'];
const empty = ['', ''];
type Scene = {
  action: string; initial: string[]; requested: string[]; disconnect: boolean;
  onDelete?: 'clear' | 'refuse';
};
const scenes: Scene[] = [
  { action: 'fill interrupted at input', initial: empty, requested: written, disconnect: true },
  { action: 'clear interrupted at input', initial: written, requested: empty, disconnect: true },
  ...[true, false].flatMap(disconnect => (['clear', 'refuse'] as const).map(onDelete => ({
    action: 'editor chooses to ' + onDelete + ' on Delete, ' + (disconnect ? 'interrupted' : 'connected'),
    initial: written, requested: empty, disconnect, onDelete,
  }))),
];
type Run = { ok: boolean; runId: string; failedStepId?: string; error?: string; progress: Record<string, string> };
type Edit = {
  event: string; id: string; trusted: boolean; values: string[];
  key?: string; selected?: string; prevented?: boolean; repeat?: boolean; after?: string[];
};
type Envelope = { sessionId?: string; id: number };
type Command = Envelope & { method: string; params?: { key?: string; type?: string; text?: string } };
type Reply = Envelope & { error?: unknown; result?: unknown };
type Write = { method: string; text: string; reply: 'pending' | 'forwarding' | 'forwarded' | 'failed' };
const requestKey = ({ sessionId, id }: Envelope) => (sessionId ?? '') + '/' + id;

function editText({ method, params }: Command) {
  if (method === 'Input.insertText' || method === 'Input.imeSetComposition') return params?.text;
  if (method !== 'Input.dispatchKeyEvent' || !params || params.type === 'keyUp') return;
  if (params.key === 'Delete' || params.key === 'Backspace') return '';
  if (params.text) return params.text;
}

async function ownedPort(url: string) {
  const rpc = new RpcClient(httpToKernelWs(url), { createSocket: address => new WebSocket(address) as unknown as RpcSocket });
  try {
    const state = await rpc.call<{ connected: boolean; connectedPort: number }>('session.state');
    expect(state.connected).toBe(true);
    expect(state.connectedPort).toBeGreaterThan(0);
    return state.connectedPort;
  } finally { rpc.close(); }
}

// Only the application's CDP sockets traverse this relay. The observer keeps its
// own Playwright pipe, and the document stays alive throughout both requests.
async function relay(browserPort: number, { initial, requested, onDelete, disconnect }: Scene) {
  const connections = new Set<() => void>();
  const events: Edit[] = [];
  const writes: Write[] = [];
  let cut: number | undefined;
  const server = createServer(async (request, response) => {
    const path = request.url ?? '/';
    if (path === '/drafts') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`
        <title>${title}</title>
        <div id="shipping" role="textbox" aria-label="Shipping" contenteditable="true"><p>${initial[0] || '<br>'}</p></div>
        <div id="packing" role="textbox" aria-label="Packing" contenteditable="true"><p>${initial[1] || '<br>'}</p></div>
        <button id="submit">Submit</button><output>0</output><p id="receipt">Unedited</p>`);
      return;
    }
    if (request.method === 'POST' && path.startsWith('/observe?')) {
      const edit: Edit = JSON.parse(decodeURIComponent(path.slice('/observe?'.length)));
      events.push(edit);
      const interrupt = onDelete
        ? edit.event === 'keydown' && edit.key === 'Delete' && edit.prevented
        : edit.event === 'input' && edit.values[0] === requested[0];
      if (disconnect && cut === undefined && edit.id === 'shipping' && edit.trusted && interrupt) {
        cut = connections.size;
        for (const drop of connections) drop();
      }
      response.writeHead(204).end();
      return;
    }
    if (!path.startsWith('/json')) { response.writeHead(404).end(); return; }
    try {
      const discovery = await fetch('http://127.0.0.1:' + browserPort + path);
      const body = (await discovery.text()).replaceAll(/ws:\/\/[^/]+/g, 'ws://127.0.0.1:' + request.socket.localPort);
      response.writeHead(discovery.status, { 'content-type': 'application/json' }).end(body);
    } catch { response.writeHead(502).end(); }
  });
  const sockets = new WebSocketServer({ server });
  sockets.on('connection', (client, request) => {
    const chrome = new WebSocket('ws://127.0.0.1:' + browserPort + request.url);
    const pending = new Map<string, Write>();
    const drop = () => {
      if (!connections.delete(drop)) return;
      client.terminate();
      chrome.terminate();
    };
    connections.add(drop);
    client.on('error', drop).on('close', drop);
    chrome.on('error', drop).on('close', drop);
    client.pause();
    chrome.once('open', () => client.resume());
    client.on('message', data => {
      if (chrome.readyState !== WebSocket.OPEN) return;
      const command: Command = JSON.parse(data.toString());
      const text = editText(command);
      if (text !== undefined) {
        const write: Write = { method: command.method, text, reply: 'pending' };
        writes.push(write);
        pending.set(requestKey(command), write);
      }
      chrome.send(data, { binary: false });
    });
    chrome.on('message', data => {
      if (client.readyState !== WebSocket.OPEN) return;
      const frame: Reply | undefined = pending.size ? JSON.parse(data.toString()) : undefined;
      const write = frame && pending.get(requestKey(frame));
      if (!frame || !write) {
        client.send(data, { binary: false });
        return;
      }
      pending.delete(requestKey(frame));
      const success = !('error' in frame) && frame.result !== null &&
        typeof frame.result === 'object' && !Array.isArray(frame.result);
      write.reply = 'forwarding';
      // A successful socket write only proves forwarding. The MCP result and
      // the application receipt independently confirm the second operation.
      client.send(data, { binary: false }, error => {
        write.reply = success && !error ? 'forwarded' : 'failed';
      });
    });
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  onTestFinished(async () => {
    for (const drop of connections) drop();
    sockets.close();
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  });
  return { port: (server.address() as AddressInfo).port, events, writes, connections, get cut() { return cut; } };
}

function checkEdits(events: Edit[], id: string, index: number, after: string[]) {
  // Keystrokes and composition can produce several intermediate states. Only
  // one trusted input may complete this draft, without touching the other one.
  let pressed: string | undefined;
  for (const edit of events) {
    expect(edit).toMatchObject({ id, trusted: true });
    expect(edit.values[1 - index]).toBe(after[1 - index]);
    if (edit.event === 'keydown') {
      expect(pressed).toBeUndefined();
      expect(edit.repeat).toBe(false);
      pressed = edit.key;
    }
    if (edit.event === 'keyup') {
      expect(pressed).toBe(edit.key);
      pressed = undefined;
    }
  }
  expect(pressed).toBeUndefined();
  const completed = events.filter(edit => edit.event === 'input' && edit.values[index] === after[index]);
  expect(completed).toHaveLength(1);
  expect(events.filter(edit => !edit.key).at(-1)).toBe(completed[0]);
  expect(completed[0].values).toEqual(after);
}

function checkDeleteHandler(events: Edit[], scene: Scene, after: string[]) {
  const submits = events.filter(edit => edit.id === 'submit');
  if (scene.disconnect || scene.onDelete === 'refuse') expect(submits).toEqual([]);
  else expect(submits.filter(edit => edit.event === 'click')).toEqual([{
    event: 'click', id: 'submit', trusted: true, values: after,
  }]);
  const edits = events.filter(edit => edit.id !== 'submit');
  expect(edits[0]).toEqual({
    event: 'keydown', key: 'Delete', repeat: false, id: 'shipping', trusted: true,
    selected: scene.initial[0], prevented: true, values: scene.initial, after,
  });
  // No browser edit is allowed after the application has consumed the key.
  if (scene.disconnect) expect(edits).toHaveLength(1);
  else if (edits.length > 1) expect(edits.slice(1)).toEqual([{
    event: 'keyup', key: 'Delete', repeat: false, id: 'shipping', trusted: true, values: after,
  }]);
}

function checkWrites(writes: Write[], value: string, index: number, interrupted: boolean) {
  expect(writes.length).toBeGreaterThan(0);
  const otherDraft = written[1 - index];
  expect(writes.some(write => write.text === otherDraft), 'wrong draft sent').toBe(false);
  const commits = writes.filter(write => write.method !== 'Input.imeSetComposition' && write.text === value);
  expect(commits.length, 'duplicate complete insert or delete').toBeLessThanOrEqual(1);
  if (interrupted) expect(writes.at(-1)?.reply).toBe('pending');
  for (const write of interrupted ? writes.slice(0, -1) : writes) expect(write.reply).toBe('forwarded');
}

const disconnected = /断开|断连|中断|连接.{0,8}(?:关闭|丢失|失效|断开)|disconnected|closed|connection lost/i;
const uncertain = /(?:结果|回执|写入|编辑|清空)(?:尚|仍|还)?(?:未确认|不确定|未知|无法核实|无法确认)|(?:无法|未能|不能)(?:核实|确认)(?:本次|当前|该)?(?:写入|编辑|清空|执行|操作)?(?:结果|回执|是否生效)|(?:result|outcome|receipt).{0,12}(?:unconfirmed|uncertain|unknown)/i;
const noRetry = /(?:勿|不要|不可|禁止|严禁|不能|不得)(?:再次|再|自动|直接|立即|自行|盲目)*(?:重试|重发|重新发送|再次执行|重复执行|重新执行|重复提交)|(?:do not|never) (?:automatically )?(?:retry|resend)/i;
const contradictsWarning = /(?:结果|写入|编辑|清空)已(?:确认|成功)(?:[。；，,.]|$)|(?:建议|请)立即重试|(?:系统|软件|平台)(?:将|会|已|正在|即将)(?:自动)?(?:重试|重发|重新发送|再次执行)/;

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1' && !process.env.INDEPENDENT_ORDER_ELECTRON).each(scenes)(
  'public MCP rich-text editing: $action', scene => {
    const session = useOrderSession();
    const { call } = session;

    it(scene.disconnect ? 'stops without resending and accepts a new draft on the first reconnect'
      : 'reports the editor outcome and only submits a successful clear', async () => {
      const { page } = session;
      const { initial, requested, onDelete } = scene;
      const midpoint = [onDelete === 'refuse' ? initial[0] : requested[0], initial[1]];
      const final = [midpoint[0], requested[1]];
      const bridge = await relay(await ownedPort(session.workbenchUrl), scene);
      await call('app.disconnect');
      await page.goto('http://127.0.0.1:' + bridge.port + '/drafts');
      const drafts = await page.evaluateHandle(({ expected, intercept }) => {
        const values = () => ['shipping', 'packing'].map(id => document.getElementById(id)!.textContent!);
        const submissions = document.querySelector('output')!;
        const receipt = document.getElementById('receipt')!;
        const lateChanges: string[] = [];
        const watch = new MutationObserver(records => {
          for (const change of records) {
            if (change.type === 'characterData' ||
              [...change.addedNodes, ...change.removedNodes].some(node => node.textContent)) {
              lateChanges.push(change.type);
            }
          }
        });
        document.getElementById('submit')!.onclick = () => { submissions.value = String(Number(submissions.value) + 1); };
        const changes = { childList: true, characterData: true, subtree: true };
        if (intercept === 'refuse') watch.observe(document.getElementById('shipping')!, changes);
        const types = ['beforeinput', 'input', 'pointerdown', 'click'];
        if (intercept) types.push('keydown', 'keyup');
        for (const type of types) {
          document.addEventListener(type, event => {
            const target = event.target as HTMLElement;
            if ((type === 'pointerdown' || type === 'click') && target.id !== 'submit') return;
            const edit: Edit = { event: type, id: target.id, trusted: event.isTrusted, values: values() };
            if (event instanceof KeyboardEvent) {
              if (event.key !== 'Delete' && event.key !== 'Backspace') return;
              edit.key = event.key;
              edit.repeat = event.repeat;
              if (type === 'keydown' && target.id === 'shipping' && event.key === 'Delete' && event.isTrusted) {
                // The editor consumes Delete before Chromium can modify the document.
                event.preventDefault();
                const selection = getSelection();
                const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined;
                if (range && target.contains(range.commonAncestorContainer)) edit.selected = range.toString();
                edit.prevented = event.defaultPrevented;
                if (intercept === 'clear') target.innerHTML = '<p><br></p>';
                edit.after = values();
                receipt.textContent = target.textContent ? 'shipping retained' : 'shipping cleared';
                watch.observe(target, changes);
              }
            }
            if (type === 'input' && event.isTrusted) {
              receipt.textContent = target.id + (target.textContent ? ' updated' : ' cleared');
              if (target.textContent === expected[target.id === 'shipping' ? 0 : 1]) {
                // Catch silent rewrites after a completed input, including a
                // textContent assignment that restores the same visible value.
                watch.observe(target, changes);
              }
            }
            // The selected event handler cannot finish until the observer has cut CDP.
            // This prevents the acknowledgement winning a race against a timer.
            const notice = new XMLHttpRequest();
            notice.open('POST', '/observe?' + encodeURIComponent(JSON.stringify(edit)), false);
            notice.send();
          }, true);
        }
        return () => ({ values: values(), submissions: Number(submissions.value), lateChanges });
      }, { expected: final, intercept: onDelete });
      onTestFinished(() => drafts.dispose());
      expect(await drafts.evaluate(read => read())).toEqual({ values: initial, submissions: 0, lateChanges: [] });

      async function targetId() {
        const targets = await call<{ id: string; title: string }[]>('app.list_targets');
        const matches = targets.filter(target => target.title === title);
        expect(matches).toHaveLength(1);
        return matches[0].id;
      }

      async function connect() {
        await call('app.connect', { port: bridge.port });
        expect(bridge.connections.size).toBeGreaterThan(0);
        return targetId();
      }

      function run(target: string, name: string, value: string) {
        const steps: object[] = [{
          id: name, type: 'fill', source: 'agent', target, locator: { role: 'textbox', name }, params: { value },
        }];
        if (name === 'Shipping') steps.push({
          id: 'submit', type: 'click', source: 'agent', target, locator: { role: 'button', name: 'Submit' },
        });
        const script = { schema: 'electron-auto-test/step/v2', app: { name: title }, steps };
        return call<Run>('actions.execute_steps', { script, includeProgress: true });
      }

      const firstRun = await run(await connect(), 'Shipping', requested[0]);
      if (!scene.disconnect) {
        const accepted = onDelete === 'clear';
        const receipt = await call('page.read_text', { targetId: await targetId(), locator: { css: '#receipt' } });
        expect(bridge.cut).toBeUndefined();
        expect.soft(receipt).toEqual({ text: accepted ? 'shipping cleared' : 'shipping retained', truncated: false });
        expect.soft(await drafts.evaluate(read => read())).toEqual({
          values: midpoint, submissions: accepted ? 1 : 0, lateChanges: [],
        });
        expect.soft(firstRun.runId).toMatch(/\S/);
        if (accepted) {
          expect.soft(firstRun).toMatchObject({ ok: true, progress: { Shipping: 'pass', submit: 'pass' } });
        } else {
          expect.soft(firstRun).toMatchObject({ ok: false, failedStepId: 'Shipping', progress: { Shipping: 'fail' } });
          expect.soft([undefined, 'pending']).toContain(firstRun.progress.submit);
          expect.soft(firstRun.error).toMatch(/\S/);
          expect.soft(firstRun.error).not.toMatch(/未(?:发出|发送|派发|按下|尝试写入)|未收到按键|not dispatched|never sent/i);
        }
        checkDeleteHandler(bridge.events, scene, midpoint);
        checkWrites(bridge.writes, requested[0], 0, false);
        return;
      }

      const beforeReconnect = bridge.events.slice();
      const oldWrites = bridge.writes.slice();
      const target = await connect();
      const beforeSecond = { writes: bridge.writes.length, events: bridge.events.length };
      const fresh = await run(target, 'Packing', requested[1]);
      const afterSecond = { writes: bridge.writes.length, events: bridge.events.length };
      expect(bridge.cut).toBeGreaterThan(0);
      expect.soft(beforeSecond).toEqual({ writes: oldWrites.length, events: beforeReconnect.length });
      expect.soft(firstRun).toMatchObject({ ok: false, failedStepId: 'Shipping', progress: { Shipping: 'fail' } });
      expect.soft(firstRun.runId).toMatch(/\S/);
      expect.soft([undefined, 'pending']).toContain(firstRun.progress.submit);
      expect.soft(firstRun.error).toMatch(disconnected);
      expect.soft(firstRun.error).toMatch(uncertain);
      expect.soft(firstRun.error).toMatch(noRetry);
      expect.soft(firstRun.error).not.toMatch(contradictsWarning);
      expect.soft(fresh.ok).toBe(true);
      expect.soft(fresh.progress).toEqual({ Packing: 'pass' });
      expect.soft(fresh.runId).toMatch(/\S/);
      expect.soft(fresh.runId).not.toBe(firstRun.runId);
      const settled = await drafts.evaluate(read => read());
      expect.soft(settled).toEqual({ values: final, submissions: 0, lateChanges: [] });
      // Observe delayed retries only after the first reconnect and the second edit.
      await delay(2250);
      const receipt = await call('page.read_text', { targetId: await targetId(), locator: { css: '#receipt' } });
      expect.soft(receipt).toEqual({ text: final[1] ? 'packing updated' : 'packing cleared', truncated: false });
      expect.soft(await drafts.evaluate(read => read())).toEqual(settled);
      expect.soft({ writes: bridge.writes.length, events: bridge.events.length }).toEqual(afterSecond);
      if (onDelete) checkDeleteHandler(beforeReconnect, scene, midpoint);
      else checkEdits(beforeReconnect, 'shipping', 0, midpoint);
      checkEdits(bridge.events.slice(beforeSecond.events), 'packing', 1, final);
      checkWrites(oldWrites, requested[0], 0, true);
      checkWrites(bridge.writes.slice(beforeSecond.writes), requested[1], 1, false);
    }, 30_000);
  },
);
