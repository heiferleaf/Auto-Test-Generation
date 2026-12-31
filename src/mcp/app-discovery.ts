import { win32 } from 'node:path';

type Candidate = {
  appPath: string;
  realPath: string;
  processName?: string;
  displayName?: string;
  productName?: string;
  fileDescription?: string;
  publisher?: string;
  /** A separate, non-helper executable found below an installation entry. */
  nestedMain?: boolean;
  hasMainWindow?: boolean;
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

const auxiliarySuffix = /(?:service|(?:helper|unins\d*|uninstall(?:er)?|setup|installer|(?:auto)?updater?|squirrel|crashpadhandler|crashreporter|renderer)(?:service)?)(?:x86|x64|arm64|32|64)?$/i;
const auxiliaryName = new RegExp('^' + auxiliarySuffix.source, 'i');

// A package can tag every .exe with its product's name, including a sibling
// helper or a branded updater. Use this filter only for inferred matches.
function isAuxiliary(key: string, path: string): boolean {
  const stem = win32.basename(path).replace(/\.exe$/i, '');
  if (stem.split(/[-_. ]+/).some(part => auxiliaryName.test(part))) return true;
  // Ignore a trailing release label only while classifying inferred helper names.
  const name = nameKey(stem.replace(/[-_. ]v?\d+(?:\.\d+)*$/i, '')).replace(/[-_.]/g, '');
  const product = key.replace(/[-_.]/g, '');
  const base = name.replace(/(?:x86|x64|arm64|32|64)$/, '');
  // A helper can be named after the release binary instead of the launcher.
  // A prefix alone is weaker evidence, so also require the full product name.
  return auxiliarySuffix.test(name) ||
    (name.endsWith(product) && auxiliaryName.test(name.slice(0, -product.length))) ||
    (base.endsWith(product) && auxiliaryName.test(base.slice(0, -product.length)));
}

/** Determine relevance only. A name match does not establish that the file is accessible. */
export function matchingProgramName(key: string, item: Candidate): string | undefined {
  const exe = win32.basename(item.appPath);
  if (!/\.exe$/i.test(exe)) return;
  if (/^(?:unins\d*|uninstall(?:er)?|setup|installer|update|updater|squirrel|crashpad_handler)\.exe$/i.test(exe)) return;
  const same = (name?: string) => !!name && nameKey(name) === key;
  if (same(exe)) {
    // An App Paths display name can be the executable filename itself.
    // Only corroborating product metadata can distinguish a branded helper.
    if (item.productName && !same(item.productName)
        && isAuxiliary(nameKey(item.productName), exe)) return;
    return exe.slice(0, -4);
  }
  const alias = item.aliases?.find(same);
  if (alias) return alias;
  if (isAuxiliary(key, exe)) return;
  // Shared runtimes can advertise the same product name. Require matching installation metadata too.
  if (same(item.displayName) && (same(item.productName) || same(item.fileDescription))) return item.displayName;
}

function productIdentity(candidate: Candidate): string | undefined {
  const product = candidate.productName && nameKey(candidate.productName);
  const publisher = candidate.publisher?.trim().toLowerCase();
  const description = candidate.fileDescription?.trim().toLowerCase();
  if (product && publisher && description) return JSON.stringify([product, publisher, description]);
}

// Index only verified entries. Do not scan installation directories for other executables.
class Installations {
  private readonly entries = new Map<string, AppMatch | null>();

  constructor(private readonly key: string) {}

  add(entry: Candidate, match: AppMatch): void {
    // A verified catalog alias identifies the launcher only. A release process
    // must still have exactly the same product, publisher and description.
    if (nameKey(entry.productName ?? '') !== this.key && !entry.aliases?.some(alias => nameKey(alias) === this.key)) return;
    const identity = productIdentity(entry);
    if (!identity) return;
    const dir = win32.dirname(match.appPath).toLowerCase();
    if (dir === win32.parse(dir).root) return;
    const index = dir + '\0' + identity;
    const prior = this.entries.get(index);
    this.entries.set(index, prior === undefined || prior === match ? match : null);
  }

  owner(process: Candidate): AppMatch | undefined {
    if (!process.nestedMain || (!process.hasMainWindow && !process.ports?.length)) return;
    if (isAuxiliary(this.key, process.realPath) ||
        (process.productName && isAuxiliary(nameKey(process.productName), process.realPath))) return;
    const identity = productIdentity(process);
    if (!identity) return;
    // Recheck resolved paths. A lexical prefix or a junction outside the installation is insufficient.
    let dir = win32.dirname(process.realPath).toLowerCase();
    const root = win32.parse(dir).root;
    if (!root) return;
    let result: AppMatch | undefined;
    while (dir !== root) {
      dir = win32.dirname(dir);
      const match = this.entries.get(dir + '\0' + identity);
      if (match === null || (match && result)) return;
      if (match) result = match;
    }
    return result;
  }
}

export function matchLocalApps(name: string, inventory: DiscoveryInventory): AppMatches {
  const key = nameKey(appName(name));
  const unique = new Map<string, AppMatch>();
  const installations = new Installations(key);
  // A process row sometimes has only a path and a port. It may confirm that
  // a verified file is running, but cannot turn a rejected helper into an app.
  const identifiedFiles = new Set<string>();
  for (const file of inventory) {
    if (!file.running && file.realPath && file.productName
        && win32.basename(file.appPath).toLowerCase() === win32.basename(file.realPath).toLowerCase()) {
      identifiedFiles.add(file.realPath.toLowerCase());
    }
  }
  for (const item of inventory) {
    if (!item.realPath || win32.basename(item.appPath).toLowerCase() !== win32.basename(item.realPath).toLowerCase()) continue;
    const path = item.realPath.toLowerCase();
    if (item.running && identifiedFiles.has(path)) continue;
    const label = matchingProgramName(key, item);
    if (!label) continue;
    if (!unique.has(path)) unique.set(path, { name: label, appPath: item.realPath, running: false, ports: [] });
    if (!item.running) installations.add(item, unique.get(path)!);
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
    const match = unique.get(item.realPath.toLowerCase()) ?? installations.owner(item);
    if (!match) continue;
    match.running = true;
    match.ports.push(...(item.ports ?? []));
  }
  const matches = [...unique.values()].sort((a, b) => a.appPath.localeCompare(b.appPath)).slice(0, 10);
  for (const match of matches) match.ports = [...new Set(match.ports)].sort((a, b) => a - b);
  return { matches, truncated: unique.size > matches.length };
}
