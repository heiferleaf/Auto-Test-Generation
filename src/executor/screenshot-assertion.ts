import { beforeRead } from '../util/observation';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { DEFAULT_SCREENSHOT_BASELINE, isValidBaselineName } from '../script/baseline-name';
import type { CdpAdapter, VisualCapable } from '../cdp/contracts';
import type { Assertion } from '../types/step';
import { decodePng, equalPngSamples, MAX_ENCODED_BYTES } from './png-decoder';

function existingBaseline(name: string): string {
  const normalized = name.replace(/\\/g, '/');
  if (!isValidBaselineName(name)) {
    throw new Error('SCREENSHOT_BASELINE_PATH: 基线名称必须是基线目录内的相对路径');
  }
  const root = resolve('scripts/baselines');
  const file = resolve(root, `${normalized}.png`);
  if (!existsSync(file)) throw new Error(`SCREENSHOT_BASELINE_MISSING: 缺少已确认基线 ${normalized}.png，请先显式准备基线`);
  const actualRoot = realpathSync(root);
  const actualFile = realpathSync(file);
  const within = relative(actualRoot, actualFile);
  if (!within || within === '..' || within.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(within)) {
    throw new Error('SCREENSHOT_BASELINE_PATH: 基线路径不能越出基线目录');
  }
  const info = statSync(actualFile);
  if (!info.isFile()) throw new Error('SCREENSHOT_BASELINE_PATH: 基线必须是 PNG 文件');
  if (info.size > MAX_ENCODED_BYTES) throw new Error('SCREENSHOT_IMAGE_LIMIT: 基线 PNG 超过 64MiB 处理预算');
  return actualFile;
}

/** Compare approved decoded RGBA samples; assertion execution never writes a baseline. */
export async function screenshotMatches(adapter: CdpAdapter, assertion: Assertion): Promise<{ passed: boolean }> {
  const visual = adapter as Partial<VisualCapable>;
  if (typeof visual.screenshot !== 'function') throw new Error('当前适配器不支持截图（需 VisualCapable）');
  const name = assertion.value ?? DEFAULT_SCREENSHOT_BASELINE;
  if (typeof name !== 'string') throw new Error('SCREENSHOT_BASELINE_PATH: 基线名称必须是字符串');
  const file = existingBaseline(name);
  const baseline = decodePng(readFileSync(file), '基线');
  beforeRead();
  const captured = await visual.screenshot(assertion.locator ? { element: assertion.locator } : {});
  beforeRead();
  const actual = decodePng(captured, '实际截图');
  return { passed: equalPngSamples(baseline, actual) };
}
