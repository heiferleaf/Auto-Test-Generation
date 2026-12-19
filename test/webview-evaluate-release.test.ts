import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { WebviewCdpTarget } from '../src/cdp/webview-session';

class GuestSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  response: unknown;
  failRelease = false;
  evaluations: boolean[] = [];
  releases: string[] = [];

  send(raw: string, callback?: (error?: Error) => void) {
    const { id, method, params } = JSON.parse(raw);
    let reply: unknown = { id, result: {} };
    if (method === 'Runtime.evaluate') {
      this.evaluations.push(params.returnByValue);
      reply = { id, result: this.response };
    } else if (method === 'Runtime.releaseObject') {
      this.releases.push(params.objectId);
      if (this.failRelease) reply = { id, error: { code: -32000, message: 'Cleanup failed' } };
    } else if (method === 'Runtime.releaseObjectGroup') {
      this.releases.push('group:' + params.objectGroup);
    }
    queueMicrotask(() => { callback?.(); this.emit('message', JSON.stringify(reply)); });
  }

  close() { this.readyState = WebSocket.CLOSED; this.emit('close', 1000, Buffer.alloc(0)); }
  terminate() { this.close(); }
}

it('releases each guest error handle once per failed evaluation and keeps the original error', async () => {
  const socket = new GuestSocket();
  class SocketConstructor { constructor() { return socket; } }
  const guest = new WebviewCdpTarget('guest', 'ws://fixture/guest', SocketConstructor as unknown as new () => WebSocket);
  try {
    // Even by-value evaluations can expose handles in either or both CDP error fields.
    const cases = [
      { result: undefined, exception: 'a', expected: ['a'] },
      { result: 'b', exception: undefined, expected: ['b'] },
      { result: 'c', exception: 'c', expected: ['c'] },
      { result: 'd', exception: 'e', expected: ['d', 'e'], failRelease: true },
      { result: undefined, exception: undefined, expected: [] },
    ];
    for (const [index, scenario] of cases.entries()) {
      const reason = 'Ambiguous select ' + index;
      const error = (objectId?: string) => ({ type: 'object', subtype: 'error', description: 'Error: ' + reason, objectId });
      socket.response = { result: error(scenario.result), exceptionDetails: { text: 'Uncaught', exception: error(scenario.exception) } };
      socket.failRelease = !!scenario.failRelease;
      await expect(guest.evaluate(`throw new Error("${reason}")`, 7)).rejects.toThrow(reason);
      expect.soft(socket.releases.splice(0).sort(), reason).toEqual(scenario.expected);
    }
    socket.response = { result: { type: 'string', value: 'recovered' } };
    await expect(guest.evaluate('"recovered"', 7)).resolves.toBe('recovered');
    expect(socket.releases).toEqual([]);
    expect(socket.evaluations).toEqual(Array(cases.length + 1).fill(true));
  } finally {
    guest.dispose();
  }
});
