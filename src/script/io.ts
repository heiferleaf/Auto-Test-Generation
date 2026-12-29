// 脚本导入/导出：解析 JSON 为 Script 并校验 schema/steps/control.kind，导出则序列化为 JSON 字符串。
// 与 MCP Tool（script.import / script.export）语义一致；校验失败抛 ScriptError（边界硬失败）。

import type { Script } from '../types/step';
import { ScriptError, validateScript } from './validate';
export { STEP_TYPE_LIST, stepTypeErrorMessage } from './validate';

/** A damaged byte inside a valid JSON string would silently change a fill or locator. */
export function decodeScriptBytes(bytes: Uint8Array | ArrayBuffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error('脚本不是有效的 UTF-8 文件，无法确认原始内容');
  }
}

/** Browser files supply bytes. Text-only sources have already been decoded by the caller. */
export async function readScriptText(source: Pick<Blob, 'text'> & Partial<Pick<Blob, 'arrayBuffer'>>): Promise<string> {
  return source.arrayBuffer ? decodeScriptBytes(await source.arrayBuffer()) : source.text();
}

// A JSON number can round to a safe integer before the structural validator sees it.
// Count decimal places directly so even very small exponents cannot underflow to zero.
function hasFraction(token: string): boolean {
  const [coefficient, power = '0'] = token.split(/[eE]/);
  const point = coefficient.indexOf('.');
  const scale = (point < 0 ? 0 : coefficient.length - point - 1) - Number(power);
  return scale > 0 && /[1-9]/.test(coefficient.replace('.', '').slice(-scale));
}

function checkCountLiterals(json: string): void {
  if (!/:\s*-?\d+[.eE]/.test(json)) return;
  // JSON.parse has already checked the syntax. Consume entire quoted strings, including escapes,
  // so a script example in a note cannot masquerade as a property. Works on Node 18 as well.
  const numericValue = /\s*:\s*(-?\d[\d.eE+-]*)/y;
  const parts: string[] = [];
  let copied = 0;
  for (let start = json.indexOf('"'); start >= 0;) {
    // A large string of escapes can overflow the regexp stack. Advance past each escape once.
    let end = start + 1;
    while (json[end] !== '"') end += json[end] === '\\' ? 2 : 1;
    numericValue.lastIndex = end + 1;
    const token = numericValue.exec(json)?.[1];
    if (token && /[.eE]/.test(token) && Number.isSafeInteger(Number(token)) && hasFraction(token)
        && JSON.parse(json.slice(start, end + 1)) === 'loopCount') {
      parts.push(json.slice(copied, numericValue.lastIndex - token.length), 'null');
      copied = numericValue.lastIndex;
    }
    start = json.indexOf('"', end + 1);
  }
  // Only the schema knows which keys are control fields. Validate a marked copy on the rare
  // ambiguous input and return the untouched original when the key belongs to metadata.
  if (parts.length) validateScript(JSON.parse(parts.join('') + json.slice(copied)));
}

/** Parse the original tokens before CLI preflight or import normalizes the count to a JS number. */
export function parseScriptJson(json: string): unknown {
  // JavaScript callers can supply a UTF-8 Buffer. Scan the exact same text JSON.parse consumed.
  const text = String(json);
  const data: unknown = JSON.parse(text);
  checkCountLiterals(text);
  return data;
}

export function importScript(json: string): Script {
  try {
    return validateScript(parseScriptJson(json));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ScriptError('脚本不是合法 JSON');
    throw error;
  }
}

/** Accept the in-memory draft or its serialized form under the same rules at both entry points. */
export function parseLoadScriptArg(raw: unknown): Script {
  if (typeof raw === 'string') return importScript(raw);
  // Missing WS arguments follow the normal empty-object validation path.
  if (raw != null && typeof raw !== 'object') {
    throw new Error(`loadScript 需要 script 对象或 JSON 字符串（实际: ${typeof raw}）`);
  }
  return validateScript(raw ?? {});
}

export function exportScript(script: Script): string {
  return JSON.stringify(script, null, 2);
}

/** 从脚本 JSON 或侧车 `{ shots }` / 扁平 map 取出 stepId→png。跨 JSON 边界用 ?? {}。 */
export function parseShotsMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const obj = raw as Record<string, unknown>;
  // A flat sidecar may use any step id, including "schema", "steps" and "shots".
  // A script with no pictures has a steps array, never a string image in that slot.
  const nested = obj.shots;
  const src = nested && typeof nested === 'object' && !Array.isArray(nested)
    ? nested : Array.isArray(obj.steps) ? undefined : obj;
  if (!src) return out;
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === 'string' && v.trim().length > 0) out[k] = v.trim();
  }
  return out;
}

/** 导入用：data URL 或裸 base64 都收成舞台可用的裸 base64。 */
export function shotToBase64(value: string): string {
  const s = (value ?? '').trim();
  const m = s.match(/^data:image\/[a-zA-Z0-9.+-]+;base64,(.+)$/i);
  return (m ? m[1] : s).replace(/\s+/g, '');
}

export function shotToDataUrl(value: string): string {
  const b64 = shotToBase64(value);
  if (!b64) return '';
  if (/^data:image\//i.test((value ?? '').trim())) return (value ?? '').trim();
  return `data:image/png;base64,${b64}`;
}
