import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { Locator, ScreenshotOptions, SerializedNode, TargetInfo } from '../src/cdp/contracts';
import { runCli } from '../src/cli';
import { runScript } from '../src/executor/executor';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import { importScript } from '../src/script/io';
import { KernelSession } from '../src/session/kernel-session';
import { currentRunTarget, registerRunTargets } from '../src/session/run-context';
import type { Script, Step } from '../src/types/step';
import { attachKernelBridge, type BridgeAdapter } from '../src/ui/bridge-server';
import { WsKernel } from '../src/ui/ws-kernel';

const targets: TargetInfo[] = [
  { id: 'host', title: 'Orders', type: 'page', isMain: true },
  { id: 'guest', title: 'Dispatch', type: 'webview' },
  { id: 'waiting', title: 'Waiting', type: 'webview' },
];
const locator = { testId: 'queue', css: '#queue', role: 'region', name: 'Queue', text: 'Ready', textExact: true };
const leaf: Step = { id: 'scan', source: 'agent', type: 'snapshot', target: 'guest', locator };
const click = (id: string): Step => ({ id, source: 'agent', type: 'click', target: 'host', locator: { testId: id } });
// Do not let normalization of a submitted draft mutate the expected clues or the next case.
const draft = (...steps: Step[]): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: 'Dispatch' }, steps: structuredClone(steps),
});
const choice = (...children: Step[]): Step => ({
  id: 'route', source: 'agent', type: 'snapshot', target: 'host',
  control: { kind: 'if', condition: { kind: 'exists', locator: { testId: 'ready' } } }, children,
});
const nested = (step: Step) => draft(click('before'), {
  id: 'outer', source: 'agent', type: 'repeat', control: { kind: 'sequence' }, children: [step],
}, click('after'));
// Model a JSON draft using a field outside the typed Step.params contract.
const misplaced = () => nested({ id: 'scan', type: 'snapshot', source: 'agent', target: 'guest',
  params: { locator },
} as unknown as Step);
const misplacedReason = /locator|params|定位|参数|字段|快照|snapshot/i;
const invalidLocator = /locator|定位|参数|字段|条件|role|testId|css|textExact/i;
const message = /不支持|未支持|升级|更新|能力|版本|未知方法|unsupported|not supported|unknown method|upgrade|update|capabilit/i;
const secret = 'Dispatch control 9031';
function expectNoRows(value: unknown) {
  const body = JSON.stringify(value);
  for (const field of [secret, 'dispatch-button']) expect(body).not.toContain(field);
}
const hostImage = readFileSync('test/fixtures/independent-png/red-2x1-stored.png');
const guestImage = readFileSync('test/fixtures/independent-png/blue-2x1-stored.png');
const crop = readFileSync('test/fixtures/independent-png/red-1x2-stored.png');
const image = (bytes: Buffer) => 'data:image/png;base64,' + bytes.toString('base64');

function expectScanError(result: unknown, cause: RegExp, nestedArm = false) {
  expect(result).toMatchObject({ ok: false, error: expect.stringMatching(cause) });
  const { failedStepId, stepId, error } = result as { failedStepId?: string; stepId?: string; error: string };
  if (failedStepId !== undefined || stepId !== undefined) expect(failedStepId ?? stepId).toBe('scan');
  else expect(error).toMatch(nestedArm
    ? /scan|steps\[1\]\.children\[0\]\.children\[1\]/i
    : /scan|steps\[1\]\.children\[0\]/i);
}

