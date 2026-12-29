/** Browser/Node-neutral RPC transport. It never retries a request after a possible delivery. */
export type RpcSocket = {
  onopen: ((event: any) => void) | null;
  onclose: ((event: any) => void) | null;
  onerror: ((event: any) => void) | null;
  onmessage: ((event: any) => void) | null;
  send(data: string): void;
  close(): void;
};
export type RpcOptions = {
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  playbackTimeoutMs?: number;
  createSocket?: (url: string) => RpcSocket;
  validateRequest?: (method: string, payload: string) => void;
};
export class RpcTransportError extends Error {
  constructor(public readonly code: string, public readonly delivery: 'not-sent' | 'unknown', public readonly method?: string) {
    super(`${code}${method ? ` (${method})` : ''}: ${delivery === 'unknown' ? '执行结果未确认，请勿自动重试' : '请求未发出，连接不可用'}`);
    this.name = 'RpcTransportError';
  }
}
type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; method: string };

export class RpcClient {
  readonly socket!: RpcSocket;
  private ready: Promise<void>;
  private closed?: string;
  private opened = false;
  private seq = 0;
  private pending = new Map<number, Pending>();
  private listeners = new Map<string, Set<(data: unknown) => void>>();
  private requestTimeout: number;
  private readonly validateRequest?: RpcOptions['validateRequest'];
  private terminate?: (code: string) => void;
  get isClosed(): boolean { return this.closed !== undefined; }

  constructor(url: string, options: RpcOptions = {}) {
    const opts = options ?? {};
    this.validateRequest = opts.validateRequest;
    this.requestTimeout = opts.requestTimeoutMs ?? 30_000;
    let resolveReady!: () => void, rejectReady!: (error: Error) => void;
    this.ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
    // A socket can fail before the first call; preserve the rejection for callers without an unhandled promise.
    void this.ready.catch(() => {});
    const timer = setTimeout(() => end('CONNECT_TIMEOUT'), opts.connectTimeoutMs ?? 30_000);
    const end = (code: string) => {
      if (this.closed) return;
      this.closed = code;
      clearTimeout(timer);
      rejectReady(new RpcTransportError(code, 'not-sent'));
      for (const entry of this.pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new RpcTransportError(code, 'unknown', entry.method));
      }
      this.pending.clear();
      this.emit('transport-close', { code, opened: this.opened });
      try { this.socket?.close(); } catch { /* The terminal state is already recorded. */ }
    };
    this.terminate = end;
    try {
      this.socket = (opts.createSocket ?? (address => new WebSocket(address) as unknown as RpcSocket))(url);
      this.socket.onopen = () => { if (!this.closed) { this.opened = true; clearTimeout(timer); resolveReady(); } };
      this.socket.onclose = () => end('TRANSPORT_CLOSED');
      this.socket.onerror = () => end('TRANSPORT_ERROR');
      this.socket.onmessage = event => {
        // Events already queued by a closed socket no longer describe the active session.
        if (this.closed) return;
        let msg: any;
        try { msg = JSON.parse(String(event.data)); } catch { return; }
        if (msg?.type === 'event' && typeof msg.event === 'string') { this.emit(msg.event, msg.data); return; }
        if (typeof msg?.id !== 'number' || typeof msg?.ok !== 'boolean') return;
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id); clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(String(msg.error ?? 'RPC 失败')));
      };
    } catch { end('TRANSPORT_ERROR'); }
  }

  on(event: string, listener: (data: unknown) => void): void {
    if (!this.listeners.has(event)) this.listeners.set(event, new Set());
    this.listeners.get(event)!.add(listener);
  }
  off(event: string, listener: (data: unknown) => void): void { this.listeners.get(event)?.delete(listener); }
  private emit(event: string, data: unknown): void {
    for (const listener of this.listeners.get(event) ?? []) {
      try { listener(data); } catch { /* A subscriber cannot suppress another subscriber or an RPC result. */ }
    }
  }
  async call<T>(method: string, args: unknown[] = [], timeoutMs = this.requestTimeout, expectedPort?: number): Promise<T> {
    await this.ready;
    if (this.closed) throw new RpcTransportError(this.closed, 'not-sent', method);
    const id = ++this.seq;
    const payload = JSON.stringify({ id, method, args: args ?? [], expectedPort });
    this.validateRequest?.(method, payload);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new RpcTransportError('RPC_TIMEOUT', 'unknown', method));
      }, timeoutMs);
      this.pending.set(id, { resolve: value => resolve(value as T), reject, timer, method });
      try { this.socket.send(payload); }
      catch {
        clearTimeout(timer); this.pending.delete(id);
        reject(new RpcTransportError('SEND_FAILED', 'unknown', method));
      }
    });
  }
  close(): void { this.terminate?.('TRANSPORT_CLOSED'); }
}
