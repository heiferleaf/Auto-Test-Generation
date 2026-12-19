import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { after, before, it } from 'node:test';
import { PNG } from 'pngjs';
import WebSocket from 'ws';
import { attachKernelBridge } from '../../src/ui/bridge-server.ts';
import { WsKernel } from '../../src/ui/ws-kernel.ts';
import { EditContextVisualOwnerChrome } from './independent-editcontext-visual-owner-owned-chrome.mjs';

const chrome = new EditContextVisualOwnerChrome();
const server = createServer();
let bridge, kernel, target;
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

before(async () => {
  await chrome.start();
  bridge = attachKernelBridge(server, chrome.port);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  kernel = new WsKernel(`ws://127.0.0.1:${server.address().port}/kernel-ws`, { createSocket: url => new WebSocket(url) });
  await kernel.connect({ port: chrome.port });
  target = await chrome.nativeTargetId();
});
after(async () => {
  try {
    kernel?.close();
    await bridge?.close();
    if (server.listening) await new Promise(resolve => server.close(resolve));
  } finally { await chrome.stop(); }
});

it('captures the original Close button and the subsequent receipt on different pages', async () => {
  await chrome.page.setContent(`<style>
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
  assert.deepEqual(await chrome.page.evaluate(() => [window.closedDetails, window.otherClicks]), [1, 0]);
  const receipt = savedImage('verify-receipt');
  assert.deepEqual(pixel(receipt, 8, 8), [192, 224, 208], 'the condition observes the receipt page');
  assert.deepEqual(pixel(receipt, 261, 80), [59, 130, 246], 'the condition outlines the receipt');
  const click = savedImage('close-details');
  assert.deepEqual(pixel(click, 8, 8), [237, 224, 192], 'the click must show the original details page');
  assert.deepEqual(pixel(click, 41, 80), [59, 130, 246], 'the outline belongs to the original Close button');
  assert.deepEqual(pixel(click, 501, 80), [237, 224, 192], 'the later same-name button must not receive the outline');
});

// Existing click replay prefers CSS. An optional image must identify the actual recipient even if other fields disagree.
for (const locator of [{ css: '.choose', testId: 'second' }, { css: '[data-testid="first"]', xpath: '//*[@data-testid="second"]' }]) {
  it(`preserves the click recipient when locator fields disagree: ${JSON.stringify(locator)}`, async () => {
    await chrome.page.setContent(`<style>
      button { position:absolute; top:60px; width:120px; height:40px; background:white; border:0 }
    </style><button class="choose" data-testid="first" style="left:40px">First</button>
      <button class="choose" data-testid="second" style="left:280px">Second</button><output></output>
      <script>document.body.onclick = event => document.querySelector('output').append(event.target.dataset.testid + '\\n');</script>`);
    const choice = { ...sample, steps: [{ id: 'choose', type: 'click', source: 'agent', target, locator }] };
    assert.equal((await kernel.playback(choice)).ok, true);
    assert.equal(await chrome.page.locator('output').textContent(), 'first\n', 'exactly one click must reach the original CSS recipient');
    if (bridge.getState().script?.shots?.choose) {
      const scene = savedImage('choose');
      assert.deepEqual(pixel(scene, 41, 80), [59, 130, 246], `click scene must outline First: ${JSON.stringify(locator)}`);
      assert.deepEqual(pixel(scene, 281, 80), [255, 255, 255], 'the untouched Second control must stay unmarked');
    }
  });
}

for (const modal of [false, true]) {
  it(`only reports a visible outline around the original Close button in a ${modal ? 'top-layer' : 'nonmodal'} dialog`, async () => {
    await chrome.page.setContent(`<style>
      html { background: #666 } dialog { background: white; padding: 30px }
      button { border: 0; background: white; width: 130px; height: 50px; outline: none }
    </style><dialog><button>Close</button></dialog><output></output>
    <script>document.querySelector('button').onclick = () => {
      document.querySelector('output').append('closed');
      document.querySelector('dialog').close();
    };</script>`);
    await chrome.page.locator('dialog').evaluate((dialog, modal) => modal ? dialog.showModal() : dialog.show(), modal);
    const box = await chrome.page.getByRole('button', { name: 'Close' }).boundingBox();
    assert.ok(box && box.width > 0);
    const step = { id: 'close-dialog', type: 'click', source: 'agent', target, locator: { role: 'button', name: 'Close' } };
    assert.equal((await kernel.playback({ ...sample, steps: [step] })).ok, true);
    assert.equal(await chrome.page.locator('output').textContent(), 'closed');
    assert.equal(await chrome.page.locator('dialog[open]').count(), 0);
    if (!modal || bridge.getState().script?.shots?.[step.id]) {
      const saved = savedImage(step.id);
      const border = pixel(saved, Math.round(box.x) + 1, Math.round(box.y + box.height / 2));
      assert.deepEqual(border, [59, 130, 246], 'the outline must reach the actual PNG on the visible dialog layer');
    }
  });
}