function desk(supported = true) {
  const events: unknown[] = [];
  const regionTargets: Array<string | undefined> = [];
  const photos: ScreenshotOptions[] = [];
  const selections: string[] = [];
  const locations: Locator[] = [];
  const answers: Array<SerializedNode[] | Error> = [];
  let connections = 0;
  let current = 'host';
  let ready = true;
  let hasReceipt = false;
  const unexpected = (): never => { events.push('unexpected'); throw new Error('Unexpected operation'); };
  const snapshotRegion = async (target: string | undefined, clues: Locator) => {
    regionTargets.push(target);
    events.push(['region', target ?? current, structuredClone(clues)]);
    const reply = answers.shift();
    if (reply instanceof Error) throw reply;
    return reply ?? [{ testId: 'dispatch-button', name: secret }];
  };
  const capture = async (options: ScreenshotOptions = {}) => {
    const target = options.target ?? current;
    photos.push(structuredClone({ target, highlight: options.highlight, element: options.element }));
    return options.element ? crop : target === 'guest' ? guestImage : hostImage;
  };
  const adapter: BridgeAdapter = {
    async connect() { connections++; }, async disconnect() {}, listTargets: () => structuredClone(targets),
    getConnectionState: () => ({ connected: true, connectedPort: 9234 }),
    selectTarget(id) { selections.push(id); current = id; },
    async click(clue) { events.push(['click', current, clue.testId]); },
    async query(clue) {
      events.push(['check', current, clue.testId]);
      if (clue.testId === 'receipt') return current === 'guest' && hasReceipt ? { visible: true } : null;
      return clue.testId === 'ready' && ready ? { visible: true } : null;
    },
    async snapshot() { events.push(['full', current]); return [{ name: 'Outside queue' }]; },
    async snapshotTarget(id) { current = id; return adapter.snapshot(); },
    ...(supported ? { snapshotRegion } : {}),
    screenshot: capture, captureRunScene: capture,
    captureClickScene: (highlight, target) => capture({ target, highlight }),
    async locateVisual(clue) {
      locations.push(structuredClone(clue));
      return { x: 0, y: 0, width: 1, height: 1, visible: true, inViewport: true };
    },
    playback: (script, onStep, fromStepId) => runCli({ adapter, script, onStep, fromStepId }),
    readText: unexpected, pageText: unexpected, readOptions: unexpected, readExpression: unexpected,
    fill: unexpected, select: unexpected, hover: unexpected, eval: unexpected, wait: unexpected,
    startRecording: unexpected, stopRecording: unexpected, startPick: unexpected, cancelPick: unexpected,
  };
  const execute = (script: Script) => dispatchTool('actions.execute_steps', { script }, {
    adapter, loadScript: unexpected, startWorkbench: unexpected, stopWorkbench: unexpected,
    launchTarget: unexpected, stopTarget: unexpected,
  });
  function expectUntouched() {
    expect(connections).toBe(0);
    expect(events).toEqual([]);
    expect(photos).toEqual([]);
    expect(locations).toEqual([]);
    expect(selections).toEqual([]);
  }
  function expectSkipped(target: string, clue: Locator) {
    expect(selections).not.toContain(target);
    expect(locations).not.toContainEqual(clue);
    for (const photo of photos) {
      expect(photo.target).not.toBe(target);
      expect(photo.highlight).not.toEqual(clue);
      expect(photo.element).not.toEqual(clue);
    }
  }
  return { adapter, execute, events, answers, photos, regionTargets, expectUntouched, expectSkipped,
    setReady(value: boolean) { ready = value; }, showReceipt() { hasReceipt = true; } };
}

