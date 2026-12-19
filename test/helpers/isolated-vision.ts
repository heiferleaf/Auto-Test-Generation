import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import type { VisionConfig } from '../../src/vision/config';

// Keep the real config parser and precedence rules, but never open the user's vision.json.
const configFile = join(homedir(), '.electron-auto-test', 'vision.json');
let localConfig: VisionConfig = {};
export function setVisionFile(config: VisionConfig) { localConfig = config; }

vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync(file: unknown, ...args: unknown[]) {
      if (file === configFile) return JSON.stringify(localConfig);
      return Reflect.apply(fs.readFileSync, fs, [file, ...args]);
    },
  };
});

// A caught network error could otherwise make a negative assertion appear to pass.
const unexpectedFetch = vi.fn(async () => { throw new Error('Unexpected vision fetch'); });
beforeEach(() => {
  for (const key of ['VISION_API_KEY', 'VISION_API_BASE', 'VISION_MODEL', 'VISION_NO_API_KEY']) {
    vi.stubEnv(key, '');
  }
  unexpectedFetch.mockClear();
  vi.stubGlobal('fetch', unexpectedFetch);
});
afterEach(() => {
  localConfig = {};
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(unexpectedFetch).not.toHaveBeenCalled();
});
