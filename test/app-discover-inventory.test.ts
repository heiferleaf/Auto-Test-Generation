import { describe, expect, it } from 'vitest';
import { matchLocalApps, type DiscoveryInventory } from '../src/mcp/app-discovery';

const name = 'Beacon+ (Desk)';
const file = 'Beacon+(Desk).exe';
const install = (folder: string, executable = file) => {
  const path = 'D:\\Local Apps\\' + folder + '\\' + executable;
  return { appPath: path, realPath: path };
};
const entry = (appPath: string, running = false, ports: number[] = []) => ({
  appPath, name: expect.any(String), running, ports,
});
const uncertain = /(?:无法|不能|未能)(?:核实|确认|确定|访问)|信息不全|拒绝访问|访问(?:受限|被拒绝)|权限不足|cannot (?:verify|confirm|determine)|access (?:is )?denied|permission denied/i;

describe('UC-01 installed and running application identity', () => {
  it('matches literal punctuation, case, spaces and extension without a preset or a running process', () => {
    const app = install('A');
    const inventory: DiscoveryInventory = [
      install('B', 'Beacon(Desk).exe'), install('C', 'Beacon+(Desk) Studio.exe'),
      install('D', 'BeaconDesk.exe'), install('Short', 'Beacon.exe'), app,
    ];
    const result = matchLocalApps('  beacon+ (desk).EXE  ', inventory);
    expect(result).toEqual({ matches: [entry(app.realPath)], truncated: false });
    expect(result.matches[0].name.toLowerCase().replaceAll(' ', '').replace(/\.exe$/, '')).toBe('beacon+(desk)');
  });

  it('rejects bad uninstall icons, redirecting links and maintenance executables even if the display name matches', () => {
    const linked = install('shortcut');
    const unrelated = install('different', 'Beacon+(Desk) Studio.exe');
    const rejected: DiscoveryInventory = [
      { ...unrelated, displayName: name },
      { ...linked, realPath: unrelated.realPath, displayName: name, running: true, ports: [43889] },
      { ...install('shared', 'shell.exe'), productName: name },
      { ...install('renamed', 'shell.exe'), displayName: 'Beacon+ Studio', fileDescription: name },
      ...['Update.exe', 'Setup.exe', 'Uninstall.exe'].map(executable => ({
        ...install('support', executable), displayName: name, productName: name, fileDescription: name,
      })),
    ];
    expect(matchLocalApps(name, rejected)).toEqual({ matches: [], truncated: false });
  });

  it('accepts a verified preset alias and corroborated file identities for products whose binary names differ', () => {
    const preset = { ...install('A', 'shell.exe'), aliases: [name] };
    const product = { ...install('B', 'shell.exe'), displayName: name, productName: name };
    const description = { ...install('C', 'shell.exe'), displayName: name, fileDescription: name };
    expect(matchLocalApps(name, [description, product, preset])).toEqual({
      matches: [entry(preset.realPath), entry(product.realPath), entry(description.realPath)], truncated: false,
    });
  });

  describe.each(['CanvasServiceX64', 'CanvasUpdater', 'CanvasCrashReporter'])(
    'auxiliary named for a differently named release binary: %s', fullName => {
      const product = 'Quill';
      const metadata = { productName: product, publisher: 'Pine Studio', fileDescription: 'Quill desk' };
      const launcher = { ...install('Quill', 'Quill.exe'), ...metadata, displayName: product };
      const release = (processName: string, port: number) => ({
        ...install('Quill\\release', processName), ...metadata, processName,
        nestedMain: true, running: true, ports: [port],
      });
      const auxiliary = release(fullName + '.exe', 45671);
      const main = release('Canvas.exe', 45672);

      it('excludes its own listener both alone and beside the genuine release', () => {
        const idle = { ...entry(launcher.realPath), name: product };
        const running = { ...idle, running: true, ports: [45672] };
        expect.soft(matchLocalApps(product, [launcher, auxiliary])).toEqual({ matches: [idle], truncated: false });
        for (const inventory of [[launcher, auxiliary, main], [main, auxiliary, launcher]]) {
          expect.soft(matchLocalApps(product, inventory)).toEqual({ matches: [running], truncated: false });
        }
      });

      it('keeps a separate registered product whose complete name matches the auxiliary', () => {
        // The three metadata fields in §5.93 establish an inferred association
        // across binaries. This process runs the exact registered entry.
        const own = install('Separate', fullName + '.exe');
        const registration = { ...own, displayName: fullName, productName: fullName };
        const direct = { ...own, processName: fullName + '.exe', running: true, ports: [45673] };
        const expected = { matches: [{ ...entry(own.realPath, true, [45673]), name: fullName }], truncated: false };
        const inventory = [launcher, auxiliary, main, registration, direct];
        expect.soft(matchLocalApps(fullName, inventory)).toEqual(expected);
        expect(matchLocalApps(fullName, inventory.slice().reverse())).toEqual(expected);
      });
    },
  );

  describe.each([
    'QuillHelper64', 'QuillAutoUpdater', 'QuillCrashReporter', 'QuillUpdater64-v3',
    'HelperQuill-x64', 'HelperQuill64', 'UpdaterQuill64', 'UpdateServiceQuill64',
    'QuillService', 'QuillService64', 'ServiceQuill64',
  ])('%s', fullName => {
    const product = 'Quill';
    const executable = fullName + '.exe';
    const metadata = { productName: product, publisher: 'Pine Studio', fileDescription: 'Quill desk' };
    const main = { ...install('Quill', 'Quill.exe'), ...metadata, displayName: product };
    const helper = { ...install('Quill', executable), ...metadata };

    it('does not turn a branded sibling into a launch entry or borrow a release listener', () => {
      const sibling = { ...helper, displayName: product };
      const release = {
        ...install('Quill\\release', executable), ...metadata, processName: executable,
        nestedMain: true, hasMainWindow: true, running: true, ports: [45671],
      };
      const idle = { matches: [{ ...entry(main.realPath), name: product }], truncated: false };
      expect.soft(matchLocalApps(product, [main, sibling])).toEqual(idle);
      expect(matchLocalApps(product, [main, release])).toEqual(idle);
    });

    it.each([
      { source: 'PATH', candidate: helper },
      { source: 'App Paths', candidate: { ...helper, displayName: executable } },
    ])('keeps the $source file identity even when a process only supplies its path and listener', ({ candidate }) => {
      const independent = {
        ...install('Separate', executable), ...metadata, displayName: fullName, productName: fullName,
      };
      const listener = (location: typeof helper, port: number) => ({
        appPath: location.appPath, realPath: location.realPath, processName: executable, running: true, ports: [port],
      });
      // The requested software may be present only on PATH or under its .exe
      // registration. Its own product name is evidence even before it runs.
      const standalone = { ...candidate, ...install('Separate', executable), productName: fullName };
      const label = expect.stringMatching(new RegExp('^' + fullName + '(?:\\.exe)?$', 'i'));
      expect.soft(matchLocalApps(fullName, [standalone])).toEqual({
        matches: [{ ...entry(standalone.realPath), name: label }], truncated: false,
      });
      expect.soft(matchLocalApps(fullName, [standalone, listener(standalone, 45672)])).toEqual({
        matches: [{ ...entry(standalone.realPath, true, [45672]), name: label }], truncated: false,
      });
      const verified = [independent, listener(independent, 45672)];
      const expected = {
        matches: [{ appPath: independent.realPath, name: fullName, running: true, ports: [45672] }], truncated: false,
      };
      expect.soft(matchLocalApps(fullName, verified)).toEqual(expected);
      expect.soft(matchLocalApps(fullName, [candidate, ...verified])).toEqual(expected);
      // The file carries the other product's version information. Neither
      // the order of sources nor a live same-name process can change that fact.
      const auxiliary = [candidate, listener(helper, 45671)];
      expect.soft(matchLocalApps(fullName, auxiliary)).toEqual({ matches: [], truncated: false });
      const inventory = [...auxiliary, ...verified];
      expect.soft(matchLocalApps(fullName, inventory)).toEqual(expected);
      expect(matchLocalApps(fullName, inventory.slice().reverse())).toEqual(expected);
    });
  });

  it('does not mark an installation idle when a same-name running process has no readable executable path', () => {
    const installed = install('A', 'Quill.exe');
    const inaccessible = { appPath: '', realPath: '', running: true, processName: 'Quill.EXE' };
    expect(() => matchLocalApps('Quill', [installed, inaccessible])).toThrow(uncertain);
    const other = { ...inaccessible, processName: 'Quill Studio.exe' };
    expect(matchLocalApps('Quill', [other, installed])).toEqual({
      matches: [entry(installed.realPath)], truncated: false,
    });
  });

  describe.each([
    { source: 'product name', identity: { displayName: name, productName: name } },
    { source: 'file description', identity: { displayName: name, fileDescription: name } },
    { source: 'trusted preset alias', identity: { aliases: [name] } },
  ])('a differently named binary verified by $source', ({ identity }) => {
    const installed = { ...install('A', 'Quill.exe'), ...identity };
    const inaccessible = { appPath: '', realPath: '', running: true, processName: 'QUILL.EXE' };

    it('reports uncertainty if a process matching the binary has no readable path', () => {
      expect(() => matchLocalApps(name, [inaccessible, installed])).toThrow(uncertain);
    });

    it('ignores an unreadable process that only shares the binary name prefix', () => {
      const other = { ...inaccessible, processName: 'Quill Studio.exe' };
      expect(matchLocalApps(name, [other, installed])).toEqual({
        matches: [entry(installed.realPath)], truncated: false,
      });
    });
  });

  it('keeps the first installation idle when only the second installation owns a port', () => {
    const first = install('A');
    const second = install('B');
    expect(matchLocalApps(name, [{ ...second, running: true, ports: [45672] }, first, second])).toEqual({
      matches: [entry(first.realPath), entry(second.realPath, true, [45672])], truncated: false,
    });
  });

  it('keeps distinct ports with their respective same-name installations', () => {
    const first = install('A');
    const second = install('B');
    const inventory: DiscoveryInventory = [
      first, second,
      { ...second, running: true, ports: [45671] },
      { ...first, running: true, ports: [45672] },
    ];
    expect(matchLocalApps(name, inventory)).toEqual({
      matches: [entry(first.realPath, true, [45672]), entry(second.realPath, true, [45671])], truncated: false,
    });
  });

  it('reports uncertainty when the only evidence is an unreadable matching process', () => {
    const inaccessible = { appPath: '', realPath: '', running: true, processName: file };
    expect(() => matchLocalApps(name, [inaccessible])).toThrow(uncertain);
  });

  it('coalesces one real installation across paths and processes without losing or duplicating verified ports', () => {
    const primary = install('A');
    const second = install('B');
    const inventory: DiscoveryInventory = [
      { ...second, running: true },
      { ...install('link'), realPath: primary.realPath, running: true, ports: [45671, 45673] },
      primary,
      { ...primary, running: true, ports: [45672, 45671] },
    ];
    const result = matchLocalApps(name, inventory);
    expect(result).toEqual({
      matches: [entry(primary.realPath, true, expect.arrayContaining([45671, 45672, 45673])), entry(second.realPath, true)],
      truncated: false,
    });
    expect(result.matches[0].ports).toHaveLength(3);
  });

  it('counts distinct matched paths before truncation and orders the retained ten independently of source order', () => {
    const ten = Array.from({ length: 10 }, (_, index) => install('App' + String(index).padStart(2, '0')));
    const expected = ten.map(app => entry(app.realPath));
    const exactly = [install('A', 'Other.exe'), ...ten.slice().reverse(), ten[4]];
    expect(matchLocalApps(name, exactly)).toEqual({ matches: expected, truncated: false });
    expect(matchLocalApps(name, [install('App10'), ...exactly])).toEqual({ matches: expected, truncated: true });
  });
});
