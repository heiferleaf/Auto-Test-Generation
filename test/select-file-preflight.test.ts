import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { runScript } from '../src/executor/executor';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import { exportScript, importScript } from '../src/script/io';
import { KernelSession } from '../src/session/kernel-session';
import type { Script } from '../src/types/step';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { independentDom } from './helpers/independent-dom';
import { independentFrameRealm } from './helpers/independent-frame-realm';

const reference = 'docs/sample.txt';
const attach = {
  id: 'proof', type: 'selectFile', source: 'agent', locator: { css: '#proof' }, params: { files: [reference] },
} as const;
const conditional = (files: unknown): Script => JSON.parse(JSON.stringify({
  schema: 'electron-auto-test/step/v2', app: { name: 'Local draft preview' },
  steps: [
    { id: 'submit', type: 'click', source: 'agent', locator: { css: '#submit' } },
    {
      id: 'optional', type: 'snapshot', source: 'agent', control: { kind: 'if', condition: { kind: 'expr', value: 'false' } },
      children: [{ ...attach, params: { files } }],
    },
  ],
}));

describe('selectFile preflight on unselected branches', () => {
  let sandbox: string;
  let root: string;
  let adapter: PlaywrightCdpAdapter;
  let submitted: number;

  beforeAll(async () => {
    sandbox = await mkdtemp(join(tmpdir(), 'select-file-private-'));
    root = join(sandbox, 'fixtures');
    await mkdir(join(root, 'docs'), { recursive: true });
    await mkdir(join(sandbox, 'fixtures-other'));
    await writeFile(join(root, reference), 'allowed synthetic file');
    await writeFile(join(sandbox, 'fixtures-other/sample.txt'), 'outside synthetic file');
    await symlink(join(sandbox, 'fixtures-other'), join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
  });

  beforeEach(async () => {
    submitted = 0;
    vi.stubEnv('ATG_TEST_FILE_ROOT', root);
    // Only the connection and business effects are simulated. Both directory trees and the escaping link are real.
    prepareTransportConnection(async () => false);
    adapter = new PlaywrightCdpAdapter();
    await adapter.connect({ port: 9222 });
    vi.spyOn(adapter, 'click').mockImplementation(async () => { submitted++; });
    vi.spyOn(adapter, 'readExpression').mockImplementation(async code => {
      expect(code).toBe('false');
      return false;
    });
  });

  afterEach(async () => {
    try { await adapter?.disconnect(); }
    finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
  });
  afterAll(async () => { if (sandbox) await rm(sandbox, { recursive: true, force: true }); });

  async function rejectBeforeSubmit(files: unknown, relative?: string) {
    const error = await runScript(adapter, conditional(files)).then(() => undefined, (cause: Error) => cause);
    expect.soft(submitted).toBe(0);
    expect(error).toMatchObject({ stepId: 'proof' });
    expect(error!.message).toMatch(/files|文件|附件/i);
    expect(error!.message).not.toContain('select-file-private-');
    if (relative) expect(error!.message).toContain(relative);
  }

  it('executes the preceding action only once when all references are available', async () => {
    await runScript(adapter, conditional([reference]));
    expect(submitted).toBe(1);
    expect(adapter.readExpression).toHaveBeenCalledOnce();
  });

  it('imports and exports before root configuration, but cannot run until configured', async () => {
    // beforeEach registered the original value for restoration. Vitest 1 only accepts strings in stubEnv.
    delete process.env.ATG_TEST_FILE_ROOT;
    const body = conditional([reference]);
    expect(JSON.parse(exportScript(importScript(JSON.stringify(body))))).toEqual(body);
    await rejectBeforeSubmit([reference], reference);
  });

  it('rejects an absolute host reference even when it points inside the configured root', async () => {
    await rejectBeforeSubmit([join(root, reference)]);
  });

  it('script.import identifies the invalid array entry and its step without disclosing a host path', async () => {
    const deps = createLiveSession();
    try {
      const json = JSON.stringify(conditional([reference, join(root, reference)]));
      const reply = await dispatchTool('script.import', { json }, deps);
      if (reply.ok) throw new Error('script.import accepted an absolute reference');
      expect(reply.error).not.toContain('select-file-private-');
      expect.soft(reply.error).toContain('proof');
      expect(reply.error).toContain('params.files[1]');
    } finally {
      await deps.dispose();
    }
  });

  it.runIf(process.platform === 'win32')('blocks Submit while an unselected file is exclusively locked', async () => {
    // Hold the file open until this test closes stdin. The handshake and independent read verify the actual lock.
    const path = join(root, reference);
    const owner = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
      $ErrorActionPreference = 'Stop'
      $lock = [IO.File]::Open($env:ATG_LOCK_SAMPLE, 'Open', 'Read', 'None')
      try { [Console]::WriteLine('ready'); [void][Console]::ReadLine() } finally { $lock.Dispose() }
    `], { windowsHide: true, env: { ...process.env, ATG_LOCK_SAMPLE: path }, timeout: 10_000 });
    const closed = once(owner, 'close');
    try {
      const [ready] = await Promise.race([once(owner.stdout, 'data'), closed]);
      expect(String(ready).trim()).toBe('ready');
      await expect(readFile(path)).rejects.toMatchObject({ code: 'EBUSY' });
      await rejectBeforeSubmit([reference], reference);
    } finally {
      owner.stdin.end();
      await closed;
    }
  }, 15_000);

  it('keeps a lost file acknowledgement unknown after one delivery through KernelSession', async () => {
    const browser = await vi.mocked(chromium.connectOverCDP).mock.results[0].value;
    const page = browser.contexts()[0].pages()[0];
    const { window } = independentDom('<input type="file" id="proof">', page.url());
    const { parent } = independentFrameRealm(window);
    const delivered: string[] = [];
    // Keep session, executor and adapter real. Only the Playwright element accepts the synthetic file and loses its reply.
    const input = {
      setInputFiles: async (paths: string[]) => {
        delivered.push(await readFile(paths[0], 'utf8'));
        throw new Error('Missing reply for ' + paths[0]);
      },
      dispose: vi.fn(async (release: () => Promise<void>) => release()),
    };
    Object.assign(page, {
      ...parent,
      async evaluateHandle(...args: Parameters<typeof parent.evaluateHandle>) {
        const handle = await parent.evaluateHandle(...args);
        // Resolve the actual renderer object. A document handle used to capture
        // the failure scene must never count as an attachment or its release.
        if (await handle.evaluate(value => value === document.querySelector('input[type=file]#proof'))) {
          const release = handle.dispose;
          Object.assign(handle, { setInputFiles: input.setInputFiles, dispose: () => input.dispose(release) });
        }
        return handle;
      },
    });
    const session = new KernelSession(adapter, () => undefined);
    try {
      const body = conditional([reference]);
      body.steps = [body.steps[1].children![0], body.steps[0]];
      const result = await session.playback(body);
      expect(delivered).toEqual(['allowed synthetic file']);
      expect(input.dispose).toHaveBeenCalledOnce();
      expect(submitted).toBe(0);
      expect(result).toMatchObject({ ok: false, failedStepId: 'proof' });
      expect(result.error).toMatch(/未确认|不确定/);
      expect(JSON.stringify({ result, state: session.state })).not.toContain('select-file-private-');
      expect(session.state.run).toMatchObject({ status: 'unknown', failure: { stepId: 'proof' } });
    } finally {
      try { session.dispose(); } finally { window.close(); }
    }
  });

  it.each(['outside/sample.txt', 'docs/missing.txt', 'docs'])('rejects %s even after a valid file', async relative => {
    await rejectBeforeSubmit([reference, relative], relative);
  });

  it.each([
    { files: [] }, { files: null }, { files: [null] }, { files: undefined }, { files: reference },
    { files: [' '] }, { files: ['docs/../docs/sample.txt'] }, { files: ['docs\\..\\docs\\sample.txt'] },
    { files: ['../fixtures-other/sample.txt'] },
  ])('rejects malformed or non-portable references $files', async ({ files }) => {
    await rejectBeforeSubmit(files);
  });
});
