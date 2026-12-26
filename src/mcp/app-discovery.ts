import { win32 } from 'node:path';

type Candidate = {
  appPath: string;
  realPath: string;
  processName?: string;
  displayName?: string;
  productName?: string;
  fileDescription?: string;
  /** Trusted catalog names for this executable only. */
  aliases?: string[];
  running?: boolean;
  /** Only ports declared and owned by this exact running process. */
  ports?: number[];
};

export type DiscoveryInventory = Candidate[];
export type AppMatch = { name: string; appPath: string; running: boolean; ports: number[] };
export type AppMatches = { matches: AppMatch[]; truncated: boolean };

export const nameKey = (value: string) => value.trim().replace(/\.exe$/i, '').replace(/\s+/gu, '').toLowerCase();

export function appName(raw: unknown): string {
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f<>:"/\\|?*]/.test(raw)
      || [...raw.trim()].length > 120 || !nameKey(raw) || /^\.+$/.test(raw.trim())) {
    throw new Error('请提供一个具体的软件名 name（1 到 120 个字符），不要使用路径或通配符');
  }
  return raw.trim();
}

/** Determine relevance only. A name match does not establish that the file is accessible. */
export function matchingProgramName(key: string, item: Candidate): string | undefined {
  const exe = win32.basename(item.appPath);
  if (!/\.exe$/i.test(exe)) return;
  if (/^(?:unins\d*|uninstall(?:er)?|setup|installer|update|updater|squirrel|crashpad_handler)\.exe$/i.test(exe)) return;
  const same = (name?: string) => !!name && nameKey(name) === key;
  if (same(exe)) return exe.slice(0, -4);
  const alias = item.aliases?.find(same);
  if (alias) return alias;
  // Shared runtimes can advertise the same product name. Require matching installation metadata too.
  if (same(item.displayName) && (same(item.productName) || same(item.fileDescription))) return item.displayName;
}

export function matchLocalApps(name: string, inventory: DiscoveryInventory): AppMatches {
  const key = nameKey(appName(name));
  const unique = new Map<string, AppMatch>();
  for (const item of inventory) {
    if (!item.realPath || win32.basename(item.appPath).toLowerCase() !== win32.basename(item.realPath).toLowerCase()) continue;
    const label = matchingProgramName(key, item);
    if (!label) continue;
    const path = item.realPath.toLowerCase();
    if (!unique.has(path)) unique.set(path, { name: label, appPath: item.realPath, running: false, ports: [] });
  }
  // Only verified programs can introduce additional process names. An install folder may also contain helpers.
  const executables = new Set([key]);
  for (const match of unique.values()) executables.add(nameKey(win32.basename(match.appPath)));
  // A process may have only its path as evidence. Bind it after checking its installation.
  for (const item of inventory) {
    if (!item.running) continue;
    if (!item.realPath) {
      if (executables.has(nameKey(item.processName ?? '')) || item.aliases?.some(alias => nameKey(alias) === key)) {
        throw new Error('同名进程的路径无法核实，不能确认软件是否已运行');
      }
      continue;
    }
    if (win32.basename(item.appPath).toLowerCase() !== win32.basename(item.realPath).toLowerCase()) continue;
    const match = unique.get(item.realPath.toLowerCase());
    if (!match) continue;
    match.running = true;
    match.ports.push(...(item.ports ?? []));
  }
  const matches = [...unique.values()].sort((a, b) => a.appPath.localeCompare(b.appPath)).slice(0, 10);
  for (const match of matches) match.ports = [...new Set(match.ports)].sort((a, b) => a - b);
  return { matches, truncated: unique.size > matches.length };
}