describe('regional snapshot leaves', () => {
  it('preserves params.locator for editing but never executes it as a full-page request', async () => {
    const script = misplaced();
    const editable = importScript(JSON.stringify(script));
    expect(editable).toEqual(script);
    const device = desk();
    await expect(runScript(device.adapter, editable)).rejects.toThrow(misplacedReason);
    device.expectUntouched();
    const reply = await device.execute(script);
    expectScanError(reply.ok ? reply.data : reply, misplacedReason);
    device.expectUntouched();
  });

  it.each([false, true])('verifies the business line after the same frame returns its region (changed=%s)', async changed => {
    const { adapter, events } = desk();
    const host = { id: 'host' };
    const detail = { line: 'Order A', region: 'queue' };
    const target = { frameText: detail.line, timeoutMs: 500 };
    registerRunTargets(adapter, async () => ({
      defaultTarget: () => host,
      resolveTarget(id) {
        if (id !== host.id) throw new Error('Unexpected target ' + id);
        return host;
      },
      async resolveFrame(ref) {
        if (ref.frameText !== detail.line) throw new Error('Order detail changed');
        return detail;
      },
      validate() {}, async validateTimerTarget() {},
    }));
    adapter.snapshotRegion = async (_id, clue) => {
      const bound = currentRunTarget<typeof detail>(adapter);
      events.push(['region', bound === detail, bound?.line, structuredClone(clue)]);
      // Only the business record changes. Both records have the same visible
      // region in the same frame and can produce a plausible successful read.
      if (changed) detail.line = 'Order B';
      return [{ testId: detail.region, name: detail.line }];
    };
    const script = draft({ ...leaf, target, locator: { testId: 'queue' } }, click('after'));
    const result = await runCli({ adapter, script });
    const read = ['region', true, 'Order A', { testId: 'queue' }];
    expect(detail.line).toBe(changed ? 'Order B' : 'Order A');
    expect(events).toEqual(changed ? [read] : [read, ['click', 'host', 'after']]);
    if (changed) expect(result).toMatchObject({ ok: false, failedStepId: 'scan', error: expect.stringMatching(/\S/) });
    else expect(result).toMatchObject({ ok: true });
  });

  it.each([null, 'queue', [], {}, { css: ' ' }, { textExact: true }, { ...locator, testId: '' },
    { ...locator, extra: 1 }, { ...locator, textExact: 1 }, { role: false },
  ].map(value => ({ value })))('preflights %j even inside the unselected arm', async ({ value }) => {
    const device = desk();
    const script = nested(choice(click('selected'), { ...leaf, locator: value as Locator }));
    await expect(runScript(device.adapter, structuredClone(script))).rejects.toThrow(/scan|定位|参数|locator|snapshot|testId|textExact|role|css/i);
    device.expectUntouched();
    const reply = await device.execute(script);
    expectScanError(reply.ok ? reply.data : reply, invalidLocator, true);
    device.expectUntouched();
  });

  it('retains an incomplete locator for editing while refusing to execute it', async () => {
    const script = nested({ ...leaf, locator: {} });
    const editable = importScript(JSON.stringify(script));
    expect(editable).toEqual(script);
    const device = desk();
    await expect(runScript(device.adapter, editable)).rejects.toThrow();
    device.expectUntouched();
  });

  it('rejects a missing region operation before any action or condition, including untaken arms', async () => {
    const device = desk(false);
    for (const script of [nested(leaf), nested(choice(click('selected'), leaf))]) {
      await expect(runScript(device.adapter, structuredClone(script))).rejects.toThrow(message);
      device.expectUntouched();
      const reply = await device.execute(script);
      const failure = reply.ok ? reply.data : reply;
      expect(failure).toMatchObject({ ok: false, error: expect.stringMatching(message) });
      expect(failure).toMatchObject({ error: expect.stringMatching(/区域|快照|region|snapshot/i) });
      device.expectUntouched();
    }
  });

  it('retains full-page snapshots on the bound target and ignores dormant locators on groups', async () => {
    const device = desk(false);
    const whole: Step = { id: 'whole', source: 'manual', type: 'snapshot', target: 'guest' };
    const group: Step = { ...leaf, control: { kind: 'sequence' }, children: [whole] };
    expect(await device.execute(draft(group, click('after')))).toEqual({ ok: true, data: { ok: true } });
    expect(device.events).toEqual([['full', 'guest'], ['click', 'host', 'after']]);
  });

  it('returns to the main page for a targetless snapshot after a guest operation', async () => {
    const device = desk();
    const script = draft({ ...click('prior'), target: 'guest' }, { id: 'scan', type: 'snapshot', source: 'agent', locator });
    expect(await device.execute(script)).toEqual({ ok: true, data: { ok: true } });
    expect(device.events).toEqual([['click', 'guest', 'prior'], ['region', 'host', locator]]);
  });

  it('uses the default binding in a targetless false arm without visiting the guest', async () => {
    const device = desk();
    device.setReady(false);
    const alternate = { css: '.waiting' };
    const script = draft(choice(leaf, { id: 'wait-list', source: 'manual', type: 'snapshot', locator: alternate }), click('after'));
    device.answers.push([]);
    expect(await device.execute(script)).toEqual({ ok: true, data: { ok: true } });
    expect(device.events).toEqual([
      ['check', 'host', 'ready'], ['region', 'host', alternate], ['click', 'host', 'after'],
    ]);
    device.expectSkipped('guest', locator);
  });

  it.each([true, false])('reads only the taken arm, accepts empty regions and checks the exact binding (ready=%s)', async ready => {
    const device = desk();
    device.setReady(ready);
    const alternate = { css: '.waiting' };
    const branch = choice(leaf, { id: 'wait-list', source: 'manual', type: 'snapshot', target: 'waiting', locator: alternate });
    device.answers.push([]);
    const script = draft(branch, click('after'));
    expect(await device.execute(script)).toEqual({ ok: true, data: { ok: true } });
    expect(device.events).toEqual([
      ['check', 'host', 'ready'], ['region', ready ? 'guest' : 'waiting', ready ? locator : alternate], ['click', 'host', 'after'],
    ]);
    expect(device.regionTargets).toEqual([ready ? 'guest' : 'waiting']);
    device.expectSkipped(ready ? 'waiting' : 'guest', ready ? alternate : locator);
  });

  it.each(['missing region', 'region hidden', 'ambiguous region', 'conflicting clues'])(
    'stops at the failed snapshot (%s) without reading broadly or dispatching the next click', async cause => {
      const device = desk();
      device.answers.push(new Error(cause));
      const reply = await device.execute(nested(leaf));
      expect(reply.ok ? reply.data : reply).toMatchObject({ ok: false, failedStepId: leaf.id, error: expect.stringContaining(cause) });
      expect(device.events).toEqual([['click', 'host', 'before'], ['region', 'guest', locator]]);
    });

  it('checks the independent receipt on the same page even when the read returned controls', async () => {
    const device = desk();
    const script = draft({ ...leaf, expect: { kind: 'exists', locator: { testId: 'receipt' } } }, click('after'));
    const result = await device.execute(script);
    expect(result.ok ? result.data : result).toMatchObject({ ok: false, failedStepId: leaf.id });
    expect(device.events).toEqual([['region', 'guest', locator], ['check', 'guest', 'receipt']]);
    expectNoRows(result);
  });

  it('continues exactly once when the independent guest receipt is present', async () => {
    const device = desk();
    device.showReceipt();
    const script = draft({ ...leaf, expect: { kind: 'exists', locator: { testId: 'receipt' } } }, click('after'));
    expect(await device.execute(script)).toEqual({ ok: true, data: { ok: true } });
    expect(device.events).toEqual([
      ['region', 'guest', locator], ['check', 'guest', 'receipt'], ['click', 'host', 'after'],
    ]);
  });
});

