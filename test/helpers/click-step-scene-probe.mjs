import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import WebSocket from 'ws';
import { PlaywrightCdpAdapter } from '../../src/cdp/adapter.ts';
import { attachKernelBridge } from '../../src/ui/bridge-server.ts';
import { WsKernel } from '../../src/ui/ws-kernel.ts';

const [port, browserPath, target] = process.argv.slice(2);
const server = createServer();
const adapter = new PlaywrightCdpAdapter();
let bridge, kernel, browser, page;
const sample = { schema: 'electron-auto-test/step/v2', app: { name: 'Details and receipts' } };

function pixel(image, x, y) {
  const index = (y * image.width + x) * 4;
  return [...image.data.subarray(index, index + 3)];
}

function savedImage(id) {
  const url = bridge.getState().script?.shots?.[id];
  assert.ok(url?.startsWith('data:image/png;base64,'), `Missing screenshot for ${id}`);
  return PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'));
}

async function connectProbe() {
  assert.match(port, /^\d+$/);
  assert.match(browserPath, /^\/devtools\/browser\/[\w-]+$/);
  assert.ok(target);
  browser = await chromium.connectOverCDP(`ws://127.0.0.1:${port}${browserPath}`);
  const pages = browser.contexts().flatMap(context => context.pages());
  assert.equal(pages.length, 1, 'the isolated probe must have exactly one page');
  page = pages[0];
  bridge = attachKernelBridge(server, Number(port), adapter);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  kernel = new WsKernel(`ws://127.0.0.1:${server.address().port}/kernel-ws`, { createSocket: url => new WebSocket(url) });
  await kernel.connect({ port: Number(port) });
}

async function disconnectProbe() {
  const errors = [];
  for (const close of [
    () => kernel?.close(),
    () => bridge?.close(),
    () => adapter.disconnect(),
    () => server.listening && new Promise((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve())),
    () => browser?.close(),
  ]) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Failed to disconnect the click probe');
}

