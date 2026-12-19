import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter, type Locator } from '../src/cdp/adapter';
import { runAssertion, runControlCondition } from '../src/executor/assert';
import type { VisionJudge } from '../src/vision/judge';

const save = { role: 'button', name: 'Save' };
const second = { ...save, css: '#second' };
const longTitle = 'Part '.repeat(41) + 'Final';

function controls(first: string, second: string) {
  return `<style>
    button { display: block; width: 144px; height: 36px; border: none; padding: 0; margin: 4px; }
    #first { background: ${first} } #second { background: ${second} }
    #long { width: 380px; height: 90px }
  </style>
  <button id="first" class="choice" aria-label="Save" data-testid="draft">Draft</button>
  <button id="second" class="choice" aria-label="Save" data-testid="final">Final</button>
  <div id="toolbar"><button>New</button><button id="clear">Clear</button></div>
  <button id="long"><span>${longTitle}</span></button>`;
}

function checkPixels(actual: Buffer, expected: Buffer) {
  const a = PNG.sync.read(actual), b = PNG.sync.read(expected);
  expect([a.width, a.height]).toEqual([b.width, b.height]);
  expect([...a.data.subarray(0, 4)]).toEqual([...b.data.subarray(0, 4)]);
  expect(a.data.equals(b.data)).toBe(true);
}

describe.runIf(process.env.INDEPENDENT_BROWSER_LIVE === '1')('element image identity in Chromium', () => {
  let context: BrowserContext | undefined;
  let port: number;
  let page: Page;

  beforeAll(async () => {
    const executablePath = process.env.INDEPENDENT_CHROME_EXE;
    if (!executablePath) throw new Error('Set INDEPENDENT_CHROME_EXE to the selected Chrome executable');
    context = await chromium.launchPersistentContext('', {
      executablePath, headless: true, args: ['--enable-automation', '--remote-debugging-port=0'],
      viewport: { width: 900, height: 720 }, deviceScaleFactor: 1,
    });
    page = context.pages()[0];
    const session = await context.newCDPSession(page);
    const { arguments: args } = await session.send('Browser.getBrowserCommandLine');
    await session.detach();
    const profile = args.find(arg => arg.startsWith('--user-data-dir='))?.slice('--user-data-dir='.length);
    if (!profile) throw new Error('Missing isolated Chromium profile');
    port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split(/\r?\n/)[0]);
    page.setDefaultTimeout(3000);
    await page.setContent(controls('red', 'blue') + '<iframe name="guest" width="480" height="330"></iframe>');
    await page.frame('guest')!.setContent(controls('yellow', 'lime'));
  }, 30_000);

  afterAll(async () => { await context?.close(); });

  for (const type of ['page', 'webview'] as const) {
    describe(type === 'page' ? 'main page' : 'iframe', () => {
      const adapter = new PlaywrightCdpAdapter();
      let target: string, firstImage: Buffer, secondImage: Buffer;
      const root = () => type === 'page' ? page : page.frame('guest')!;
      const capture = (element: Locator) => adapter.screenshot({ target, element });

      beforeAll(async () => {
        // Same-process frames are absent from Chrome's /json. Exercise the adapter's frame
        // discovery fallback for that group only, keeping both CDP connections real.
        const original = globalThis.fetch;
        const discovery = type === 'webview' ? vi.spyOn(globalThis, 'fetch').mockImplementation((url, init) =>
          url === `http://127.0.0.1:${port}/json` ? Promise.resolve(new Response(null, { status: 404 })) : original(url, init)
        ) : undefined;
        try { await adapter.connect({ port }); }
        finally { discovery?.mockRestore(); }
        const matches = adapter.listTargets().filter(t => t.type === type);
        expect(matches).toHaveLength(1);
        target = matches[0].id;
        adapter.selectTarget(target);
        firstImage = await root().locator('#first').screenshot();
        secondImage = await root().locator('#second').screenshot();
        const corner = (image: Buffer) => [...PNG.sync.read(image).data.subarray(0, 4)];
        expect([corner(firstImage), corner(secondImage)]).toEqual(type === 'page'
          ? [[255, 0, 0, 255], [0, 0, 255, 255]]
          : [[255, 255, 0, 255], [0, 255, 0, 255]]);
      }, 30_000);

      afterAll(async () => { await adapter.disconnect(); });

      it.each([
        second, { ...save, xpath: '//*[@id="second"]' }, { css: '.choice', testId: 'final' },
        { testId: 'final' }, { css: '.choice', text: 'Final', textExact: true },
      ])('captures only the second Save for %j', async locator => {
        checkPixels(await capture(locator), secondImage);
      });

      it('preserves exact long captions and relocated recorded buttons', async () => {
        checkPixels(await capture({ text: longTitle, textExact: true }), await root().locator('#long').screenshot());
        checkPixels(await capture({ role: 'button', name: 'Clear', css: '#toolbar > button:nth-of-type(1)' }),
          await root().locator('#clear').screenshot());
      });

      it.each([
        save, { css: '.choice' }, { xpath: '//button[@class="choice"]' },
        { ...save, css: '#missing' }, { ...save, css: '#clear' }, { ...save, xpath: '//*[@id="clear"]' },
        { ...second, testId: 'draft' }, { ...second, text: 'Draft' },
      ])('rejects ambiguous, absent or conflicting clues %j without returning an image', async locator => {
        await expect(capture(locator).then(image => image?.length)).rejects.toThrow();
      }, 10_000);

      it('matches the first baseline only for the first Save and rejects ambiguity', async () => {
        const value = 'test-element-' + randomUUID();
        const file = join('scripts', 'baselines', value + '.png');
        mkdirSync(join('scripts', 'baselines'), { recursive: true });
        writeFileSync(file, firstImage, { flag: 'wx' });
        try {
          const compare = (locator: Locator) => runAssertion(adapter, { kind: 'screenshotMatches', locator, value });
          expect(await compare({ ...save, css: '#first' })).toMatchObject({ passed: true });
          expect(await compare(second)).toMatchObject({ passed: false });
          await expect(compare(save)).rejects.toThrow();
        } finally { unlinkSync(file); }
      });

      it('sends the scoped image to a visual condition and never submits an ambiguous one', async () => {
        const images: Buffer[] = [];
        const judge: VisionJudge = { async judge({ image }) { images.push(image); return { passed: true }; } };
        const condition = (locator: Locator) => runControlCondition(adapter,
          { kind: 'visionPrompt', locator, value: 'Is this the final version?' }, { judge });
        expect(await condition(second)).toMatchObject({ passed: true });
        expect(images).toHaveLength(1);
        checkPixels(images[0], secondImage);
        await expect(condition(save)).rejects.toThrow();
        expect(images).toHaveLength(1);
      });
    });
  }
});