it('ends a stalled regional read at five seconds, releases the run and ignores the late rows', async () => {
  const { adapter, events } = desk();
  const read = adapter.snapshotRegion!;
  const kernel = new KernelSession(adapter, () => {});
  let release!: () => void;
  const suspended = new Promise<void>(resolve => { release = resolve; });
  let responsive = false;
  let reading = false;
  adapter.snapshotRegion = async (id, clue) => {
    const rows = await read(id, clue);
    reading = true;
    if (!responsive) await suspended;
    return rows;
  };
  // Once the renderer stops responding, asking it to locate the failed object
  // or take a screenshot cannot yield a usable reply either.
  const capture = async () => {
    if (reading && !responsive) await suspended;
    return guestImage;
  };
  adapter.screenshot = capture;
  adapter.captureRunScene = capture;
  adapter.locateVisual = async () => {
    if (reading && !responsive) await suspended;
    return { x: 0, y: 0, width: 1, height: 1, visible: true, inViewport: true };
  };
  const results: unknown[] = [];
  function start() {
    void kernel.playback(draft(leaf, click('after'))).then(
      result => results.push(result), error => results.push({ rejected: String(error) }),
    );
  }
  const observation = ['region', 'guest', locator];
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'hrtime', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  try {
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(reading).toBe(true);
    expect(events).toEqual([observation]);
    await vi.advanceTimersByTimeAsync(4999);
    expect(results).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(results).toEqual([expect.objectContaining({
      ok: false, failedStepId: 'scan', error: expect.stringMatching(/超时|时限|timeout|timed out|deadline/i),
    })]);
    expect(kernel.state.mode).toBe('idle');
    expect(kernel.state.run?.steps).toEqual({ scan: 'fail' });
    expect(events).toEqual([observation]);
    responsive = true;
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([observation]);
    expect(kernel.state.run?.steps).toEqual({ scan: 'fail' });
    expectNoRows([kernel.state, results]);
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(results).toHaveLength(2);
    expect(results[1]).toMatchObject({ ok: true });
    expect(events).toEqual([observation, observation, ['click', 'host', 'after']]);
    expect(kernel.state.mode).toBe('idle');
    expect(kernel.state.run?.steps).toEqual({ scan: 'pass', after: 'pass' });
    expectNoRows([kernel.state, results]);
  } finally {
    release();
    try { await vi.advanceTimersByTimeAsync(0); } finally { vi.useRealTimers(); }
  }
});