// A directly invoked node:test file can reach its root after hook only when the event loop
// drains. The suite must release its listening server and both CDP connections first.
describe('click evidence on an isolated browser', () => {
  before(connectProbe);
  after(disconnectProbe);

  it('captures the original Close button and the subsequent receipt on different pages', async () => {
    await page.setContent(`<style>
      html { background: #ede0c0 } body, button, output { margin: 0 }
      button, output { position: absolute; top: 60px; width: 140px; height: 40px;
        background: white; border: 0; font: 16px sans-serif }
      button { left: 40px } output { left: 260px }
    </style><button>Close</button>
    <script>
      window.closedDetails = 0; window.otherClicks = 0;
      document.querySelector('button').onclick = () => {
        window.closedDetails++;
        document.documentElement.style.background = '#c0e0d0';
        document.body.innerHTML = '<output>Receipt ready</output><button style="left:500px">Close</button>';
        document.querySelector('button').onclick = () => window.otherClicks++;
      };
    </script>`);
    const script = { ...sample, steps: [
      { id: 'close-details', type: 'click', source: 'agent', target, locator: { role: 'button', name: 'Close' } },
      { id: 'verify-receipt', type: 'waitUntil', source: 'agent', target,
        params: { timeoutMs: 1000, assertion: { kind: 'textContains', locator: { css: 'output' }, value: 'Receipt ready' } } },
    ] };
    assert.equal((await kernel.playback(script)).ok, true);
    assert.deepEqual(await page.evaluate(() => [window.closedDetails, window.otherClicks]), [1, 0]);
    const receipt = savedImage('verify-receipt');
    assert.deepEqual(pixel(receipt, 8, 8), [192, 224, 208], 'the condition observes the receipt page');
    assert.deepEqual(pixel(receipt, 261, 80), [59, 130, 246], 'the condition outlines the receipt');
    const click = savedImage('close-details');
    assert.deepEqual(pixel(click, 8, 8), [237, 224, 192], 'the click must show the original details page');
    assert.deepEqual(pixel(click, 41, 80), [59, 130, 246], 'the outline belongs to the original Close button');
    assert.deepEqual(pixel(click, 501, 80), [237, 224, 192], 'the later same-name button must not receive the outline');
  });

  function checkChoiceScene(scene, recipient, stamp, reference) {
    assert.deepEqual(pixel(scene, 8, 8), stamp, 'the scene must come from this run before any click');
    if (!recipient) {
      // An outline around both controls can miss every individual button edge.
      assert.equal(scene.width, reference.width);
      assert.equal(scene.height, reference.height);
      assert.ok(scene.data.equals(reference.data), 'the entire failure scene must be the unmarked page');
    }
    for (const [name, left] of [['first', 40], ['second', 280]]) {
      const expected = name === recipient ? [59, 130, 246] : [255, 255, 255];
      for (const [x, y] of [[left + 1, 80], [left + 118, 80], [left + 60, 61], [left + 60, 98]]) {
        assert.deepEqual(pixel(scene, x, y), expected, `unexpected border on ${name} at (${x}, ${y})`);
      }
    }
  }

  const ambiguous = new RegExp([
    /歧义|不唯一|ambiguous|not unique/,
    /(?:多|[2两二])\s*(?:个|项|处|条)\s*(?:可见|可操作|不同|同名|匹配的?|符合条件的)*(?:候选|目标|对象|控件|元素|按钮|区域|匹配)/,
    /(?:multiple|more than one|2) (?:match|target|candidate|element|button)/,
  ].map(pattern => pattern.source).join('|'), 'i');
  const conflict = /冲突|矛盾|不一致|不符|不匹配|未匹配|无匹配|找不到|未找到|未定位|conflict|mismatch|not found|no match/i;
  // Errors can echo the step ID. Keep expected diagnostics out of the IDs themselves.
  for (const { id, locator, recipient, stamp, failure } of [
    { id: 'css-first', locator: { css: '.choose[data-testid="first"]' }, recipient: 'first', stamp: [193, 204, 215] },
    { id: 'intersection', locator: { css: '.choose', testId: 'second' }, recipient: 'second', stamp: [215, 204, 193] },
    { id: 'css-pair', locator: { css: '.choose' }, failure: ambiguous, stamp: [180, 202, 216] },
    { id: 'partial-pair', locator: { css: '.choose', text: 'choice', textExact: false },
      failure: ambiguous, stamp: [182, 204, 218] },
    { id: 'default-partial-pair', locator: { css: '.choose', text: 'choice' },
      failure: ambiguous, stamp: [186, 208, 222] },
    { id: 'xpath-pair', locator: { xpath: '//button[@class="choose"]' },
      failure: ambiguous, stamp: [184, 206, 220] },
    { id: 'split-clues', locator: { css: '[data-testid="first"]', xpath: '//*[@data-testid="second"]' },
      failure: conflict, stamp: [204, 215, 193] },
  ]) {
    it(`${id}: the click and screenshot agree on ${recipient ?? 'neither button'}`, async () => {
      const suffix = locator.text ? ' choice' : '';
      await page.setContent(`<style>
        html { background: rgb(${stamp}) }
        button { position:absolute; top:60px; width:120px; height:40px; background:white; border:0 }
      </style><button class="choose" data-testid="first" style="left:40px">First${suffix}</button>
        <button class="choose" data-testid="second" style="left:280px">Second${suffix}</button><output></output>
        <script>
          window.choiceEvents = [];
          for (const type of ['pointerdown', 'click']) document.addEventListener(type, event => {
            window.choiceEvents.push([type, event.target.dataset.testid, event.isTrusted]);
            if (type === 'click') {
              document.documentElement.style.background = 'black';
              document.querySelector('output').append(event.target.dataset.testid + '\\n');
            }
          }, true);
        </script>`);
      const choice = { ...sample, steps: [{ id, type: 'click', source: 'agent', target, locator }] };
      const reference = failure && PNG.sync.read(await page.screenshot());
      if (failure) choice.steps.push({ id: 'next', type: 'click', source: 'agent', target, locator: { testId: 'second' } });
      const result = await kernel.playback(choice);
      assert.deepEqual(await page.evaluate(() => window.choiceEvents),
        recipient ? [['pointerdown', recipient, true], ['click', recipient, true]] : []);
      assert.equal(await page.locator('output').textContent(), recipient ? recipient + '\n' : '');
      if (recipient) {
        assert.equal(result.ok, true, result.error);
        checkChoiceScene(savedImage(id), recipient, stamp);
      } else {
        assert.equal(result.ok, false);
        assert.equal(result.failedStepId, id);
        assert.match(result.error, failure);
        if (failure === conflict) assert.doesNotMatch(result.error, ambiguous);
        const { run, script } = bridge.getState();
        assert.deepEqual(Object.entries(run.steps), [[id, 'fail']]);
        assert.equal(script.shots?.next, undefined);
        assert.equal(run.failure?.stepId, id);
        assert.equal(run.failure.target, target);
        assert.equal(run.failure.rect, undefined, 'no unique target can justify either rectangle');
        assert.ok(run.failure.pngBase64, 'the failure must show the actual unmarked page');
        checkChoiceScene(PNG.sync.read(Buffer.from(run.failure.pngBase64, 'base64')), null, stamp, reference);
        if (script.shots?.[id] !== undefined) checkChoiceScene(savedImage(id), null, stamp, reference);
      }
    });
  }

  for (const modal of [false, true]) {
    it(`only reports a visible outline around the original Close button in a ${modal ? 'top-layer' : 'nonmodal'} dialog`, async () => {
      const id = modal ? 'close-modal' : 'close-nonmodal';
      const stamp = modal ? [218, 196, 175] : [178, 218, 194];
      await page.setContent(`<style>
        html { background: #666 } dialog { background: rgb(${stamp}); padding: 30px 70px }
        button { border: 0; background: white; width: ${modal ? 150 : 130}px; height: 50px; outline: none }
      </style><dialog><button>Close</button></dialog><output></output>
      <script>document.querySelector('button').onclick = event => {
        document.querySelector('output').append(event.isTrusted ? 'closed' : 'synthetic');
        document.querySelector('dialog').close();
      };</script>`);
      await page.locator('dialog').evaluate((dialog, modal) => modal ? dialog.showModal() : dialog.show(), modal);
      const box = await page.getByRole('button', { name: 'Close' }).boundingBox();
      assert.ok(box && box.width > 0);
      const left = Math.round(box.x), top = Math.round(box.y);
      const middleX = left + box.width / 2, middleY = top + box.height / 2;
      // Sample the open dialog well beyond the outline's drop shadow, on its own layer.
      const reference = PNG.sync.read(await page.screenshot());
      const background = pixel(reference, left - 55, middleY);
      assert.deepEqual(background, stamp, 'the reference must show the current open dialog');
      const step = { id, type: 'click', source: 'agent', target, locator: { role: 'button', name: 'Close' } };
      assert.equal((await kernel.playback({ ...sample, steps: [step] })).ok, true);
      assert.equal(await page.locator('output').textContent(), 'closed');
      assert.equal(await page.locator('dialog[open]').count(), 0);
      const { run } = bridge.getState();
      assert.equal(run.steps[id], 'pass');
      const saved = savedImage(id);
      assert.deepEqual(pixel(saved, left - 55, middleY), background, 'the open dialog must belong to this run');
      for (const [x, y] of [[left + 1, middleY], [left + box.width - 2, middleY],
        [middleX, top + 1], [middleX, top + box.height - 2]]) {
        assert.deepEqual(pixel(saved, x, y), [59, 130, 246], 'all four button edges must be visible on the dialog layer');
      }
    });
  }
});
