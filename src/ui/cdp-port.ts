import { DEFAULT_CDP_PORT } from '../cdp/contracts';

/** 只有未指定目标才允许沿用宿主或默认端口。 */
export function resolveCdpPort(search: string, injected?: number): number {
  const ports = new URLSearchParams(search).getAll('cdp');
  if (ports.length) {
    const raw = ports[0];
    const port = Number(raw);
    if (ports.length !== 1 || !/^[0-9]+$/.test(raw) || port < 1 || port > 65535) {
      throw new RangeError('调试端口无效。请检查工作台地址，只填写一个 1 至 65535 之间的十进制端口。');
    }
    return port;
  }
  if (typeof injected === 'number' && Number.isInteger(injected) && injected > 0 && injected <= 65535) return injected;
  return DEFAULT_CDP_PORT;
}

// Keep the original import path for existing workbench clients.
export * from '../cdp/ports';
