import { DEFAULT_CDP_PORT } from '../cdp/contracts';

/** 工作台连靶机的调试端口：URL ?cdp= 优先，其次宿主注入，最后默认 9222。 */
export function resolveCdpPort(search: string, injected?: number): number {
  const q = search.startsWith('?') ? search.slice(1) : search;
  const raw = new URLSearchParams(q).get('cdp');
  if (raw) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return n;
  }
  if (typeof injected === 'number' && Number.isFinite(injected) && injected > 0) return injected;
  return DEFAULT_CDP_PORT;
}

// Keep the original import path for existing workbench clients.
export * from '../cdp/ports';
