// Explicit standalone validity/source audit; never imported by default unit tests.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { chromium } from 'playwright';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const directory = join(repo, 'test/fixtures/independent-png-trns');
const declaration = JSON.parse(readFileSync(join(directory, 'source-samples.json'), 'utf8'));
const executablePath = [process.env.ATG_CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', chromium.executablePath()].find(path => path && existsSync(path));
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
try {
  const page = await browser.newPage(); const fixtures = [];
  for (const expected of declaration.fixtures) {
    const png = readFileSync(join(directory, expected.name));
    if (png.readUInt32BE(16) !== 1 || png.readUInt32BE(20) !== 1 || png[24] !== expected.bitDepth || png[25] !== expected.colorType) throw new Error('Literal fixture header mismatch');
    const compressed = []; let key = null;
    for (let offset = 8; offset < png.length;) {
      const length = png.readUInt32BE(offset), type = png.toString('ascii', offset + 4, offset + 8);
      const data = png.subarray(offset + 8, offset + 8 + length);
      if (type === 'IDAT') compressed.push(data);
      if (type === 'tRNS') { key = []; for (let index = 0; index < data.length; index += 2) key.push(data.readUInt16BE(index)); }
      offset += length + 12;
    }
    const scan = inflateSync(Buffer.concat(compressed)); if (scan[0] !== 0) throw new Error('Literal fixture filter must be zero');
    const rawSourceSamples = [];
    for (let offset = 1; offset < scan.length; offset += expected.bitDepth / 8) rawSourceSamples.push(expected.bitDepth === 16 ? scan.readUInt16BE(offset) : scan[offset]);
    if (JSON.stringify(rawSourceSamples) !== JSON.stringify(expected.rawSourceSamples) || JSON.stringify(key) !== JSON.stringify(expected.transparentKey)) throw new Error(`Literal source/key mismatch: ${expected.name}`);
    const native = await page.evaluate(async encoded => {
      const image = new Image(); image.src = `data:image/png;base64,${encoded}`; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      return { width: canvas.width, height: canvas.height, displayRgba8: [...context.getImageData(0, 0, canvas.width, canvas.height).data] };
    }, png.toString('base64'));
    if (native.width !== 1 || native.height !== 1) throw new Error('Native fixture dimension mismatch');
    fixtures.push({ ...expected, sourceAudit: { rawSourceSamples, transparentKey: key }, native });
  }
  writeFileSync(join(repo, 'test/reports/independent-a24-trns-native.json'), JSON.stringify({ browser: browser.version(), oracle: 'Expected full RGBA samples are literal declarations under frozen contract; source bytes/keys independently audited; Canvas proves validity only', fixtures }, null, 2));
  console.log(`Audited ${fixtures.length} literal sources/tRNS keys and native PNG decodes in Chrome ${browser.version()}`);
} finally { await browser.close(); }
