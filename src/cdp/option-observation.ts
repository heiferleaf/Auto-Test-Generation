import { validTextLocator, type Locator } from '../types/step';

export const OPTION_ROWS = 50;
export const OPTION_POINTS = 4000;
export type OptionsRequest = { targetId: string; locator: Locator; offset?: number };
export type OptionRow = { label: string; value: string; group: string | null; disabled: boolean; selected: boolean };
export type OptionsPage = { disabled: boolean; options: OptionRow[]; nextOffset: number | null };

function fields(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).every(key => keys.includes(key));
}

function parseOptionsRequest(raw: unknown): OptionsRequest {
  if (!fields(raw, ['targetId', 'locator', 'offset']) || typeof raw.targetId !== 'string' || !raw.targetId.trim()) {
    throw new Error('读取选项需要 targetId 和 locator，只可另传 offset');
  }
  const { targetId, locator, offset } = raw;
  if (!locator || typeof locator !== 'object' || Array.isArray(locator) || !validTextLocator(locator as Record<string, unknown>)) {
    throw new Error('读取选项需要有效的非空 locator');
  }
  if (offset === undefined) return { targetId, locator };
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    throw new Error('offset 必须为非负安全整数');
  }
  return { targetId, locator, offset };
}

// Validate the renderer and the workbench independently. An incomplete or stalled
// page must not be mistaken for an empty list, or lead an Agent into a read loop.
function validPage(page: unknown, offset: number): page is OptionsPage {
  if (!fields(page, ['disabled', 'options', 'nextOffset']) || typeof page.disabled !== 'boolean'
    || !Array.isArray(page.options) || page.options.length > OPTION_ROWS) return false;
  const { options, nextOffset } = page;
  if (nextOffset !== null && (!options.length || !Number.isSafeInteger(nextOffset) || nextOffset !== offset + options.length)) {
    return false;
  }
  let points = 0;
  let selected = false;
  for (const row of options) {
    if (!fields(row, ['label', 'value', 'group', 'selected', 'disabled'])
      || typeof row.label !== 'string' || typeof row.value !== 'string'
      || (row.group !== null && typeof row.group !== 'string')
      || typeof row.selected !== 'boolean' || typeof row.disabled !== 'boolean'
      || (page.disabled && !row.disabled) || (selected && row.selected)) return false;
    selected ||= row.selected;
    for (const text of [row.label, row.value, row.group ?? '']) {
      for (const _point of text) if (++points > OPTION_POINTS) return false;
    }
  }
  return true;
}

export async function readTargetOptions(
  adapter: { readOptions?(request: OptionsRequest): Promise<OptionsPage> }, raw: unknown,
): Promise<OptionsPage> {
  const request = parseOptionsRequest(raw);
  if (!adapter.readOptions) throw new Error('当前适配器不支持读取原生下拉选项');
  const result = await adapter.readOptions(request);
  if (!validPage(result, request.offset ?? 0)) throw new Error('读取选项失败，选项页格式、长度或续读偏移无效');
  return result;
}
