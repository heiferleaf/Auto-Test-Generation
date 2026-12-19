import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

interface OwnedChrome {
  profile: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

const live = Boolean(process.env.INDEPENDENT_CHROME_EXE);
describe.each([
  ['EditContextOwnerChrome', './helpers/independent-editcontext-owner-owned-chrome.mjs'],
  ['EditContextVisualOwnerChrome', './helpers/independent-editcontext-visual-owner-owned-chrome.mjs'],
])('%s profile ownership', (name, file) => {
  let root: string;
  let sibling: string;
  let chrome: OwnedChrome;

  beforeEach(async () => {
    // Playwright caches its artifact root at import time.
    const helpers: Record<string, new () => OwnedChrome> = await import(file);
    root = mkdtempSync(join(tmpdir(), 'owned-chrome-test-'));
    for (const key of ['TEMP', 'TMP', 'TMPDIR']) vi.stubEnv(key, root);
    sibling = join(root, 'other.txt');
    writeFileSync(sibling, 'untouched');
    chrome = new helpers[name]();
  });

  function launchedChild(): ChildProcess | undefined {
    return vi.mocked(spawn).mock.results.find(result =>
      result.value?.spawnfile === process.env.INDEPENDENT_CHROME_EXE)?.value;
  }

  afterEach(async () => {
    // A broken stop() must fail the test before we reap our own child.
    const child = launchedChild();
    try {
      if (child?.pid && child.exitCode === null && child.signalCode === null) {
        const exited = once(child, 'exit');
        child.kill();
        await exited;
      }
    } finally {
      vi.unstubAllEnvs();
      vi.clearAllMocks();
      if (root) rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  function ownedProfile() {
    const profile = chrome.profile;
    expect(realpathSync(profile).startsWith(realpathSync(root) + sep)).toBe(true);
    expect(statSync(profile).isDirectory()).toBe(true);
    return profile;
  }

  function reuse(profile: string) {
    mkdirSync(profile, { recursive: true });
    const reused = join(profile, 'new-owner.txt');
    writeFileSync(reused, 'preserve');
    return reused;
  }

  async function verifyReleased(profile: string) {
    expect(readFileSync(sibling, 'utf8')).toBe('untouched');
    expect(existsSync(profile)).toBe(false);
    const reused = reuse(profile);
    await chrome.stop();
    expect(readFileSync(reused, 'utf8')).toBe('preserve');
    expect(readFileSync(sibling, 'utf8')).toBe('untouched');
  }

  it('releases the profile before rejecting with the original launch error', async () => {
    const failure = new Error('spawn failed');
    vi.stubEnv('INDEPENDENT_CHROME_EXE', sibling);
    let profile = '';
    vi.mocked(spawn).mockImplementationOnce(() => {
      profile = ownedProfile();
      throw failure;
    });
    await expect(chrome.start()).rejects.toBe(failure);
    await verifyReleased(profile);
  });

  it('preserves a replacement directory even before the first cleanup', async () => {
    vi.stubEnv('INDEPENDENT_CHROME_EXE', sibling);
    const failure = new Error('spawn failed after replacement');
    let reused = '';
    vi.mocked(spawn).mockImplementationOnce(() => {
      const profile = ownedProfile();
      renameSync(profile, join(root, 'original-profile'));
      reused = reuse(profile);
      throw failure;
    });
    await expect(chrome.start()).rejects.toBe(failure);
    expect(readFileSync(reused, 'utf8')).toBe('preserve');
    await chrome.stop();
    expect(readFileSync(reused, 'utf8')).toBe('preserve');
    expect(readFileSync(sibling, 'utf8')).toBe('untouched');
  });

  it('releases the profile if a real child exits before CDP is ready', async () => {
    vi.stubEnv('INDEPENDENT_CHROME_EXE', process.execPath);
    const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    let profile = '';
    vi.mocked(spawn).mockImplementationOnce(() => {
      profile = ownedProfile();
      return actual.spawn(process.execPath, ['-e', 'process.exit(37)']);
    });
    await expect(chrome.start()).rejects.toThrow();
    expect(launchedChild()?.exitCode).toBe(37);
    await verifyReleased(profile);
  }, 30_000);

  it.runIf(live)('releases the profile on real shutdown and leaves a reused path alone', async () => {
    let profile: string;
    try {
      await chrome.start();
      profile = ownedProfile();
    } finally {
      await chrome.stop();
    }
    const child = launchedChild();
    expect(child?.pid).toBeGreaterThan(0);
    expect(child?.exitCode ?? child?.signalCode).not.toBeNull();
    await verifyReleased(profile);
  }, 30_000);
});
