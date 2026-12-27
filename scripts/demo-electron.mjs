// Playwright Electron installs its own SIGINT exit handler. A worker leaves the
// main process in charge of gracefully stopping MCP and removing its profile.
import { once } from 'node:events';
import { parentPort, workerData } from 'node:worker_threads';
import { _electron } from 'playwright';

const app = await _electron.launch(workerData);
try {
  const closed = once(app, 'close');
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  parentPort.postMessage('ready');
  await Promise.race([once(parentPort, 'message'), closed]);
} finally {
  await app.close();
  parentPort.close();
}
