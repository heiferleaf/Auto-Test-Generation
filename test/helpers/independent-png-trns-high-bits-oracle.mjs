import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
const repo = fileURLToPath(new URL('../../', import.meta.url));
const directory = join(repo, 'test/fixtures/independent-png-trns-high-bits');
const browser = await chromium.launch({ executablePath: process.env.ATG_CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe', headless: true });
try {
  const page = await browser.newPage(); const fixtures = [];
  for (const name of ['gray8-key0101-pixel01.png', 'rgba8-gray1-alpha0.png', 'rgb8-key0101-0100-0100.png', 'rgba8-red1-alpha0.png']) {
    const native = await page.evaluate(async encoded => {
      const image = new Image(); image.src = `data:image/png;base64,${encoded}`; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      return { width: canvas.width, height: canvas.height, displayRgba8: [...context.getImageData(0, 0, canvas.width, canvas.height).data] };
    }, readFileSync(join(directory, name)).toString('base64'));
    if (native.width !== 1 || native.height !== 1 || native.displayRgba8[3] !== 0) throw new Error(`Native high-bit-mask validity/transparency mismatch: ${name}`);
    fixtures.push({ name, native });
  }
  writeFileSync(join(repo, 'test/reports/independent-a24-trns-high-bits-native.json'), JSON.stringify({ browser: browser.version(), oracle: 'Literal source samples and mandatory tRNS mask rule determine full RGBA; Canvas validates PNG and alpha only', fixtures }, null, 2));
  console.log(`Native PNG validity and alpha confirmed for ${fixtures.length} fixtures`);
} finally { await browser.close(); }
