import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const [candidateRoot, reportRoot] = process.argv.slice(2);
mkdirSync(reportRoot, { recursive: true });
const { PlaywrightCdpAdapter } = await import(pathToFileURL(join(candidateRoot, 'src/cdp/adapter.ts')).href);
const { PlaywrightPageTarget } = await import(pathToFileURL(join(candidateRoot, 'src/cdp/webview-session.ts')).href);
const { PICK_INJECT, PICK_DRAIN } = await import(pathToFileURL(join(candidateRoot, 'src/recorder/inject.ts')).href);
const http = createHttpServer((request, response) => {
  const side = request.url.startsWith('/a') ? 'A' : 'B';
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  response.end(`<title>Owned boundary ${side}</title><style>p,button{padding:20px;font:20px sans-serif}</style>
    <p data-testid="condition-${side}">Observed ${side}</p><button data-testid="business-${side}">Business ${side}</button>
    <script>
      window.clicks = 0;
      document.querySelector('button').addEventListener('click', () => window.clicks++);
      // The condition itself handles presses, even if the final click is blocked.
      window.conditionEvents = { pointerdown: 0, mousedown: 0, click: 0, untrusted: 0 };
      for (const type of ['pointerdown', 'mousedown', 'click']) {
        document.querySelector('p').addEventListener(type, event => {
          window.conditionEvents[type]++;
          if (!event.isTrusted) window.conditionEvents.untrusted++;
        });
      }
    </script>`);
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
const originalEvaluate = PlaywrightPageTarget.prototype.evaluate;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const waitFor = async (check, label) => {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 20)); }
  throw new Error(`Owned boundary observation timed out: ${label}`);
};
async function counts() {
  const out = {};
  for (const side of ['A', 'B']) {
    const session = sessions[side];
    const handle = await session.send('Runtime.evaluate', { expression: 'document', objectGroup: 'owned-boundary-listeners' });
    try {
      const { listeners } = await session.send('DOMDebugger.getEventListeners', { objectId: handle.result.objectId });
      out[side] = listeners.filter(item => item.useCapture && ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].includes(item.type)).length;
    } finally { await session.send('Runtime.releaseObjectGroup', { objectGroup: 'owned-boundary-listeners' }); }
  }
  return out;
}
const businessCounts = async () => ({ A: await pages.A.evaluate(() => window.clicks), B: await pages.B.evaluate(() => window.clicks) });
const conditionCounts = async () => ({
  A: await pages.A.evaluate(() => window.conditionEvents),
  B: await pages.B.evaluate(() => window.conditionEvents),
});
try {
  for (const side of ['A', 'B']) {
    pages[side] = await browser.newPage(); await pages[side].goto(`${url}/${side.toLowerCase()}?initial`);
    sessions[side] = await pages[side].context().newCDPSession(pages[side]);
  }
  await adapter.connect({ port });
  const targets = Object.fromEntries(['A', 'B'].map(side => [side, adapter.listTargets().find(target => target.title === `Owned boundary ${side}`)?.id]));
  if (!targets.A || !targets.B || targets.A === targets.B) throw new Error('Two owned uniquely addressed targets were not enumerated');
  report.targets = targets; report.urls = { A: pages.A.url(), B: pages.B.url() };
  for (const variant of ['late-inject', 'late-drain', 'after-disconnect', 'after-reconnect']) {
    const gate = deferred(); let entered = false, completed = false, oldRealResult;
    const reconnect = variant.startsWith('after-');
    let closing, beforeLate, afterLate, lateFailure;
    let startup, cleanup, cancelling = false, ready = false, readyAtHold;
    const oldCallbacks = [], prematureCallbacks = [], freshCallbacks = [];
    try {
      await adapter.cancelPick(); await waitFor(async () => Object.values(await counts()).every(value => value === 0), 'case reset');
      for (const side of ['A', 'B']) await pages[side].goto(`${url}/${side.toLowerCase()}?case=${variant}`);
      PlaywrightPageTarget.prototype.evaluate = async function(source, ...args) {
        // A session token may wrap the actual injection or drain. Only use the
        // fragment to place the gate; the separate CDP sessions observe its effects.
        if (variant !== 'late-drain' && this.id === targets.B && source.includes(PICK_INJECT) && !entered) {
          entered = true;
          try {
            await gate.promise;
            beforeLate = await counts();
            // The old adapter handle is closed after disconnect. Dispatch the
            // exact queued expression via the independently owned renderer so a
            // closed handle cannot make a never-executed stale request look safe.
            const result = reconnect ? await pages.B.evaluate(source) : await originalEvaluate.call(this, source, ...args);
            afterLate = await counts();
            return result;
          } catch (error) { lateFailure = String(error); throw error; }
          finally { completed = true; }
        }
        const result = await originalEvaluate.call(this, source, ...args);
        if (variant === 'late-drain' && this.id === targets.A && source.includes(PICK_DRAIN) && result && !entered) {
          // Delay only delivery of a real renderer drain; never invent or replace its value.
          entered = true; oldRealResult = result;
          try { await gate.promise; } finally { completed = true; }
        }
        return result;
      };
      // In the injection cases readiness cannot settle until the gate opens
      // or the old cycle is cancelled. Observe any rejection immediately.
      startup = Promise.resolve(adapter.startPick((locator, targetId) => oldCallbacks.push({ locator, targetId })))
        .then(() => { ready = true; })
        .catch(error => cancelling ? undefined : error);
      if (variant === 'late-drain') {
        const error = await startup;
        if (error) throw error;
        await waitFor(async () => Object.values(await counts()).every(value => value > 0), 'both injected before native pick');
        await pages.A.getByTestId('condition-A').click();
      }
      await waitFor(() => entered, 'actual evaluate boundary held');
      if (variant !== 'late-drain') await waitFor(async () => (await counts()).A > 0, 'other page actually injected');
      const atHold = await counts();
      const callbacksAtHold = oldCallbacks.length;
      readyAtHold = ready;
      assert.equal(readyAtHold, variant === 'late-drain', 'startPick must wait for the held installation on B');
      cancelling = true;
      cleanup = Promise.resolve(adapter.cancelPick()).catch(error => error);
      if (reconnect) {
        let disconnected = false;
        closing = adapter.disconnect().then(() => { disconnected = true; });
        await Promise.race([closing, waitFor(() => disconnected, 'disconnect while B is held')]);
        const detached = adapter.getConnectionState();
        if (variant === 'after-disconnect') {
          gate.resolve(); await waitFor(() => completed, 'old installation on the detached page');
        }
        const whileDetached = await counts();
        for (const side of ['A', 'B']) await pages[side].getByTestId(`business-${side}`).click();
        const businessWhileDetached = await businessCounts();
        // Both documents stay alive, with the same CDP target identities.
        await adapter.connect({ port });
        const reconnected = adapter.listTargets().map(target => target.id);
        await adapter.startPick((locator, targetId) => freshCallbacks.push({ locator, targetId }));
        await waitFor(async () => Object.values(await counts()).every(value => value > 0), 'new connection armed');
        if (variant === 'after-reconnect') {
          gate.resolve(); await waitFor(() => completed, 'old installation during the new pick');
        }
        await pages.B.getByTestId('business-B').click();
        await waitFor(() => freshCallbacks.length > 0, 'new pick on the formerly stalled page');
        const businessDuringPick = await businessCounts();
        await adapter.cancelPick();
        await waitFor(async () => Object.values(await counts()).every(value => value === 0), 'fresh cleanup');
        for (const side of ['A', 'B']) await pages[side].getByTestId(`business-${side}`).click();
        report.results[variant] = {
          entered, completed, atHold, callbacksAtHold, readyAtHold, detached, whileDetached, businessWhileDetached,
          reconnected, beforeLate, afterLate, lateFailure, oldCallbacks, freshCallbacks, businessDuringPick,
          businessAfterCleanup: await businessCounts(),
        };
        continue;
      }
      let prematureStart;
      try { await adapter.startPick((locator, targetId) => prematureCallbacks.push({ locator, targetId })); prematureStart = { accepted: true }; }
      catch (error) { prematureStart = { code: error.code, message: String(error) }; }
      // If the defective candidate admits a new owner, cancel that owner before testing the held old operation.
      const prematureCleanup = prematureStart.accepted ? adapter.cancelPick() : undefined;
      gate.resolve();
      await prematureCleanup;
      await waitFor(() => completed, 'original renderer operation actually settled');
      let cleanupCompleted = true;
      try { await waitFor(async () => Object.values(await counts()).every(value => value === 0), 'eventual old-session cleanup'); }
      catch { cleanupCompleted = false; }
      const afterCleanupCounts = await counts();
      const beforeOrdinaryA = await conditionCounts();
      await pages.A.getByTestId('condition-A').click();
      const afterOrdinaryA = await conditionCounts();
      for (const side of ['A', 'B']) await pages[side].getByTestId(`business-${side}`).click();
      const businessAfterCleanup = await businessCounts();
      let freshStarted = false;
      await waitFor(async () => {
        try { await adapter.startPick((locator, targetId) => freshCallbacks.push({ locator, targetId })); freshStarted = true; return true; }
        catch (error) { if (error.code === 'SESSION_BUSY') return false; throw error; }
      }, 'next session public lease becomes available');
      await waitFor(async () => Object.values(await counts()).every(value => value > 0), 'next session both targets armed');
      await pages.B.getByTestId('condition-B').click();
      await waitFor(() => freshCallbacks.length > 0, 'next session real callback');
      adapter.selectTarget(targets.B); const queried = await adapter.query(freshCallbacks[0].locator);
      const beforeOrdinaryB = await conditionCounts();
      await adapter.cancelPick();
      await waitFor(async () => Object.values(await counts()).every(value => value === 0), 'release condition B');
      await pages.B.getByTestId('condition-B').click();
      report.results[variant] = {
        entered, completed, callbacksAtHold, readyAtHold, oldRealResult, lateFailure, prematureStart, cleanupCompleted,
        afterCleanupCounts, businessAfterCleanup, freshStarted, oldCallbacks, prematureCallbacks, freshCallbacks, queried,
        beforeOrdinaryA, afterOrdinaryA, beforeOrdinaryB, afterOrdinaryB: await conditionCounts(),
      };
      for (const side of ['A', 'B']) await pages[side].screenshot({ path: join(reportRoot, `${variant}-${side}.png`) });
    } catch (error) {
      report.results[variant] = { error: String(error), stack: error.stack, entered, completed, readyAtHold, oldRealResult, oldCallbacks, prematureCallbacks, freshCallbacks, counts: await counts().catch(() => null) };
    } finally {
      gate.resolve(); PlaywrightPageTarget.prototype.evaluate = originalEvaluate;
      if (closing) {
        await closing.catch(() => {});
        if (!adapter.getConnectionState().connected) await adapter.connect({ port });
      }
      await adapter.cancelPick();
      const [startError, cleanupError] = await Promise.all([startup, cleanup]);
      if (startError || cleanupError) report.results[variant].error ??= String(startError || cleanupError);
      await waitFor(async () => Object.values(await counts()).every(value => value === 0), 'boundary teardown');
    }
  }
} finally {
  PlaywrightPageTarget.prototype.evaluate = originalEvaluate;
  writeFileSync(join(reportRoot, 'probe.json'), JSON.stringify(report, null, 2));
  for (const session of Object.values(sessions)) await session.detach().catch(() => {});
  await adapter.disconnect().catch(() => {}); await browser.close();
  await new Promise(resolve => http.close(resolve));
}
