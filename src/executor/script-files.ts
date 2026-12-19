import { open, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { ScriptError } from '../script/validate';
import { isLeafStep, type Script } from '../types/step';

/** Only the executing host resolves paths. The draft, progress and browser transport keep references. */
export async function prepareScriptFiles(script: Script, supported: boolean): Promise<ReadonlyMap<string, readonly string[]>> {
  const prepared = new Map<string, string[]>();
  const cache = new Map<string, string>();
  const root = process.env.ATG_TEST_FILE_ROOT;
  let directory: string | undefined;
  const pending = [...script.steps].reverse();
  while (pending.length) {
    const step = pending.pop()!;
    const children = step.children;
    if (children) for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
    if (step.type !== 'selectFile' || !isLeafStep(step)) continue;
    if (!supported) throw new ScriptError(`步骤 ${step.id} 当前连接无法选择文件`, step.id);
    const files: string[] = [];
    for (const ref of step.params!.files!) {
      const failure = (reason: string) => new ScriptError(`步骤 ${step.id} 文件 ${ref}：${reason}`, step.id);
      if (!root?.trim()) throw failure('未配置 ATG_TEST_FILE_ROOT');
      let path = cache.get(ref);
      if (!path) {
        try {
          directory ??= await realpath(root);
          path = await realpath(resolve(directory, ...ref.split(/[\\/]/)));
          // Resolve links on both sides before comparing the path boundary (including other drives).
          const inside = relative(directory, path);
          if (!inside || isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep)) {
            throw failure('文件超出测试目录');
          }
          if (!(await stat(path)).isFile()) throw failure('不是普通文件');
          // Permission bits alone do not detect an exclusive lock on Windows. Reject special
          // files before open (a FIFO might block), then verify the actual handle and release it.
          const handle = await open(path, 'r');
          try {
            if (!(await handle.stat()).isFile()) throw failure('不是普通文件');
          } finally {
            await handle.close();
          }
        } catch (err) {
          if (err instanceof ScriptError) throw err;
          // OS errors contain the local path, which must never enter a shared run result.
          throw failure('测试目录或文件不存在、不可读取');
        }
        cache.set(ref, path);
      }
      files.push(path);
    }
    prepared.set(step.id, files);
  }
  return prepared;
}
