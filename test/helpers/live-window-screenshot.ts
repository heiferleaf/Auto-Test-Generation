import { readFileSync } from 'node:fs';
import { PNG } from 'pngjs';
import { expect } from 'vitest';

// Reports name a fresh path for each capture. Compare its bytes to this capture and inspect visible pixels.
export function expectWindowScreenshot(bytes: Buffer, file: string) {
  expect(readFileSync(file).equals(bytes)).toBe(true);
  const { width, height, data } = PNG.sync.read(bytes);
  expect(width).toBeGreaterThan(0);
  expect(height).toBeGreaterThan(0);
  let first: number | undefined;
  let varied = false;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    const rgba = data.readUInt32BE(i);
    if (first === undefined) first = rgba;
    else if (rgba !== first) { varied = true; break; }
  }
  expect(varied, 'expected nonuniform visible content in the IDE window').toBe(true);
}
