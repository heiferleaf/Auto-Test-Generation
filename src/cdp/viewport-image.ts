import { PNG } from 'pngjs';

export type CssBox = { x: number; y: number; width: number; height: number };
export type ViewportSize = { width: number; height: number };

/** Crop the captured viewport itself. CSS zoom and display scaling can yield different pixel ratios. */
export function cropViewport(buffer: Buffer, viewport: ViewportSize, box: CssBox): Buffer {
  if (![viewport.width, viewport.height, box.x, box.y, box.width, box.height].every(Number.isFinite)
    || viewport.width <= 0 || viewport.height <= 0 || box.width <= 0 || box.height <= 0 || box.x < 0 || box.y < 0
    || box.x + box.width > viewport.width || box.y + box.height > viewport.height) {
    throw new Error('CDP_SCREENSHOT_ELEMENT: 请求的元素不完整可见，无法从当前视口裁切');
  }
  const image = PNG.sync.read(buffer);
  const sx = image.width / viewport.width;
  const sy = image.height / viewport.height;
  const left = Math.floor(box.x * sx);
  const top = Math.floor(box.y * sy);
  const width = Math.min(image.width, Math.ceil((box.x + box.width) * sx)) - left;
  const height = Math.min(image.height, Math.ceil((box.y + box.height) * sy)) - top;
  const result = new PNG({ width, height });
  PNG.bitblt(image, result, left, top, width, height, 0, 0);
  return PNG.sync.write(result);
}
