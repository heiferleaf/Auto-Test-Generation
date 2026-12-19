import { describe, it, expect } from 'vitest';
import { resolveAssetPath } from '../src/util/path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { dirname, basename, join } from 'node:path';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';

// 回归护栏：捕获 Windows 下 "new URL(...).pathname" 产出 /D:/... 伪 POSIX 路径，
// 与 cwd 拼接导致 "D:\D:\..." 双重盘符 ENOENT 的 bug（原 integration 真机才暴露）。
// 本测试默认即可运行（不依赖靶机），确保路径解析在所有平台正确。
describe('resolveAssetPath (Windows 路径归一化回归)', () => {
  it('产出标准绝对路径，不含伪 POSIX 盘符', () => {
    const p = resolveAssetPath('./reports/x.png', import.meta.url);
    expect(p).toBeTruthy();
    // 绝对路径：以盘符（Windows）或 /（POSIX）开头
    expect(p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p)).toBe(true);
    // 不应出现 "/D:" 这类前导斜杠 + 盘符的伪 POSIX 形态
    expect(p).not.toMatch(/\/[A-Za-z]:/);
    // 不应包含双重盘符
    expect(p).not.toMatch(/[A-Za-z]:\\.*[A-Za-z]:/);
  });

  it('dirname 后可直接 mkdirSync + writeFileSync 不报 ENOENT', () => {
    const owned = mkdtempSync(join(tmpdir(), 'atg-path-'));
    try {
      const p = resolveAssetPath('./reports/probe.txt', pathToFileURL(join(owned, 'caller.ts')).href);
      expect(p).toBe(join(owned, 'reports', 'probe.txt'));
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, 'ok');
      expect(existsSync(p)).toBe(true);
      expect(readFileSync(p, 'utf-8')).toBe('ok');
    } finally {
      rmSync(owned, { recursive: true, force: true });
    }
  });

  it('basename 正确反映文件名', () => {
    const p = resolveAssetPath('./fixtures/codebuddy-expected.md', import.meta.url);
    expect(basename(p)).toBe('codebuddy-expected.md');
  });
});
