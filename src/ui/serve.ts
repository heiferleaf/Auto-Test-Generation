// 本地宿主 server（M3.3）：托管可视化蒙版面板页面（index.html + 转译后的 app.js），
// 挂载 /kernel-ws，使工作台可以经 WebSocket 操作所连接的 Electron 应用。
//
// 运行：`npm run ui`（见 package.json scripts）。访问 http://localhost:5173/ 为演示模式（DemoKernel），
// 访问 http://localhost:5173/?live=1 即真机模式（WsKernel ↔ bridge-server ↔ PlaywrightCdpAdapter）。
//
// 设计：Node 原生 http + esbuild 即时转译 app.ts（浏览器 ESM）。

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join, normalize } from 'node:path';
import * as esbuild from 'esbuild';
import { attachKernelBridge } from './bridge-server';
import { acceptsWorkbenchRequest } from './workbench-access';
import { DEFAULT_CDP_PORT } from '../cdp/contracts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_DIR = __dirname; // 本文件位于 src/ui/，index.html 与 app.ts 同目录
const PORT = Number(process.env.UI_PORT ?? 5173);
const CDP_PORT = Number(process.env.CDP_PORT ?? DEFAULT_CDP_PORT);

async function transformApp(): Promise<string> {
  // bundle：把 app.ts 及其依赖（shell.ts 等）打包成单一 ESM，浏览器无需逐个请求 .ts。
  // platform=browser 让 esbuild 解析浏览器可用的模块（shell.ts 已不再依赖 cli/executor/playwright）。
  const result = await esbuild.build({
    entryPoints: [join(UI_DIR, 'app.ts')],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2020',
    write: false,
    sourcemap: false,
  });
  return result.outputFiles[0].text;
}

const server = createServer(async (req, res) => {
  if (!acceptsWorkbenchRequest(req)) {
    res.writeHead(403, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  const url = (req.url ?? '/').split('?')[0];
  try {
    // 开发服务器：页面与打包脚本均禁用缓存，确保每次刷新都拿到最新代码。
    // 否则浏览器会缓存旧版 app.js（尤其 UI 高频迭代时），表现为「代码已改、测试已绿，
    // 但浏览器里交互依旧坏的」——正是用户撞到的「点开始录制没反应」最可能的诱因之一。
    const noCache = { 'Cache-Control': 'no-cache, no-store, must-revalidate' };
    if (url.startsWith('/preview/')) {
      const headers = { 'Content-Type': 'application/json; charset=utf-8', ...noCache };
      if (req.method !== 'GET') {
        res.writeHead(405, { ...headers, Allow: 'GET' });
        res.end();
        return;
      }
      const json = bridge.getPreview(url.slice('/preview/'.length));
      res.writeHead(json === undefined ? 404 : 200, headers);
      res.end(json ?? JSON.stringify({ error: '预览不存在或已过期，请重新导入脚本' }));
      return;
    }
    if (url === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', ...noCache });
      res.end(JSON.stringify({ service: 'electron-auto-test', protocol: 1, sessionId: bridge.getState().sessionId }));
      return;
    }
    if (url === '/' || url === '/index.html') {
      const html = await readFile(join(UI_DIR, 'index.html'), 'utf-8');
      // 把宿主 CDP_PORT 注入页面：无 ?cdp= 时工作台仍连 VS Code 的 9244，而不是写死 9222。
      const injected = html.replace(
        '</head>',
        `<script>window.__ATG_CDP_PORT=${JSON.stringify(CDP_PORT)};</script></head>`,
      );
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...noCache });
      res.end(injected);
      return;
    }
    if (url === '/app.js') {
      const js = await transformApp();
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8', ...noCache });
      res.end(js);
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(`Server Error: ${(err as Error).message}`);
  }
});

// 挂载真机桥：在 /kernel-ws 上升级 WebSocket，由 Node 侧持有 PlaywrightCdpAdapter 驱动真机。
// bridge.loadScript(script) 是将来 MCP script.open 的进程内入口（不在这里启 MCP 进程）。
const bridge = attachKernelBridge(server, CDP_PORT);

// listen 失败（端口被占用、权限不足等）会以 error 事件抛出而非走回调；
// 不接住会直接变成未捕获异常令进程崩溃（见 CODEBUDDY.md §4.1 真实路径盲区）。
// 这里对 EADDRINUSE 自动递增端口重试，让用户「再开一个实例」时仍可正常起服务。
let actualPort = PORT;
server.on('error', (err: NodeJS.ErrnoException) => {
  if (err.code === 'EADDRINUSE' && actualPort < PORT + 10) {
    actualPort += 1;
    server.listen(actualPort, '127.0.0.1');
    return;
  }
  throw err;
});

server.listen(actualPort, '127.0.0.1', () => {
  // eslint-disable-next-line no-console
  if (actualPort !== PORT) {
    console.warn(`端口 ${PORT} 被占用，已自动改用 ${actualPort}`);
  }
  console.log(`可视化蒙版面板已启动: http://localhost:${actualPort}  sessionId=${bridge.getState().sessionId}  (Ctrl+C 退出)`);
  console.log(`真机桥已挂载: ws://localhost:${actualPort}/kernel-ws  (目标应用调试端口 ${CDP_PORT})`);
});

process.on('SIGINT', () => {
  bridge.close().finally(() => process.exit(0));
});
