// Explicit standalone fixture validation: node test/helpers/independent-png-oracle.mjs.
// This is never imported by default unit tests and never uses the production decoder.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const red = [255, 0, 0, 255];
const literal = {
  'red-2x1-stored.png': { width: 2, height: 1, rgba: [...red, ...red] },
  'blue-2x1-stored.png': { width: 2, height: 1, rgba: [0, 0, 255, 255, 0, 0, 255, 255] },
  'red-1x2-stored.png': { width: 1, height: 2, rgba: [...red, ...red] },
  'red-2x1-deflated.png': { width: 2, height: 1, rgba: [...red, ...red] },
  'red-2x1-metadata.png': { width: 2, height: 1, rgba: [...red, ...red] },
  'red-half-alpha-2x1.png': { width: 2, height: 1, rgba: [255, 0, 0, 128, 255, 0, 0, 128] },
  'red-rgb-2x1.png': { width: 2, height: 1, rgba: [...red, ...red] },
  'red-palette-2x1.png': { width: 2, height: 1, rgba: [...red, ...red] },
};
const executablePath = [process.env.ATG_CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', chromium.executablePath()].find(path => path && existsSync(path));
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
try {
  const page = await browser.newPage();
  const report = [];
  for (const [name, expected] of Object.entries(literal)) {
    const actual = await page.evaluate(async data => {
      const image = new Image(); image.src = `data:image/png;base64,${data}`; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      return { width: canvas.width, height: canvas.height, rgba: [...context.getImageData(0, 0, canvas.width, canvas.height).data] };
    }, readFileSync(join(repo, 'test/fixtures/independent-png', name)).toString('base64'));
    if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`Native PNG oracle mismatch: ${name}`);
    report.push({ name, expected, actual });
  }
  writeFileSync(join(repo, 'test/reports/independent-a24-all-native-fixtures.json'), JSON.stringify({ browser: browser.version(), oracle: 'Native browser Image.decode + Canvas, compared to literal RGBA', report }, null, 2));
  console.log(`Validated ${report.length} native PNG fixture decodes in Chrome ${browser.version()}`);
} finally {
  await browser.close();
}
