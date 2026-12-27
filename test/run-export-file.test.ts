import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import { replyText } from './helpers/read-text-failure';

const client = new Client({ name: 'run-export-file', version: '1' });
beforeAll(async () => {
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', 'tsx', 'src/mcp/main.ts'],
  }));
}, 30_000);
afterAll(async () => { await client.close(); });

const script = {
  schema: 'electron-auto-test/step/v2', app: { name: '工单 📝' },
  steps: [{ id: '备注', type: 'fill', source: 'agent', locator: { css: '#note' }, params: { value: '一行\n"两行"' } }],
};
const save = (args: Record<string, unknown>) => client.callTool({ name: 'script.export', arguments: args });
async function destination() {
  const dir = await mkdtemp(join(tmpdir(), 'run-export-file-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return { dir, path: join(dir, '手中稿 01.json') };
}

it('保留原有 JSON 响应，另存手中稿时返回绝对路径，UTF-8 文件能独立导入', async () => {
  const { path } = await destination();
  const legacy = await save({ script });
  expect(legacy.isError, replyText(legacy)).not.toBe(true);
  const body = JSON.parse(replyText(legacy));
  expect(body).toStrictEqual({ json: expect.any(String) });
  expect(JSON.parse(body.json)).toStrictEqual(script);

  const written = await save({ script, path: relative(process.cwd(), path) });
  expect(written.isError, replyText(written)).not.toBe(true);
  expect(JSON.parse(replyText(written))).toStrictEqual({ path });
  expect(JSON.parse(await readFile(path, 'utf8'))).toStrictEqual(script);
  const imported = await client.callTool({ name: 'script.import', arguments: { path } });
  expect(imported.isError, replyText(imported)).not.toBe(true);
  expect(JSON.parse(replyText(imported))).toStrictEqual(script);
});

it('两稿同时另存同一位置时只有一个成功，重试保留最初文件', async () => {
  const { dir, path } = await destination();
  const drafts = [script, { ...script, app: { name: '另一份' } }];
  const replies = await Promise.all(drafts.map(script => save({ script, path })));
  expect(replies.filter(reply => reply.isError)).toHaveLength(1);
  const winner = replies.findIndex(reply => !reply.isError);
  expect(JSON.parse(replyText(replies[winner]))).toStrictEqual({ path });
  const bytes = await readFile(path);
  expect(JSON.parse(bytes.toString('utf8'))).toStrictEqual(drafts[winner]);
  expect((await save({ script: drafts[1 - winner], path })).isError).toBe(true);
  expect(await readFile(path)).toEqual(bytes);
  expect(await readdir(dir)).toEqual(['手中稿 01.json']);
});

it('缺少来源、两种来源混用、运行未知或目标不完整时不写文件，也不降级为返回原文', async () => {
  const { dir, path } = await destination();
  const runId = 'missing-run';
  for (const args of [{ path }, { runId }, { script, path: '' }]) {
    const reply = await save(args);
    expect(reply.isError, replyText(reply)).toBe(true);
    expect(await readdir(dir)).toEqual([]);
  }
  const unknown = await save({ runId, path });
  expect(unknown.isError, replyText(unknown)).toBe(true);
  expect(await readdir(dir)).toEqual([]);
  const mixed = await save({ script, runId, path });
  const message = replyText(mixed);
  expect(mixed.isError, message).toBe(true);
  expect(message).not.toBe(replyText(unknown));
  expect(message).toMatch(/\bscript\b|脚本/i);
  expect(message).toMatch(/\brunId\b|运行标识/i);
  expect(message).toMatch(/唯一来源|选一项|二选一|不能同时|不能混用|互斥|冲突|mutually exclusive|cannot combine/i);
  expect(await readdir(dir)).toEqual([]);
});

// Fail the first write inside one owned directory, whether the writer uses a path
// or an open file handle. The separate witness records what a reader could see.
function interruptWrite(dir: string, witness: string) {
  const preload = `
    import fs from 'node:fs/promises';
    import { dirname, resolve } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const dir = ${JSON.stringify(dir)};
    const { open, writeFile } = fs;
    let armed = true;
    const owned = path => typeof path === 'string' && dirname(resolve(path)) === dir;
    async function interrupt(data, write) {
      armed = false;
      const bytes = Buffer.from(data);
      await write(bytes.subarray(0, Math.floor(bytes.length / 2)));
      await writeFile(${JSON.stringify(witness)}, JSON.stringify(await fs.readdir(dir)));
      throw Object.assign(new Error('ENOSPC: fixture interrupted write'), { code: 'ENOSPC' });
    }
    fs.writeFile = (path, data, ...rest) => armed && owned(path)
      ? interrupt(data, part => writeFile(path, part, ...rest))
      : writeFile(path, data, ...rest);
    fs.open = async (path, ...rest) => {
      const handle = await open(path, ...rest);
      if (armed && owned(path)) {
        for (const method of ['writeFile', 'write']) {
          const write = handle[method].bind(handle);
          handle[method] = (data, ...args) => armed ? interrupt(data, part => write(part)) : write(data, ...args);
        }
      }
      return handle;
    };
    syncBuiltinESMExports();
  `;
  return 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64');
}

async function isolatedWriter(preload: string) {
  const writer = new Client({ name: 'interrupted-export', version: '1' });
  onTestFinished(() => writer.close());
  await writer.connect(new StdioClientTransport({
    command: process.execPath, args: ['--import', preload, '--import', 'tsx', 'src/mcp/main.ts'],
  }));
  return (path: string, draft = script) => writer.callTool({ name: 'script.export', arguments: { script: draft, path } });
}

it('写到一半时没有成品，失败后清理暂存文件，原路径可重试且已有文件无损', async () => {
  const { dir, path } = await destination();
  const { path: witness } = await destination();
  const existing = join(dir, '已有稿.json');
  const original = JSON.stringify({ ...script, app: { name: '保留这一份' } });
  await writeFile(existing, original);
  const exportTo = await isolatedWriter(interruptWrite(dir, witness));
  const failed = await exportTo(path);
  expect(failed.isError, replyText(failed)).toBe(true);
  const during = JSON.parse(await readFile(witness, 'utf8'));
  expect(during).toContain('已有稿.json');
  expect.soft(during).not.toContain('手中稿 01.json');
  expect.soft(await readdir(dir)).toEqual(['已有稿.json']);
  expect(await readFile(existing, 'utf8')).toBe(original);
  const retry = await exportTo(path);
  expect(retry.isError, replyText(retry)).not.toBe(true);
  expect(JSON.parse(await readFile(path, 'utf8'))).toStrictEqual(script);
  expect((await exportTo(existing)).isError).toBe(true);
  expect(await readFile(existing, 'utf8')).toBe(original);
  expect((await readdir(dir)).sort()).toEqual(['已有稿.json', '手中稿 01.json'].sort());
}, 30_000);

// The injection only fires once both names expose the same completed bytes.
// Reading the witness also proves a cleanup failure actually occurred.
function interruptCleanup(path: string, existing: string, witness: string) {
  const preload = `
    import fs from 'node:fs/promises';
    import { dirname, resolve } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const target = ${JSON.stringify(path)};
    const existing = ${JSON.stringify(existing)};
    let armed = true;
    for (const method of ['unlink', 'rm']) {
      const remove = fs[method];
      fs[method] = async (path, ...rest) => {
        const file = typeof path === 'string' ? resolve(path) : undefined;
        if (armed && file && dirname(file) === dirname(target) && file !== target && file !== existing) {
          const published = await fs.readFile(target).catch(() => null);
          if (published && published.equals(await fs.readFile(file))) {
            armed = false;
            await fs.writeFile(${JSON.stringify(witness)}, published);
            throw Object.assign(new Error('EBUSY: fixture interrupted cleanup'), { code: 'EBUSY', path: file });
          }
        }
        return remove(path, ...rest);
      };
    }
    syncBuiltinESMExports();
  `;
  return 'data:text/javascript;base64,' + Buffer.from(preload).toString('base64');
}

it('成品已发布后首次清理遇到 EBUSY 仍报告保存成功，恢复后不残留也不覆盖同名稿', async () => {
  const { dir, path } = await destination();
  const { path: witness } = await destination();
  const existing = join(dir, '已有稿.json');
  const original = JSON.stringify({ ...script, app: { name: '保留原稿' } });
  await writeFile(existing, original);
  const exportTo = await isolatedWriter(interruptCleanup(path, existing, witness));
  const result = await exportTo(path);
  const published = await readFile(witness, 'utf8');
  expect(JSON.parse(published)).toStrictEqual(script);
  expect.soft(result.isError, replyText(result)).not.toBe(true);
  if (!result.isError) expect(JSON.parse(replyText(result))).toMatchObject({ path });

  const files = ['已有稿.json', '手中稿 01.json'].sort();
  await vi.waitFor(async () => expect((await readdir(dir)).sort()).toEqual(files), { timeout: 3000 });
  expect(await readFile(path, 'utf8')).toBe(published);
  expect(await readFile(existing, 'utf8')).toBe(original);
  const retry = await exportTo(path, { ...script, app: { name: '另一份稿' } });
  expect(retry.isError, replyText(retry)).toBe(true);
  expect(replyText(retry)).toMatch(/已有文件|已存在|同名|EEXIST/i);
  expect(await readFile(path, 'utf8')).toBe(published);
  expect(await readFile(existing, 'utf8')).toBe(original);
  expect((await readdir(dir)).sort()).toEqual(files);
}, 30_000);
