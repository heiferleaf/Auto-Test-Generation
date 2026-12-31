import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));
const runtime = "ATG_RENDERED_TEXT_ELECTRON";
const scripts: Record<string, string> = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;

it.each(["check:atoms", "check:flows", "check:studio", "check:electron"])("提供独立入口 npm run %s", (name) => {
  expect(scripts[name]?.trim()).toBeTruthy();
});

const missing = join(root, "test", "missing Electron runtime.exe");
const invalidRuntimes: [string, string | undefined][] = [
  ["未设置", undefined],
  ["空值", ""],
  ["不存在的路径", missing],
  ["目录", join(root, "test")],
];

it.each(invalidRuntimes)("npm run check:electron 拒绝%s并提示运行时变量", (_, value) => {
  // 若入口误跑整个默认套件，子进程不能再递归调用 npm。
  expect(process.env.ATG_REGRESSION_COMMAND_PROBE).toBeUndefined();
  if (value === missing) expect(existsSync(missing)).toBe(false);
  const env: NodeJS.ProcessEnv = { ...process.env, ATG_REGRESSION_COMMAND_PROBE: "1" };
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === runtime) delete env[key];
  }
  if (value !== undefined) env[runtime] = value;

  const options = { cwd: root, env, encoding: "utf8", timeout: 15_000, windowsHide: true } as const;
  const result = process.platform === "win32"
    ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "npm.cmd --silent run check:electron"], options)
    : spawnSync("npm", ["--silent", "run", "check:electron"], options);

  expect(result.error).toBeUndefined();
  expect(result.status).toBeTypeOf("number");
  expect(result.status).not.toBe(0);
  expect(result.stdout + result.stderr).toMatch(/\bATG_RENDERED_TEXT_ELECTRON\b/);
}, 20_000);
