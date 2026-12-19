// 脚本导入/导出：解析 JSON 为 Script 并校验 schema/steps/control.kind，导出则序列化为 JSON 字符串。
// 与 MCP Tool（script.import / script.export）语义一致；校验失败抛 ScriptError（边界硬失败）。

import type { Script } from '../types/step';
import { ScriptError, validateScript } from './validate';
export { STEP_TYPE_LIST, stepTypeErrorMessage } from './validate';

export function importScript(json: string): Script {
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    throw new ScriptError('脚本不是合法 JSON');
  }
  return validateScript(data);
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
