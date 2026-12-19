import { validTextLocator, type Locator } from '../types/step';

export type TextRequest = { targetId: string; locator?: Locator };
export type TextObservation = { text: string; truncated: boolean };
export const TEXT_LIMIT = 4000;
export { TEXT_CLUES } from '../types/step';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

export type TextCondition = { matchesText: true } | { matchesText: false; input: true } |
  { matchesText: false; sample: string | null };

/** A malformed renderer reply is neither a failed condition nor permission to
 * look elsewhere. Only the old snapshot-only adapter can lack this operation. */
export function textConditionResult(raw: unknown): TextCondition {
  if (record(raw)) {
    if (typeof raw.readError === 'string') throw new Error(raw.readError);
    if (raw.matchesText === true) return { matchesText: true };
    if (raw.matchesText === false) {
      if (raw.input === true) return { matchesText: false, input: true };
      if (typeof raw.sample === 'string' || raw.sample === null) return { matchesText: false, sample: raw.sample };
    }
  }
  throw new Error('读取正文失败，条件响应格式无效');
}

// The public MCP and the local bridge both receive untyped JSON. A misspelled scope
// must never silently turn a regional observation into a full document read.
function parseRequest(raw: unknown): TextRequest {
  if (!record(raw) || !nonblank(raw.targetId)) throw new Error('读取正文需要 app.list_targets 中的 targetId');
  if (Object.keys(raw).some(key => key !== 'targetId' && key !== 'locator')) {
    throw new Error('读取正文只接受 targetId 和可选的 locator');
  }
  const { targetId, locator } = raw;
  if (locator === undefined) return { targetId };
  if (!record(locator) || !validTextLocator(locator)) throw new Error('locator 包含未知或无效的定位条件');
  return { targetId, locator };
}

export async function readTargetText(
  adapter: { readText?(request: TextRequest): Promise<TextObservation> }, raw: unknown,
): Promise<TextObservation> {
  const request = parseRequest(raw);
  if (!adapter.readText) throw new Error('当前适配器不支持读取指定界面的正文');
  const result = await adapter.readText(request);
  if (typeof result?.text !== 'string' || typeof result.truncated !== 'boolean') {
    throw new Error('读取正文失败，界面响应格式无效');
  }
  // Validate even a mismatched bridge without allocating an array of code points.
  if (result.text.length > TEXT_LIMIT) {
    let count = 0;
    for (const _point of result.text) {
      if (++count > TEXT_LIMIT) throw new Error('读取正文失败，响应超出长度上限');
    }
  }
  return { text: result.text, truncated: result.truncated };
}
