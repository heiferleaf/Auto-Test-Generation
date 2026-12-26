import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { launchOwnedTarget } from '../src/mcp/launch-target';
import { browserCommand, windowsTargetRuntime, type TargetRuntime } from '../src/mcp/target-process';

const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = join(root, 'test/fixtures/launcher-handoff.cjs');
type Scenario = 'electron' | 'normal' | 'wrong-profile' | 'wrong-port' | 'sibling' | 'grandchild'
  | 'ack-only' | 'replace' | 'replace-after-exit';
type Identity = { pid: number; parent: number; args: string[] };

function alive(pid: number) {
  // Signal 0 checks process existence without requesting termination.
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function freePort() {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = (listener.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

async function setup(mode: Scenario) {
  const port = await freePort();
  const dir = await mkdtemp(join(tmpdir(), 'ATG handoff-'));
  const inode = (await lstat(dir, { bigint: true })).ino;
  const file = (name: string) => join(dir, name);
  const profile = file('isolated profile');
  const processes: ChildProcess[] = [];
  let launcher: ChildProcess;
  function start(role: string, args: readonly string[]) {
    const child = spawn(process.execPath, [fixture, ...args], {
      stdio: 'ignore', windowsHide: true,
      env: { ...process.env, HANDOFF_DIR: dir, HANDOFF_MODE: mode, HANDOFF_ROLE: role, HANDOFF_PORT: String(port) },
    });
    processes.push(child);
    return child;
  }
  // Substitute only the executable and its private test directory. Readiness,
  // ownership checks and shutdown use the actual Windows launch runtime.
  const runtime: TargetRuntime = {
    ...windowsTargetRuntime,
    resolveExecutable: async () => process.execPath,
    createProfile: async () => { await mkdir(profile); return profile; },
    spawn: (_exe, args) => {
      launcher = start('launcher', args);
      if (mode === 'sibling') start('browser', args);
      return launcher;
    },
  };
  const launch = () => launchOwnedTarget({ root, name: 'vscode', port, runtime });
  const mark = (name: string) => writeFileSync(file(name), '');
  const marked = (name: string) => existsSync(file(name));
  const identity = (role = 'browser'): Identity => JSON.parse(readFileSync(file(role + '.json'), 'utf8'));
  function verifySingleClose() {
    const events: { connection: number; event: string }[] = readFileSync(file('browser.jsonl'), 'utf8')
      .trim().split(/\r?\n/).map(line => JSON.parse(line));
    const closes = events.filter(item => item.event === 'close');
    expect(closes).toHaveLength(1);
    expect(events.slice(0, events.indexOf(closes[0]))).toContainEqual({
      connection: closes[0].connection, event: 'identity-replied',
    });
  }
  async function verifyPeer(role = 'browser') {
    const peer = identity(role);
    expect(peer.pid).not.toBe(launcher.pid);
    if (mode === 'grandchild') {
      const relay = identity('relay');
      expect(relay.parent).toBe(launcher.pid);
      expect(relay.pid).not.toBe(launcher.pid);
      expect(alive(relay.pid)).toBe(true);
      expect(peer.parent).toBe(relay.pid);
    } else {
      expect(peer.parent).toBe(mode === 'sibling' || role === 'replacement' ? process.pid : launcher.pid);
    }
    expect(peer.args).toEqual(expect.arrayContaining([
      '--remote-debugging-port=' + (mode === 'wrong-port' ? 0 : port),
      '--user-data-dir=' + profile + (mode === 'wrong-profile' ? '-other' : ''),
    ]));
    expect(await browserCommand(port, 'SystemInfo.getProcessInfo')).toMatchObject({
      processInfo: expect.arrayContaining([expect.objectContaining({ type: 'browser', id: peer.pid })]),
    });
    return peer;
  }
  async function replace() {
    const original = identity();
    mark('release');
    // Do not even start the new peer until the requested precondition is met.
    await vi.waitFor(() => {
      if (mode === 'replace-after-exit') expect(alive(original.pid)).toBe(false);
      else expect(marked('browser.released')).toBe(true);
    }, { timeout: 5000 });
    start('replacement', original.args);
    return vi.waitFor(() => verifyPeer('replacement'), { timeout: 5000 });
  }
  async function exitAll() {
    mark('cleanup');
    await vi.waitFor(() => {
      for (const child of processes) expect(child.exitCode ?? child.signalCode).not.toBeNull();
      for (const name of ['relay.pid', 'browser.pid']) {
        if (marked(name)) expect(alive(Number(readFileSync(file(name), 'utf8')))).toBe(false);
      }
    }, { timeout: 8000 });
  }
  async function cleanup() {
    await exitAll();
    const current = await lstat(dir, { bigint: true });
    if (!current.isDirectory() || current.ino !== inode) throw new Error('Replaced test directory ' + dir);
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
  return { port, launch, verifyPeer, verifySingleClose, replace, marked, exitAll, cleanup,
    launcherAlive: () => alive(launcher.pid!) };
}

describe.runIf(process.platform === 'win32')('UC-01 brokered Windows CDP launch', () => {
  for (const mode of ['normal', 'electron'] as const) {
    it.skipIf(mode === 'electron' && !process.env.ATG_RENDERED_TEXT_ELECTRON)(
      'adopts a verified direct child and waits for the browser and launcher to exit (' + mode + ')', async () => {
        const f = await setup(mode);
        try {
          const owned = await f.launch();
          expect(owned.result).toMatchObject({ port: f.port, name: 'vscode' });
          const peer = await f.verifyPeer();
          expect(f.launcherAlive()).toBe(true);
          if (mode === 'electron') {
            await vi.waitFor(async () => {
              const pages = await (await fetch(owned.result.jsonUrl)).json();
              expect(pages).toContainEqual(expect.objectContaining({ type: 'page', title: 'Handoff specimen' }));
            }, { timeout: 5000 });
          }
          expect(await owned.stop()).toBe(true);
          expect(alive(peer.pid)).toBe(false);
          expect(f.launcherAlive()).toBe(false);
          if (mode === 'normal') f.verifySingleClose();
        } finally { await f.cleanup(); }
      }, 45_000);
  }

  it.each(['wrong-port', 'wrong-profile', 'sibling', 'grandchild'] as const)(
    'rejects a responsive %s peer, cleaning only the launcher', async mode => {
      const f = await setup(mode);
      try {
        await expect(f.launch()).rejects.toThrow(/所有权|归属|ownership|身份/i);
        expect(f.launcherAlive()).toBe(false);
        const peer = await f.verifyPeer();
        expect(alive(peer.pid)).toBe(true);
        expect(f.marked('browser.close')).toBe(false);
      } finally { await f.cleanup(); }
    }, 45_000);

  it('does not equate a close acknowledgement and a lost endpoint with process exit', async () => {
    const f = await setup('ack-only');
    try {
      const owned = await f.launch();
      const peer = await f.verifyPeer();
      const stopped = await owned.stop();
      const runningAtReturn = alive(peer.pid);
      expect(f.marked('browser.close')).toBe(true);
      await vi.waitFor(() => expect(f.marked('browser.released')).toBe(true), { timeout: 5000 });
      f.verifySingleClose();
      expect(stopped).toBe(!runningAtReturn);
    } finally { await f.cleanup(); }
  }, 45_000);

  it('does not claim a stop when both launcher and browser already exited before the call', async () => {
    const f = await setup('normal');
    try {
      const owned = await f.launch();
      const original = await f.verifyPeer();
      expect(f.launcherAlive()).toBe(true);
      await f.exitAll();
      expect(f.launcherAlive()).toBe(false);
      expect(alive(original.pid)).toBe(false);
      expect(await owned.stop()).toBe(false);
      expect(f.marked('browser.close')).toBe(false);
    } finally { await f.cleanup(); }
  }, 45_000);

  it.each(['replace', 'replace-after-exit'] as const)(
    'never closes a replacement on the same port (%s)', async mode => {
      const f = await setup(mode);
      try {
        const owned = await f.launch();
        const original = await f.verifyPeer();
        const replacement = await f.replace();
        expect(f.launcherAlive()).toBe(true);
        expect(alive(original.pid)).toBe(mode === 'replace');
        expect(replacement.pid).not.toBe(original.pid);
        const stopped = await owned.stop();
        if (mode === 'replace') expect(stopped).toBe(!alive(original.pid));
        expect(f.marked('replacement.close')).toBe(false);
        expect(await f.verifyPeer('replacement')).toEqual(replacement);
      } finally { await f.cleanup(); }
    }, 45_000);
});
