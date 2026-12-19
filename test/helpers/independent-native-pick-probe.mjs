import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';

const [candidateRoot, reportRoot] = process.argv.slice(2);
mkdirSync(reportRoot, { recursive: true });
const inject = await import(pathToFileURL(join(candidateRoot, 'src/recorder/inject.ts')).href);
const { PlaywrightCdpAdapter } = await import(pathToFileURL(join(candidateRoot, 'src/cdp/adapter.ts')).href);
const reservation = createServer(); await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
const executablePath = [process.env.ATG_CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', chromium.executablePath()].find(path => path && existsSync(path));
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: [`--remote-debugging-port=${port}`] });
const adapter = new PlaywrightCdpAdapter();
const results = {};
const report = { candidateRoot, chromeVersion: browser.version(), port, results };
let page, listenerSession;
try {
  page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.setContent('<title>Independent native picker</title>');
  await adapter.connect({ port });
  const target = adapter.listTargets().find(item => item.title === 'Independent native picker');
  if (!target) throw new Error('Owned page was not enumerated over real CDP');
  adapter.selectTarget(target.id);
  listenerSession = await page.context().newCDPSession(page);
  const evaluate = source => page.evaluate(inject.asPlaywrightExpression(source));
  async function fixture(name) {
    // A hash-only navigation preserves globals while setContent clears document listeners.
    // Use a fresh document so independent cases cannot inherit recorder installation flags.
    await page.goto(`data:text/html,${encodeURIComponent(`<title>Fresh independent fixture ${name}</title>`)}`);
    await page.setContent(`<title>Independent native picker</title><style>
      body{font:18px sans-serif;margin:32px}p,button{padding:16px;width:260px}i{display:inline-block;padding:12px}
      #shadow-host{display:block;margin-top:16px}
    </style>
    <p aria-label="Ready status" data-testid="light-status">Ready for acceptance</p>
    <form><button type="submit" aria-label="Commit operation" data-testid="commit"><span><i aria-label="Condition icon" data-testid="commit-icon">✓</i></span><span aria-label="Inline progress" data-testid="button-status">Idle status</span></button></form>
    <div id="shadow-host"></div>`);
    await page.evaluate(() => {
      const host = document.getElementById('shadow-host');
      const root = host.attachShadow({ mode: 'open' });
      const p = document.createElement('p'); p.textContent = 'Shadow ready for acceptance';
      p.setAttribute('aria-label', 'Shadow ready status'); p.setAttribute('data-testid', 'shadow-status');
      p.style.cssText = 'padding:16px;width:260px;background:#eff4ff'; root.appendChild(p);
      window.__probeEffects = { pointerdown: 0, mousedown: 0, pointerup: 0, mouseup: 0, click: 0, submit: 0 };
      for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
        document.querySelector('button').addEventListener(type, () => window.__probeEffects[type]++);
      }
      document.querySelector('form').addEventListener('submit', event => { event.preventDefault(); window.__probeEffects.submit++; });
    });
  }
  async function record(name, task) {
    try { await fixture(name); results[name] = await task(); }
    catch (error) { results[name] = { error: String(error), stack: error.stack }; }
    await page.screenshot({ path: join(reportRoot, `${name}.png`) });
  }
  async function queryPicked(picked) {
    try { return { value: await adapter.query(picked) }; }
    catch (error) { return { error: String(error) }; }
  }
  const effects = () => page.evaluate(() => window.__probeEffects);
  const listenerCount = async () => {
    // Inspect Chromium's actual registrations, including native once-listener removal.
    // No EventTarget method or listener behavior is replaced for this observation.
    const handle = await listenerSession.send('Runtime.evaluate', { expression: 'document', objectGroup: 'owned-pick-listener-audit' });
    try {
      const { listeners } = await listenerSession.send('DOMDebugger.getEventListeners', { objectId: handle.result.objectId });
      return listeners.filter(item => item.useCapture && ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].includes(item.type)).length;
    } finally { await listenerSession.send('Runtime.releaseObjectGroup', { objectGroup: 'owned-pick-listener-audit' }); }
  };
  for (const [name, testId] of [['readonly-light', 'light-status'], ['readonly-shadow', 'shadow-status']]) {
    await record(name, async () => {
      await evaluate(inject.RECORD_INJECT); await evaluate(inject.REC_ACTIVE_ON);
      await evaluate(inject.PICK_INJECT);
      const expectedRect = await page.getByTestId(testId).boundingBox();
      await page.getByTestId(testId).click();
      const picked = await evaluate(inject.PICK_DRAIN);
      return { picked, queried: await queryPicked(picked), expectedRect, recording: await evaluate(inject.RECORD_DRAIN), effects: await effects(), nextDrain: await evaluate(inject.PICK_DRAIN) };
    });
  }
  await record('exact-inline-conditions', async () => {
    await evaluate(inject.RECORD_INJECT); await evaluate(inject.REC_ACTIVE_ON);
    const items = [];
    for (const testId of ['commit-icon', 'button-status']) {
      await evaluate(inject.PICK_INJECT);
      const expectedRect = await page.getByTestId(testId).boundingBox();
      await page.getByTestId(testId).click();
      const picked = await evaluate(inject.PICK_DRAIN);
      items.push({ picked, queried: await queryPicked(picked), expectedRect, recording: await evaluate(inject.RECORD_DRAIN), effects: await effects(), nextDrain: await evaluate(inject.PICK_DRAIN) });
    }
    return { items };
  });
  await record('recording-compatible', async () => {
    await evaluate(inject.RECORD_INJECT); await evaluate(inject.REC_ACTIVE_ON);
    await page.getByTestId('commit-icon').click();
    const afterButton = await evaluate(inject.RECORD_DRAIN);
    await page.getByTestId('light-status').click();
    return { afterButton, afterReadonly: await evaluate(inject.RECORD_DRAIN), effects: await effects() };
  });
  await record('cancel-repeat-release', async () => {
    const counts = [await listenerCount()];
    await evaluate(inject.PICK_INJECT); counts.push(await listenerCount());
    await evaluate(inject.PICK_INJECT); counts.push(await listenerCount());
    await evaluate(inject.PICK_STOP); counts.push(await listenerCount());
    await evaluate(inject.PICK_STOP); counts.push(await listenerCount());
    await page.getByTestId('commit-icon').click();
    const canceledDrain = await evaluate(inject.PICK_DRAIN);
    const afterCancelEffects = await effects();
    await evaluate(inject.PICK_INJECT); counts.push(await listenerCount());
    await page.getByTestId('commit-icon').click();
    const picked = await evaluate(inject.PICK_DRAIN); counts.push(await listenerCount());
    return { counts, canceledDrain, afterCancelEffects, picked, queried: await queryPicked(picked), nextDrain: await evaluate(inject.PICK_DRAIN), finalEffects: await effects() };
  });
} finally {
  writeFileSync(join(reportRoot, 'probe.json'), JSON.stringify(report, null, 2));
  await listenerSession?.detach().catch(() => {});
  await adapter.disconnect().catch(() => {});
  await browser.close();
}
