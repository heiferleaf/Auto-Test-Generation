import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { discoverWindowsApps } from '../src/mcp/windows-discovery';

const root = fileURLToPath(new URL('../', import.meta.url));
const inspectWindows = vi.hoisted(() => vi.fn<[], Promise<string>>());
vi.mock('../src/mcp/target-process', () => ({ inspectWindows }));
vi.mock('../src/cdp/launch-process', () => ({
  tcpListeners: async () => '  TCP    127.0.0.1:12345     0.0.0.0:0       LISTENING       4567',
}));

// Keep the catalog real. Both the system inventory and its executable paths are virtual.
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const fail = (code: string) => { throw Object.assign(new Error(code), { code }); };
  return {
    ...fs,
    realpathSync(path: string) {
      if (!path.startsWith('D:\\DiscoveryFixture\\')) return fs.realpathSync(path);
      if (path.includes('\\missing\\')) fail('ENOENT');
      if (path.includes('\\locked\\')) fail('EACCES');
      return path;
    },
    statSync(path: string) {
      if (!path.startsWith('D:\\DiscoveryFixture\\')) return fs.statSync(path);
      if (path.includes('\\restricted\\')) fail('EACCES');
      return { isFile: () => !path.includes('\\directory\\') };
    },
  };
});

const installed = { appPath: 'D:\\DiscoveryFixture\\installed\\Quill.exe' };
// A JavaScript initialization exception ("Cannot access ... before initialization")
// says nothing about whether the application identity could be established.
const uncertain = /(?:无法|不能|未能)(?:核实|确认|确定|访问)|不完整|信息不全|拒绝访问|访问(?:受限|被拒绝)|权限不足|incomplete discovery|cannot (?:verify|confirm|determine)|access (?:is )?denied|permission denied/i;
const idle = { name: expect.any(String), appPath: installed.appPath, running: false, ports: [] };
const running = (folder: string, processName = 'Quill.exe') => ({
  appPath: 'D:\\DiscoveryFixture\\' + folder + '\\' + processName,
  processName, running: true, pid: 4567, port: 12345,
});

function discover(name: string, ...entries: object[]) {
  inspectWindows.mockResolvedValue(JSON.stringify(entries));
  return discoverWindowsApps(root, name);
}

describe.runIf(process.platform === 'win32')('UC-01 Windows installation and process identity', () => {
  it('keeps the second verified path and its port separate from the idle installation', async () => {
    const other = running('second');
    await expect(discover('Quill', installed, other)).resolves.toEqual({
      matches: [idle, { ...idle, appPath: other.appPath, running: true, ports: [12345] }], truncated: false,
    });
  });

  it.each([
    ['realpath denied', 'locked'],
    ['stat denied', 'restricted'],
    ['process executable disappeared', 'missing'],
    ['path became a directory', 'directory'],
  ])('reports uncertainty instead of a unique idle installation for %s', async (_, folder) => {
    await expect(discover('Quill', installed, running(folder))).rejects.toThrow(uncertain);
  });

  it('also checks the binary name of a verified installation with a different product name', async () => {
    const name = 'Paper Desk';
    const product = { ...installed, displayName: name, productName: name };
    await expect(discover(name, product)).resolves.toEqual({ matches: [idle], truncated: false });
    await expect(discover(name, running('locked', 'QUILL.EXE'), product)).rejects.toThrow(uncertain);
  });

  it.each(['Setup.exe', 'Quill Helper.exe'])('ignores an inaccessible unrelated %s', async processName => {
    await expect(discover('Quill', installed, running('locked', processName)))
      .resolves.toEqual({ matches: [idle], truncated: false });
  });

  it.each([
    { evidence: 'executable name', blocked: { appPath: 'D:\\DiscoveryFixture\\locked\\Quill.exe' } },
    { evidence: 'product metadata', blocked: {
      appPath: 'D:\\DiscoveryFixture\\restricted\\shell.exe', displayName: 'Quill', productName: 'Quill',
    } },
  ])('reports incomplete discovery for an inaccessible installation matching by $evidence', async ({ blocked }) => {
    await expect(discover('Quill', blocked)).rejects.toThrow(uncertain);
    await expect(discover('Quill', installed, blocked)).rejects.toThrow(uncertain);
  });

  it('ignores an inaccessible installer even when its product metadata matches', async () => {
    const setup = { appPath: 'D:\\DiscoveryFixture\\locked\\Setup.exe', displayName: 'Quill', productName: 'Quill' };
    await expect(discover('Quill', installed, setup)).resolves.toEqual({ matches: [idle], truncated: false });
  });

  it('ignores stale installation records without inferring that a process exists', async () => {
    const stale = { appPath: 'D:\\DiscoveryFixture\\missing\\Quill.exe' };
    await expect(discover('Quill', stale)).resolves.toEqual({ matches: [], truncated: false });
    await expect(discover('Quill', stale, installed)).resolves.toEqual({ matches: [idle], truncated: false });
  });
});
