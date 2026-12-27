import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { PlaywrightCdpAdapter } from '../../src/cdp/adapter';
import { httpToKernelWs } from '../../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../../src/transport/rpc-client';

type Command = {
  method: string; path: string; stream: string; id: number;
  frameId?: string; contextId?: number; backendNodeId?: number;
  objectId?: string; arguments: string[];
  result: {
    data?: string; backendNodeId?: number; object?: { objectId?: string };
    result?: { type: string; subtype?: string; value?: unknown };
  };
};
type Request = Omit<Command, 'result'>;
type Realm = { id: number; nativeId: number; uniqueId: string; frameId: string };
type Interception = {
  beforeRequest?(request: Request): Promise<void>;
  // Reproduce CDP numeric ID reuse only on the designated native guest.
  // The actual document, frame, unique ID and all renderer results stay native.
  recycle?: { targetId: string; observe(previous: Realm, current: Realm): void };
};

/** Delay a real renderer reply while the independent Electron observer changes the scene.
 * Events (notably executionContextDestroyed/Created) continue through the same socket. */
export async function withScreenshotTransport(
  workbenchUrl: string,
  beforeReply: (command: Command) => Promise<void>,
  run: (adapter: PlaywrightCdpAdapter) => Promise<void>,
  interception: Interception = {},
) {
  const rpc = new RpcClient(httpToKernelWs(workbenchUrl), {
    createSocket: url => new WebSocket(url) as unknown as RpcSocket,
  });
  let upstreamPort: number;
  try {
    const state = await rpc.call<{ connected: boolean; connectedPort: number }>('session.state');
    if (!state.connected || !(state.connectedPort > 0)) throw new Error('Fixture is disconnected');
    upstreamPort = state.connectedPort;
  } finally { rpc.close(); }

  const server = createServer(async (request, response) => {
    try {
      const result = await fetch('http://127.0.0.1:' + upstreamPort + request.url);
      const body = (await result.text()).replaceAll('ws://127.0.0.1:' + upstreamPort + '/', 'ws://127.0.0.1:' + port + '/');
      response.writeHead(result.status, { 'Content-Type': 'application/json' }).end(body);
    } catch { response.writeHead(502).end(); }
  });
  const peers = new WebSocketServer({ server });
  const upstreams = new Set<WebSocket>();
  const failures: unknown[] = [];
  let connections = 0;
  peers.on('connection', (client, request) => {
    const path = request.url!;
    const connection = ++connections;
    const upstream = new WebSocket('ws://127.0.0.1:' + upstreamPort + path);
    upstreams.add(upstream);
    client.pause();
    upstream.once('open', () => client.resume());
    // Flattened CDP sessions can reuse command IDs on the same connection.
    const pending = new Map<string, Request>();
    const realms = new Map<string, Realm>();
    const previous = new Map<string, Realm>();
    const recycle = interception.recycle && path.endsWith('/' + interception.recycle.targetId) ? interception.recycle : undefined;
    client.on('message', async data => {
      const packet = JSON.parse(data.toString());
      const { id, sessionId = '', method, params = {} } = packet;
      const stream = connection + '/' + sessionId;
      const numeric = params.contextId ?? params.executionContextId;
      const realm = realms.get(stream + '/' + (params.uniqueContextId ?? numeric));
      const request = {
        contextId: numeric ?? realm?.id,
        stream, path, id, method, backendNodeId: params.backendNodeId, objectId: params.objectId,
        arguments: (params.arguments ?? []).flatMap((arg: { objectId?: string }) => arg.objectId ? [arg.objectId] : []),
        frameId: params.frameId ?? realm?.frameId,
      };
      pending.set(stream + '/' + id, request);
      if (interception.beforeRequest) {
        try { await interception.beforeRequest(request); }
        catch (error) { failures.push(error); }
      }
      // The renderer resolves numeric IDs when a command arrives, even if the
      // document changed in transit. A uniqueContextId is never reassigned.
      const current = recycle && numeric !== undefined && realms.get(stream + '/' + numeric);
      if (current && current.nativeId !== numeric) {
        params[params.contextId === undefined ? 'executionContextId' : 'contextId'] = current.nativeId;
        data = Buffer.from(JSON.stringify(packet));
      }
      if (upstream.readyState === WebSocket.OPEN) upstream.send(data, { binary: false });
    });
    upstream.on('message', async data => {
      const reply = JSON.parse(data.toString());
      const prefix = connection + '/' + (reply.sessionId ?? '') + '/';
      if (reply.method === 'Runtime.executionContextCreated') {
        const context = reply.params.context;
        const frameId = context.auxData?.frameId;
        if (frameId) {
          const remap = recycle && context.auxData.isDefault;
          const prior = remap ? previous.get(prefix + frameId) : undefined;
          const realm = { id: prior?.id ?? context.id, nativeId: context.id, uniqueId: context.uniqueId, frameId };
          if (remap) previous.set(prefix + frameId, realm);
          realms.set(prefix + realm.id, realm);
          if (realm.uniqueId) realms.set(prefix + realm.uniqueId, realm);
          if (prior && prior.uniqueId !== realm.uniqueId) {
            recycle!.observe(prior, realm);
            context.id = realm.id;
            data = Buffer.from(JSON.stringify(reply));
          }
        }
      } else if (reply.method === 'Runtime.executionContextDestroyed') {
        const realm = realms.get(prefix + (reply.params.executionContextUniqueId ?? reply.params.executionContextId));
        if (realm) {
          realms.delete(prefix + realm.id);
          realms.delete(prefix + realm.uniqueId);
          if (realm.id !== realm.nativeId) {
            reply.params.executionContextId = realm.id;
            data = Buffer.from(JSON.stringify(reply));
          }
        }
      } else if (reply.method === 'Runtime.executionContextsCleared') {
        for (const key of realms.keys()) if (key.startsWith(prefix)) realms.delete(key);
      }
      const command = pending.get(prefix + reply.id);
      pending.delete(prefix + reply.id);
      if (command && reply.result && !reply.result.exceptionDetails) {
        try { await beforeReply({ ...command, result: reply.result }); }
        catch (error) { failures.push(error); }
      }
      if (client.readyState === WebSocket.OPEN) client.send(data, { binary: false });
    });
    client.on('close', () => upstream.terminate());
    upstream.on('close', () => { upstreams.delete(upstream); client.terminate(); });
    client.on('error', () => upstream.terminate());
    upstream.on('error', () => client.terminate());
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const adapter = new PlaywrightCdpAdapter();
  try {
    await adapter.connect({ port });
    await run(adapter);
  } finally {
    try { await adapter.disconnect(); }
    finally {
      for (const socket of [...peers.clients, ...upstreams]) socket.terminate();
      await new Promise<void>(resolve => peers.close(() => resolve()));
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length) throw new AggregateError(failures, 'Failed to observe the CDP exchange');
  }
}
