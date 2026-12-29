import { randomUUID } from 'node:crypto';
import { link, open, readFile, unlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeScriptBytes, exportScript, importScript, parseLoadScriptArg } from '../script/io';
import { validateExecutionFields, validateScript } from '../script/validate';
import type { RunExport } from '../session/run-export';
import type { Script } from '../types/step';
import { omitted } from './json-args';

type Args = Record<string, unknown>;
export type ScriptDelivery = {
  previewScript?: (script: Script) => Promise<string>;
  exportRun?: (runId: string) => Promise<RunExport>;
  observeFileDestination?: () => Promise<boolean>;
};

// Decide by the envelope keys, before reading a file or parsing either draft.
// An invalid/empty source must never implicitly authorize a different one.
function draftSource(args: Args) {
  const sources = ['script', 'json', 'path'].filter(key => Object.hasOwn(args, key));
  if (Object.hasOwn(args, 'schema') || Object.hasOwn(args, 'steps')) sources.push('flat');
  if (sources.length > 1) throw new Error('不能混用脚本来源，请只提供一份稿件');
  return sources[0];
}

/** The online bridge parses its own input. Preserve legacy top-level Script fields. */
export function inlineDraft(args: Args): unknown {
  const source = draftSource(args);
  if (source === 'script' && !omitted(args.script)) return args.script;
  if (source === 'flat') return args;
  throw new Error('需要 script 对象或 JSON 字符串');
}

export function readScriptArg(args: Args): Script {
  return parseLoadScriptArg(inlineDraft(args));
}

function filePath(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || /[\\/]$/.test(value)) {
    throw new Error('path 需要指定非空文件路径，包含文件名');
  }
  return resolve(value);
}

async function readDraftFile(path: unknown): Promise<Script> {
  return importScript(decodeScriptBytes(await readFile(filePath(path))));
}

export async function importDraft(args: Args): Promise<Script> {
  const source = draftSource(args);
  const { includeShots } = args;
  if (includeShots !== undefined && typeof includeShots !== 'boolean') {
    throw new Error('includeShots 必须为布尔值');
  }
  // Both sources produce a fresh validated object. Leave the original file and the online draft intact.
  let script: Script;
  if (source === 'path') script = await readDraftFile(args.path);
  else if (source === 'json' && typeof args.json === 'string' && args.json.trim()) script = importScript(args.json.trim());
  else throw new Error('script.import 需要 json 或 path');
  if (includeShots === false) delete script.shots;
  return script;
}

export async function readExecutionDraft(args: Args, deps: ScriptDelivery): Promise<Script> {
  if (!Object.hasOwn(args, 'path')) return readScriptArg(args);
  if (Object.keys(args).length !== 1) throw new Error('执行文件时只传 path 和运行选项，不能混用脚本来源');
  const path = filePath(args.path);
  const ready = await deps.observeFileDestination?.();
  const script = await importDraft({ path, includeShots: false });
  if (ready === false) throw new Error('读取脚本时工作台尚未就绪，未执行操作。请先连接被测软件');
  return script;
}

export async function previewDraft(args: Args, deps: ScriptDelivery) {
  const keys = Object.keys(args);
  if (keys.length !== 1 || (keys[0] !== 'path' && keys[0] !== 'script')) {
    throw new Error('script.preview 需要且仅接受 path 或 script 其中一项');
  }
  const script = keys[0] === 'path'
    ? await readDraftFile(args.path)
    : parseLoadScriptArg(args.script);
  if (!deps.previewScript) throw new Error('当前工作台不支持离线预览');
  return { url: await deps.previewScript(script), steps: script.steps.length };
}

async function removeTemporaryFile(path: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await unlink(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (attempt >= 3 || (code !== 'EBUSY' && code !== 'EPERM')) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}

async function writeDraft(path: string, script: Script) {
  const json = exportScript(script);
  const pending = join(dirname(path), `.script-${randomUUID()}.tmp`);
  const file = await open(pending, 'wx', 0o600);
  let published = false;
  try {
    try {
      await file.writeFile(json, 'utf8');
    } finally {
      await file.close();
    }
    // Publish only a complete file. Unlike rename, link never replaces a concurrent writer's result.
    try {
      await link(pending, path);
      published = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('导出位置已有文件，请另选文件名');
      throw error;
    }
  } finally {
    try {
      await removeTemporaryFile(pending);
    } catch (cause) {
      const state = published ? `已保存到 ${path}，请勿再次保存` : '本次未保存脚本';
      throw new Error(`${state}。未能清理暂存文件 ${pending}`, { cause });
    }
  }
}

export async function exportDraft(args: Args, deps: ScriptDelivery) {
  const fromRun = Object.hasOwn(args, 'runId');
  const save = Object.hasOwn(args, 'path');
  if (!fromRun && !save && !Object.hasOwn(args, 'script')) {
    // In a legacy flat draft requireRunnable can be user metadata.
    return { json: exportScript(readScriptArg(args)) };
  }

  // Reject unknown keys before returning JSON. A misspelled path must not expose the draft.
  const source = fromRun ? 'runId' : 'script';
  const allowed = fromRun ? ['runId', 'path'] : ['script', 'path', 'requireRunnable'];
  if (!Object.hasOwn(args, source) || Object.keys(args).some(key => !allowed.includes(key))) {
    throw new Error('导出脚本需要唯一来源，请传 {script, path?, requireRunnable?} 或 {runId, path}，不能混用');
  }
  if (!fromRun) {
    if (Object.hasOwn(args, 'requireRunnable') && typeof args.requireRunnable !== 'boolean') {
      throw new Error('requireRunnable 需要布尔值 true 或 false');
    }
    const script = parseLoadScriptArg(args.script);
    if (args.requireRunnable) validateExecutionFields(script);
    if (!save) return { json: exportScript(script) };
    const path = filePath(args.path);
    await writeDraft(path, script);
    return { path };
  }

  const path = filePath(args.path);
  const { runId } = args;
  if (typeof runId !== 'string' || !runId.trim()) throw new Error('runId 需要使用本次运行返回的非空标识');
  if (!deps.exportRun) throw new Error('当前工作台不支持按运行导出');
  const result = await deps.exportRun(runId);
  if (result?.runId !== runId) throw new Error('工作台返回的运行标识不匹配，未保存文件');
  const { capturedStepIds, missingStepIds, notRunStepIds, noTargetStepIds } = result;
  const groups = [capturedStepIds, missingStepIds, notRunStepIds, noTargetStepIds];
  if (!groups.every(ids => Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.trim()))) {
    throw new Error('工作台返回的配图清单不完整，未保存文件');
  }
  await writeDraft(path, validateScript(result.script));
  return { path, runId, capturedStepIds, missingStepIds, notRunStepIds, noTargetStepIds };
}
