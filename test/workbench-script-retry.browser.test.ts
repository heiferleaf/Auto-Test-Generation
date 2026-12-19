import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { browserLive, launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport, contractReports, contractServer, scriptOf } from './helpers/independent-ui-contract';

it.runIf(browserLive).each([
  { retry: '直接重选', exportOriginal: false },
  { retry: '导出原稿后重选', exportOriginal: true },
])('修正同一路径的脚本后$retry，工作台从原稿切换到修正稿', async ({ exportOriginal }) => {
  const server = await contractServer();
  onTestFinished(() => server.close());
  const browser = await launchContractBrowser();
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(new URL('/?demo=1', server.url).href);

  const original = scriptOf({ id: 'original', type: 'click', source: 'agent', locator: { css: '#first' } });
  await browserImport(page, original);
  const corrected = scriptOf({
    id: 'batch', type: 'repeat', source: 'agent', control: { kind: 'while', loopCount: 2 },
    children: [{ id: 'submit', type: 'click', source: 'agent', locator: { css: '#submit' } }],
  });
  const file = join(contractReports, 'queue.json');
  async function choose(contents: string) {
    await writeFile(file, contents);
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('[data-action="import"]').click()]);
    // 同一路径重选是否触发 change 由浏览器决定，内存文件会绕过这条路径。
    await chooser.setFiles(file);
  }

  const json = JSON.stringify(corrected);
  await choose(json.replace('"loopCount":2', '"loopCount":1e-400'));
  const warning = page.getByText(/loopCount|循环次数必须/);
  await warning.waitFor();
  expect(await page.locator('[data-cfg-node="original"]').isVisible()).toBe(true);
  const batch = page.locator('[data-cfg-node="batch"]');
  expect(await batch.count()).toBe(0);
  if (exportOriginal) expect(await browserExport(page)).toMatchObject(original);

  await choose(json);
  await batch.waitFor();
  expect(await page.locator('[data-cfg-node="original"]').count()).toBe(0);
  await warning.waitFor({ state: 'hidden' });
  expect(await browserExport(page)).toMatchObject(corrected);
}, 25_000);
