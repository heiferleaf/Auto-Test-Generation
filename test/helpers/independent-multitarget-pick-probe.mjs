import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const [candidateRoot, reportRoot] = process.argv.slice(2);
mkdirSync(reportRoot, { recursive: true });
const { PlaywrightCdpAdapter } = await import(pathToFileURL(join(candidateRoot, 'src/cdp/adapter.ts')).href);
const http = createHttpServer((request, response) => {
  const side = request.url.startsWith('/a') ? 'A' : 'B';
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(`<title>Owned lifecycle ${side}</title><style>body{font:20px sans-serif;margin:30px}p,button{padding:20px}</style>
    <p data-testid="condition-${side}">Read-only condition ${side}</p>
    <form><button type="submit" data-testid="business-${side}">Business ${side}</button></form>
    <script>window.effects={pointerdown:0,mousedown:0,pointerup:0,mouseup:0,click:0,submit:0};
    for(const type of ['pointerdown','mousedown','pointerup','mouseup','click'])document.querySelector('button').addEventListener(type,()=>window.effects[type]++);
    document.querySelector('form').addEventListener('submit',event=>{event.preventDefault();window.effects.submit++});</script>`);
});
await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${http.address().port}`;
const reservation = createServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
const executablePath = [process.env.ATG_CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', chromium.executablePath()].find(path => path && existsSync(path));
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: [`--remote-debugging-port=${port}`] });
const adapter = new PlaywrightCdpAdapter();
const report = { candidateRoot, chromeVersion: browser.version(), port, results: {} };
const pages = {}, sessions = {};
const waitFor = async (check, label) => {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error(`Owned multi-target observation timed out: ${label}`);
};
const counts = async () => {
  const result = {};
  for (const side of ['A', 'B']) {
    const session = sessions[side];
    const handle = await session.send('Runtime.evaluate', { expression: 'document', objectGroup: 'owned-multi-pick-listeners' });
    try {
      const { listeners } = await session.send('DOMDebugger.getEventListeners', { objectId: handle.result.objectId });
      result[side] = listeners.filter(item => item.useCapture && ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].includes(item.type)).length;
    } finally { await session.send('Runtime.releaseObjectGroup', { objectGroup: 'owned-multi-pick-listeners' }); }
  }
  return result;
};
const effects = async () => Object.fromEntries(await Promise.all(['A', 'B'].map(async side => [side, await pages[side].evaluate(() => window.effects)])));
try {
  for (const side of ['A', 'B']) {
    pages[side] = await browser.newPage();
    await pages[side].goto(`${url}/${side.toLowerCase()}?initial`);
    sessions[side] = await pages[side].context().newCDPSession(pages[side]);
  }
  await adapter.connect({ port });
  const targets = Object.fromEntries(['A', 'B'].map(side => [side, adapter.listTargets().find(target => target.title === `Owned lifecycle ${side}`)?.id]));
  if (!targets.A || !targets.B || targets.A === targets.B) throw new Error('Two owned uniquely addressed targets were not enumerated');
  report.targets = targets; report.urls = { A: pages.A.url(), B: pages.B.url() };
  for (const variant of ['hit-releases-all', 'cancel-releases-all']) {
    try {
      adapter.cancelPick();
      await waitFor(async () => Object.values(await counts()).every(value => value === 0), 'reset all listeners');
      for (const side of ['A', 'B']) await pages[side].goto(`${url}/${side.toLowerCase()}?case=${variant}`);
      const picked = [], duplicatePicked = [];
      adapter.startPick((locator, targetId) => picked.push({ locator, targetId }));
      await waitFor(async () => Object.values(await counts()).every(value => value > 0), 'both targets installed');
      const armedCounts = await counts();
      if (variant === 'hit-releases-all') {
        await pages.A.getByTestId('condition-A').click();
        await waitFor(() => picked.length > 0, 'actual pick callback');
        // The callback is the session handoff boundary: do not call cancel or await later cleanup.
        const atCallbackCounts = await counts();
        adapter.selectTarget(targets.A);
        const queried = await adapter.query(picked[0].locator);
        await pages.B.getByTestId('business-B').click();
        report.results[variant] = { armedCounts, picked, atCallbackCounts, queried, effects: await effects() };
      } else {
        let duplicateStart;
        try { adapter.startPick((locator, targetId) => duplicatePicked.push({ locator, targetId })); duplicateStart = { accepted: true }; }
        catch (error) { duplicateStart = { code: error.code, message: String(error) }; }
        adapter.cancelPick(); adapter.cancelPick();
        // cancelPick:void invalidates immediately; renderer cleanup is eventually observable.
        await waitFor(async () => Object.values(await counts()).every(value => value === 0), 'eventual cancellation cleanup');
        const afterCancelCounts = await counts();
        for (const side of ['A', 'B']) await pages[side].getByTestId(`business-${side}`).click();
        report.results[variant] = { armedCounts, duplicateStart, picked, duplicatePicked, afterCancelCounts, effects: await effects() };
      }
      for (const side of ['A', 'B']) await pages[side].screenshot({ path: join(reportRoot, `${variant}-${side}.png`) });
    } catch (error) { report.results[variant] = { error: String(error), stack: error.stack, counts: await counts().catch(() => null), effects: await effects().catch(() => null) }; }
    finally {
      adapter.cancelPick();
      await waitFor(async () => Object.values(await counts()).every(value => value === 0), 'owned case teardown');
    }
  }
} finally {
  writeFileSync(join(reportRoot, 'probe.json'), JSON.stringify(report, null, 2));
  for (const session of Object.values(sessions)) await session.detach().catch(() => {});
  await adapter.disconnect().catch(() => {});
  await browser.close();
  await new Promise(resolve => http.close(resolve));
}