async function listen(http: Server) {
  await once(http.listen(0, '127.0.0.1'), 'listening');
  const address = '127.0.0.1:' + (http.address() as AddressInfo).port;
  const session = createLiveSession(undefined, { workbenchUrl: 'http://' + address });
  const kernel = new WsKernel('ws://' + address + '/kernel-ws', { createSocket: url => new WebSocket(url) });
  onTestFinished(async () => {
    try { kernel.close(); } finally { await session.dispose(); }
  });
  return { kernel, session };
}
async function close(http: Server) {
  http.closeAllConnections();
  if (http.listening) await new Promise<void>(resolve => http.close(() => resolve()));
}

it('saves the whole guest image for the scoped step and keeps the observed controls out of results and drafts', async () => {
  const device = desk();
  const http = createServer();
  const bridge = attachKernelBridge(http, 9234, device.adapter);
  onTestFinished(async () => {
    try { await bridge.close(); } finally { await close(http); }
  });
  const { session } = await listen(http);
  const script = { ...draft(leaf), shots: { scan: image(crop) } };
  expect(await dispatchTool('script.open', { script }, session)).toMatchObject({ ok: true, data: { opened: true } });
  expect(bridge.getState().script?.steps).toEqual([leaf]);
  expect(device.events).toEqual([]);
  const receipt = await dispatchTool('actions.execute_steps', { script, includeTrace: true }, session);
  expect(receipt).toMatchObject({ ok: true, data: { ok: true, progress: { scan: 'pass' },
    trace: { counts: { scan: 1 }, events: [{ stepId: 'scan', status: 'pass' }] } } });
  expect(device.events).toEqual([['region', 'guest', locator]]);
  expect(device.photos).toContainEqual(expect.objectContaining({ target: 'guest', highlight: locator }));
  expect(device.photos.some(photo => photo.element)).toBe(false);
  expect(bridge.getState().script?.shots?.scan).toBe(image(guestImage));
  expect(bridge.getState().script?.steps).toEqual([leaf]);
  expectNoRows([receipt, bridge.getState()]);
});

