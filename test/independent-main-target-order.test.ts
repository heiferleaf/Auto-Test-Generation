import { EventEmitter } from 'node:events';
import type { Browser } from 'playwright';
import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { enumerateTargets, mainTarget, type RawCdpTarget } from '../src/cdp/targets';

// Only discovery is under test. Keep the guest connection local and acknowledge its startup messages.
class GuestSocket extends EventEmitter {
  readonly readyState = WebSocket.OPEN;
  send(payload: string) {
    this.emit('message', JSON.stringify({ id: JSON.parse(payload).id, result: {} }));
  }
  terminate() { this.emit('close'); }
}

const guest = { id: 'embedded', type: 'webview', webSocketDebuggerUrl: 'ws://guest.invalid' };

async function discover(raw: RawCdpTarget[], pageIds: string[], onIdentity?: (id: string, closed: Set<string>) => void) {
  const closed = new Set<string>();
  // Playwright can list windows in a different order from Electron's CDP target list.
  const pages = pageIds.map(targetId => ({
    isClosed: () => closed.has(targetId),
    context: () => ({
      newCDPSession: async () => ({
        send: async () => {
          onIdentity?.(targetId, closed);
          return { targetInfo: { targetId } };
        },
        detach: async () => {},
      }),
    }),
  }));
  const browser = { contexts: () => [{ pages: () => pages }] } as unknown as Browser;
  const entries = await enumerateTargets(browser, raw, GuestSocket as unknown as new (url: string) => WebSocket);
  try {
    return {
      listed: entries.map(({ info }) => [info.id, info.type, info.isMain]),
      selected: mainTarget(entries)?.info.id,
    };
  } finally {
    for (const entry of entries) entry.target.dispose?.();
  }
}

it('marks only the first bound page even when a guest and an unavailable page precede it', async () => {
  const targets = await discover([
    guest,
    { id: 'gone', type: 'page' },
    { id: 'orders', type: 'page' },
    { id: 'notes', type: 'page' },
  ], ['notes', 'orders']);

  expect(targets).toEqual({
    listed: [
      ['embedded', 'webview', false],
      ['orders', 'page', true],
      ['notes', 'page', false],
    ],
    selected: 'orders',
  });
});

it('keeps the guest-only fallback without labelling it as a main page', async () => {
  expect(await discover([guest], [])).toEqual({
    listed: [['embedded', 'webview', false]],
    selected: 'embedded',
  });
});

it('drops a previously identified page when it closes during discovery of the next window', async () => {
  const probed: string[] = [];
  const targets = await discover([
    { id: 'A', type: 'page' },
    { id: 'B', type: 'page' },
  ], ['A', 'B'], (id, closed) => {
    probed.push(id);
    if (id === 'B') closed.add('A');
  });

  expect(probed).toEqual(['A', 'B']);
  expect(targets).toEqual({
    listed: [['B', 'page', true]],
    selected: 'B',
  });
});
