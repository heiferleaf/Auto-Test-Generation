import type { IncomingMessage } from 'node:http';

/** HTTP and its WebSocket upgrade have the same boundary. Local Node clients
 * may omit Origin. This does not authenticate or isolate local processes. */
export function acceptsWorkbenchRequest(request: IncomingMessage): boolean {
  const { localPort, remoteAddress } = request.socket;
  if (!localPort || (remoteAddress !== '127.0.0.1' && remoteAddress !== '::1'
    && remoteAddress !== '::ffff:127.0.0.1')) return false;

  const { host, origin } = request.headersDistinct;
  if (host?.length !== 1) return false;
  const authority = host[0].toLowerCase();
  const suffix = ':' + localPort;
  const hostname = authority.endsWith(suffix) ? authority.slice(0, -suffix.length)
    : localPort === 80 ? authority : undefined;
  if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname !== '[::1]') return false;

  const expected = 'http://' + hostname + (localPort === 80 ? '' : suffix);
  return origin === undefined || (origin.length === 1 && origin[0] === expected);
}