// The old service accepts every script, even one whose locator it would drop.
// Check the actual socket traffic so a refusal after transfer cannot pass.
type Frame = { socket: WebSocket; method: string; args: unknown[]; acknowledged: boolean };

function expectWithheld(frames: Frame[]) {
  for (const frame of frames) {
    expect(['session.state', 'script.capabilities']).toContain(frame.method);
    expect(frame.args).toEqual([]);
  }
}

function expectDelivery(frames: Frame[], method: string, script: Script) {
  const deliveries = frames.filter(frame => frame.method !== 'session.state' && frame.method !== 'script.capabilities');
  expect(deliveries.map(frame => frame.method)).toEqual([method]);
  const [delivery] = deliveries;
  expect(delivery.acknowledged).toBe(true);
  expect(delivery.args[0]).toEqual(script);
  expect(frames.slice(0, frames.indexOf(delivery)).some(frame =>
    frame.method === 'script.capabilities' && frame.socket === delivery.socket && frame.args.length === 0)).toBe(true);
}

async function service(capabilities: unknown) {
  const http = createServer();
  const sockets = new WebSocketServer({ server: http, path: '/kernel-ws' });
  onTestFinished(async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>(resolve => sockets.close(() => resolve()));
    await close(http);
  });
  const frames: Frame[] = [];
  const acknowledged = new Set<WebSocket>();
  sockets.on('connection', socket => socket.on('message', raw => {
    const { id, method, args = [] } = JSON.parse(raw.toString());
    frames.push({ socket, method, args, acknowledged: acknowledged.has(socket) });
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    if (method === 'session.state') return reply({
      sessionId: 'desk', revision: 1, mode: 'idle', connected: true, connectedPort: 9234, targets,
    });
    if (method === 'script.capabilities' && capabilities !== undefined) {
      // Hold the reply for a transport round trip. Requests already pipelined
      // behind the probe reach this socket before the client's pong.
      socket.once('pong', () => {
        if (socket.readyState !== WebSocket.OPEN) return;
        reply(capabilities);
        acknowledged.add(socket);
      });
      socket.ping();
      return;
    }
    if (method === 'loadScript') return reply(args[0]);
    if (method === 'playback') return reply({ ok: true });
    if (method === 'playbackTrace') {
      const ids = args[0].steps[1]?.expect ? ['before', 'scan', 'outer', 'after'] : ['before', 'scan', 'after'];
      return reply({
        ok: true, runId: 'dispatch-1', progress: Object.fromEntries(ids.map(id => [id, 'pass'])),
        trace: { counts: Object.fromEntries(ids.map(id => [id, 1])), omitted: 0,
          events: ids.map(stepId => ({ stepId, status: 'pass' })) },
      });
    }
    socket.send(JSON.stringify({ id, ok: false, error: 'Unknown method ' + method }));
  }));
  const { session, kernel } = await listen(http);
  async function send(entry: 'open' | 'run' | 'trace' | 'web', script: Script) {
    if (entry === 'web') {
      try { return await kernel.playback(script); }
      catch (error) { return { ok: false, error: String(error) }; }
    }
    const response = entry === 'open'
      ? await dispatchTool('script.open', { script }, session)
      : await dispatchTool('actions.execute_steps', { script, includeTrace: entry === 'trace' }, session);
    return response.ok ? response.data : response;
  }
  return { frames, send };
}

