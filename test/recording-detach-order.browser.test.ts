import { existsSync } from 'node:fs';
import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type BrowserContext } from 'playwright';
import { expect, it, onTestFinished } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { Recorder } from '../src/recorder/recorder';
import { exportScript, importScript } from '../src/script/io';

it.runIf(process.env.RECORD_STOP_LIVE === '1')('无实时订阅时，主页面点击同步移除同源子页，稿件保留子页先前点击的顺序和归属', async () => {
  const profile = await mkdtemp(join(tmpdir(), 'atg-order-detach-'));
  const identity = await lstat(profile, { bigint: true });
  const adapter = new PlaywrightCdpAdapter();
  let context: BrowserContext | undefined;
  onTestFinished(async () => {
    try { await adapter.disconnect(); }
    finally {
      await context?.close();
      const current = await lstat(profile, { bigint: true });
      if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino) {
        throw new Error('临时目录已被替换，保留现场 ' + profile);
      }
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  const executablePath = [process.env.ATG_CHROME_PATH, process.env.INDEPENDENT_CHROME_EXE,
    'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(path => path && existsSync(path));
  context = await chromium.launchPersistentContext(profile, {
    executablePath, headless: true, args: ['--remote-debugging-port=0'],
  });
  const page = context.pages()[0];
  page.setDefaultTimeout(5000);
  const home = 'http://orders.test/home';
  const buttons = '<button data-testid="A">核对明细</button><button data-testid="B">完成订单</button>';
  const mainHtml = `<title>订单主页</title>${buttons}<output></output><iframe name="detail" src="/detail"></iframe>
    <script>
      document.querySelector('[data-testid="A"]').onclick = e => {
        if (e.isTrusted) document.querySelector('output').append('主页面A|')
      }
      document.querySelector('[data-testid="B"]').onclick = e => {
        if (e.isTrusted) document.querySelector('output').append('主页面B')
        document.querySelector('iframe').remove()
      }
    </script>`;
  const detailHtml = `<title>订单明细</title>${buttons}
    <script>document.querySelector('[data-testid="A"]').onclick = e => {
      if (e.isTrusted) top.document.querySelector('output').append('子页A|')
    }</script>`;
  await page.route('http://orders.test/**', route => route.fulfill({
    contentType: 'text/html; charset=utf-8', body: route.request().url() === home ? mainHtml : detailHtml,
  }));
  await page.goto(home);
  const frame = page.frame({ name: 'detail' })!;
  const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
  await adapter.connect({ port });
  const targets = adapter.listTargets();
  const main = targets.find(t => t.title === '订单主页')!.id;
  const child = targets.find(t => t.title === '订单明细')!.id;
  expect(child).not.toBe(main);
  // 不传实时监听器，不刷新目标清单。主、子、主交替能识别按目标分组导致的错序。
  await adapter.startRecording();
  await page.getByTestId('A').click();
  await frame.getByTestId('A').click();
  await page.getByTestId('B').click();
  const received = await adapter.stopRecording();
  expect(frame.isDetached()).toBe(true);
  expect(await page.locator('output').textContent()).toBe('主页面A|子页A|主页面B');

  const recorder = new Recorder();
  for (const event of structuredClone(received)) recorder.record(event);
  const { steps } = importScript(exportScript(recorder.buildScript({ name: '订单' })));
  for (const actions of [received, steps]) {
    const actual = await page.evaluate(({ actions, main, child, mainHtml, detailHtml }) => actions.map(action => {
      const target = action.target ?? main;
      const loc = action.locator;
      const html = target === child ? detailHtml : mainHtml;
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const matches = [...doc.querySelectorAll('button')].filter(button =>
        (!loc?.role || loc.role === 'button') && (!loc?.css || button.matches(loc.css)) &&
        (!loc?.testId || loc.testId === button.dataset.testid) &&
        (!loc?.text || loc.text === button.textContent) && (!loc?.name || loc.name === button.textContent));
      return [target, action.type, matches.map(button => button.dataset.testid)];
    }), { actions, main, child, mainHtml, detailHtml });
    expect.soft(actual).toEqual([[main, 'click', ['A']], [child, 'click', ['A']], [main, 'click', ['B']]]);
  }
}, 25_000);
