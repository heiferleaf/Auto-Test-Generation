// Explicit standalone fixture verification; no production or pngjs decoder is used.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import { chromium } from 'playwright';

const repo = fileURLToPath(new URL('../../', import.meta.url));
const directory = join(repo, 'test/fixtures/independent-png-structure-precision');
const declaration = JSON.parse(readFileSync(join(directory, 'source-samples.json'), 'utf8'));
const executablePath = [process.env.ATG_CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', chromium.executablePath()].find(path => path && existsSync(path));
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
try {
  const page = await browser.newPage();
  const valid = [], malformed = [];
  for (const expected of declaration.valid) {
    const bytes = readFileSync(join(directory, expected.name));
    const header = { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), bitDepth: bytes[24] };
    if (header.width !== expected.width || header.height !== expected.height || header.bitDepth !== expected.bitDepth) throw new Error(`Declared header mismatch: ${expected.name}`);
    // These fixtures deliberately use only RGBA/filter 0: extract literal bytes to audit construction.
    const compressed = [];
    for (let offset = 8; offset < bytes.length;) {
      const length = bytes.readUInt32BE(offset);
      if (bytes.toString('ascii', offset + 4, offset + 8) === 'IDAT') compressed.push(bytes.subarray(offset + 8, offset + 8 + length));
      offset += length + 12;
    }
    const samples = [], rows = inflateSync(Buffer.concat(compressed));
    let offset = 0;
    for (let y = 0; y < expected.height; y++) {
      if (rows[offset++] !== 0) throw new Error('Fixture filter must be literal 0');
      for (let x = 0; x < expected.width; x++) {
        const rgba = [];
        for (let channel = 0; channel < 4; channel++) {
          rgba.push(expected.bitDepth === 16 ? rows.readUInt16BE(offset) : rows[offset]);
          offset += expected.bitDepth / 8;
        }
        samples.push(rgba);
      }
    }
    if (offset !== rows.length || JSON.stringify(samples) !== JSON.stringify(expected.rgbaSamples)) throw new Error(`Literal source sample mismatch: ${expected.name}`);
    const native = await decode(page, bytes);
    if (!native.decoded || native.width !== expected.width || native.height !== expected.height) throw new Error(`Native fixture decode failed: ${expected.name}`);
    valid.push({ name: expected.name, literalSourceSamples: samples, bitDepth: expected.bitDepth, native });
  }
  for (const name of ['duplicate-IHDR.png', 'after-IEND-data.png', 'after-IEND-chunk.png', 'truncated-IEND-CRC.png', 'truncated-IDAT-payload.png', 'separated-IDAT.png']) {
    const native = await decode(page, readFileSync(join(directory, name)));
    if (name === 'duplicate-IHDR.png' && native.decoded) throw new Error('Expected native duplicate-IHDR rejection');
    malformed.push({ name, native });
  }
  const report = { browser: browser.version(), precisionOracle: 'Literal source samples, audited with test-owned filter-0 extraction; native Canvas is validity/display evidence only', valid, malformed };
  writeFileSync(join(repo, 'test/reports/independent-a24-structure-precision-native.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { await browser.close(); }

async function decode(page, data) {
  return page.evaluate(async encoded => {
    const image = new Image(); image.src = `data:image/png;base64,${encoded}`;
    try {
      await image.decode(); const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
      return { decoded: true, width: canvas.width, height: canvas.height, displayRgba8: [...context.getImageData(0, 0, canvas.width, canvas.height).data] };
    } catch (error) { return { decoded: false, error: String(error) }; }
  }, data.toString('base64'));
}