describe.each(['open', 'run', 'trace', 'web'] as const)('shared draft via %s', entry => {
  const method = entry === 'open' ? 'loadScript' : entry === 'trace' ? 'playbackTrace' : 'playback';
  const success = entry === 'open' ? { opened: true } : { ok: true };
  it('withholds a misplaced params.locator from a legacy workbench', async () => {
    const { frames, send } = await service(undefined);
    const result = await send(entry, misplaced());
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/locator|params|定位|区域|快照|不支持|升级|更新|unknown method|unsupported/i) });
    expectWithheld(frames);
  });

  it.each([
    { advertised: undefined }, { advertised: ['groupExpectation', 'readExpression'] },
    { advertised: 'snapshotRegion' }, { advertised: ['snapshotRegion', false] },
  ])('withholds the entire script when support is absent or malformed ($advertised)', async ({ advertised }) => {
    const { frames, send } = await service(advertised);
    const result = await send(entry, nested(leaf));
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(message) });
    expect(frames.some(frame => frame.method === 'script.capabilities')).toBe(true);
    expectWithheld(frames);
  });

  it('confirms regional support alone on the receiving socket before delivering an intact script once', async () => {
    const { frames, send } = await service(['snapshotRegion']);
    const script = nested(leaf);
    const expected = structuredClone(script);
    expect(await send(entry, script)).toMatchObject(success);
    expectDelivery(frames, method, expected);
  });

  it('withholds a regional read even in a statically untaken false arm', async () => {
    const { frames, send } = await service(['readExpression', 'groupExpectation']);
    const branch = choice(click('selected'), leaf);
    branch.control = { kind: 'if', condition: { kind: 'expr', value: 'true' } };
    expect(await send(entry, nested(branch))).toMatchObject({ ok: false, error: expect.stringMatching(message) });
    expectWithheld(frames);
  });

  const features = ['groupExpectation', 'readExpression', 'snapshotRegion'];
  it.each([...features, 'none'])('requires every capability in a mixed script (missing=%s)', async missing => {
    const { frames, send } = await service(features.filter(feature => feature !== missing));
    const script = nested({ ...leaf, expect: { kind: 'expr', value: 'window.approved' } });
    script.steps[1].expect = { kind: 'exists', locator: { testId: 'receipt' } };
    const expected = structuredClone(script);
    const result = await send(entry, script);
    if (missing === 'none') {
      expect(result).toMatchObject(success);
      expectDelivery(frames, method, expected);
    } else {
      expect(result).toMatchObject({ ok: false, error: expect.stringMatching(message) });
      expectWithheld(frames);
    }
  });

  it('keeps old whole-page scripts usable without regional support', async () => {
    const { frames, send } = await service(undefined);
    const script = nested({ id: 'scan', type: 'snapshot', source: 'agent', target: 'guest' });
    const expected = structuredClone(script);
    expect(await send(entry, script)).toMatchObject(success);
    const deliveries = frames.filter(frame => frame.method === method);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0].args[0]).toEqual(expected);
  });
});

describe.each([
  {
    required: 'groupExpectation', unrelated: 'readExpression',
    script: () => draft({
      id: 'submit-group', type: 'repeat', source: 'agent', control: { kind: 'sequence' },
      children: [click('submit')], expect: { kind: 'exists', locator: { testId: 'receipt' } },
    }, click('after')),
  },
  {
    required: 'readExpression', unrelated: 'groupExpectation',
    script: () => draft(click('before'), {
      id: 'approved', type: 'assert', source: 'agent', params: { assertion: { kind: 'expr', value: 'window.approved' } },
    }, click('after')),
  },
])('browser playback requiring only $required', ({ required, unrelated, script }) => {
  it.each([false, true])('withholds the script from an incompatible service (advertises other features=%s)', async other => {
    const { frames, send } = await service(other ? [unrelated, 'snapshotRegion'] : undefined);
    const result = await send('web', script());
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(message) });
    expect(frames.some(frame => frame.method === 'script.capabilities')).toBe(true);
    expectWithheld(frames);
  });

  it('waits for the required capability before sending exactly one copy', async () => {
    const { frames, send } = await service([required]);
    const input = script();
    const expected = structuredClone(input);
    expect(await send('web', input)).toMatchObject({ ok: true });
    expectDelivery(frames, 'playback', expected);
  });
});
