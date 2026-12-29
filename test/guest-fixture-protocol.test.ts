import { once } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { bounded, ContextFixture } from './helpers/independent-default-operation-context';

// Probe the loopback debugger directly. A successful script alone cannot prove
// that the relay preserved the renderer's live object instead of a JSON copy.
let fixture: ContextFixture;
let socket: WebSocket | undefined;
let seq = 0;

beforeEach(async () => {
  fixture = new ContextFixture();
  await fixture.start();
  const targets = await (await fetch('http://127.0.0.1:39441/json')).json() as { id: string; webSocketDebuggerUrl: string }[];
  socket = new WebSocket(targets.find(target => target.id === fixture.webviewId)!.webSocketDebuggerUrl);
  await bounded(once(socket, 'open'), 'guest debugger connection');
});

afterEach(async () => {
  socket?.terminate();
  socket = undefined;
  try { await fixture.stop(); }
  finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

async function command(method: string, params: object) {
  const id = ++seq;
  const message = once(socket!, 'message');
  socket!.send(JSON.stringify({ id, method: 'Runtime.' + method, params }));
  const [raw] = await bounded(message, method);
  const reply = JSON.parse(String(raw));
  expect(reply.id).toBe(id);
  return reply;
}

function reference(reply: Awaited<ReturnType<typeof command>>): string {
  expect(reply.result?.result).toMatchObject({ type: 'object', objectId: expect.stringMatching(/\S/) });
  expect(reply.result.result).not.toHaveProperty('value');
  return reply.result.result.objectId;
}

it('returns the original DOM node even after a matching replacement appears', async () => {
  const owner = reference(await command('evaluate', {
    expression: '({ button: document.querySelector("#manage") })', returnByValue: false, objectGroup: 'click',
  }));
  const node = reference(await command('callFunctionOn', {
    objectId: owner, functionDeclaration: 'function () { return this.button }', returnByValue: false,
  }));
  const inspect = {
    objectId: node, functionDeclaration: `function (owner) {
      return { same: this === owner.button, live: this.isConnected, current: this === document.querySelector('#manage') }
    }`,
    arguments: [{ objectId: owner }], returnByValue: true,
  };
  expect((await command('callFunctionOn', inspect)).result.result).toEqual({
    type: 'object', value: { same: true, live: true, current: true },
  });
  const button = fixture.b.window.document.querySelector('#manage');
  button.replaceWith(button.cloneNode(true));
  expect((await command('callFunctionOn', inspect)).result.result).toEqual({
    type: 'object', value: { same: true, live: false, current: false },
  });
  const replacement = reference(await command('evaluate', {
    expression: 'document.querySelector("#manage")', objectGroup: 'next',
  }));
  expect((await command('releaseObjectGroup', { objectGroup: 'click' })).result).toEqual({});
  for (const objectId of [node, owner]) {
    const rejected = await command('callFunctionOn', { objectId, functionDeclaration: 'function () { return true }' });
    expect(rejected.error?.message).toMatch(/\S/);
    expect(rejected).not.toHaveProperty('result');
  }
  const stillLive = await command('callFunctionOn', {
    objectId: replacement, functionDeclaration: 'function () { return this === document.querySelector("#manage") }',
  });
  expect(stillLive.result.result).toEqual({ type: 'boolean', value: true });
});

it('distinguishes default references, explicit values and individually released objects', async () => {
  const expression = '({ count: 1 })';
  const root = reference(await command('evaluate', { expression, objectGroup: 'root' }));
  expect((await command('evaluate', { expression, returnByValue: true })).result.result).toEqual({ type: 'object', value: { count: 1 } });
  const alias = { objectId: root, functionDeclaration: 'function () { return this }', objectGroup: 'child' };
  const child = reference(await command('callFunctionOn', alias));
  const sibling = reference(await command('callFunctionOn', alias));
  expect((await command('releaseObjectGroup', { objectGroup: 'root' })).result).toEqual({});
  const read = { objectId: child, functionDeclaration: 'function () { return this.count }' };
  const releasedRoot = await command('callFunctionOn', { ...read, objectId: root });
  expect(releasedRoot.error?.message).toMatch(/\S/);
  expect(releasedRoot).not.toHaveProperty('result');
  const staleArg = await command('callFunctionOn', {
    objectId: child, functionDeclaration: 'function () { ++this.count }', arguments: [{ objectId: root }],
  });
  expect(staleArg.error?.message).toMatch(/\S/);
  expect((await command('callFunctionOn', read)).result.result).toEqual({ type: 'number', value: 1 });
  expect((await command('releaseObject', { objectId: child })).result).toEqual({});
  const releasedChild = await command('callFunctionOn', read);
  expect(releasedChild.error?.message).toMatch(/\S/);
  expect(releasedChild).not.toHaveProperty('result');
  expect((await command('callFunctionOn', { ...read, objectId: sibling })).result.result.value).toBe(1);
});
