import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { fillOnPage } from '../../src/cdp/targets';

const executablePath = process.env.INDEPENDENT_CHROME_EXE;
if (!executablePath) throw new Error('INDEPENDENT_CHROME_EXE is required for the owned runtime probe');
const browser = await chromium.launch({ executablePath, headless: true, timeout: 15_000 });
try {
  const page = await browser.newPage(); page.setDefaultTimeout(5_000);
  await page.setContent('<textarea data-testid="runtime">before</textarea><input id="other" value="untouched">');
  await page.evaluate(() => { (window as any).writes = 0; document.addEventListener('input', () => (window as any).writes++); });
  await fillOnPage(page, { testId: 'runtime' }, 'after');
  const result = { actual: await page.getByTestId('runtime').inputValue(), other: await page.locator('#other').inputValue(), writes: await page.evaluate(() => (window as any).writes) };
  assert.deepEqual(result, { actual: 'after', other: 'untouched', writes: 1 });
  process.stdout.write(JSON.stringify(result));
} finally { await browser.close(); }
