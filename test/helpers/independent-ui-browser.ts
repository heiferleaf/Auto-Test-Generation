import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import { contractReports, contractServer } from './independent-ui-contract';

export const browserLive = process.env.INDEPENDENT_BROWSER_LIVE === '1';
export async function launchContractBrowser() {
  const executablePath = [process.env.ATG_CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', chromium.executablePath()].find(path => !!path && existsSync(path));
  return chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
}
export async function browserWorkbench(browser: Browser, width = 1280, height = 800, targetCount = 2, capture?: (options: any) => Promise<Buffer>, locate?: (locator: any) => Promise<any>) {
  const fixture = await contractServer(targetCount, capture, locate);
  const context = await browser.newContext({ viewport: { width, height }, reducedMotion: 'reduce', acceptDownloads: true });
  const page = await context.newPage(); page.setDefaultTimeout(3000);
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(fixture.url);
  await page.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
  return { ...fixture, page, errors, async close() { await context.close(); await fixture.close(); } };
}
export async function browserEvidence(page: Page, name: string, extra: unknown = {}) {
  mkdirSync(contractReports, { recursive: true });
  await page.screenshot({ path: join(contractReports, `${name}.png`) });
  writeFileSync(join(contractReports, `${name}.json`), JSON.stringify(extra, null, 2));
}
