import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { PlaywrightCdpAdapter } from '../../src/cdp/adapter.ts';
import { EditContextVisualOwnerChrome } from './independent-editcontext-visual-owner-owned-chrome.mjs';
import { nativeVisualObservation, visualOwnerFixture } from './independent-editcontext-visual-owner-fixture.mjs';

const chrome = new EditContextVisualOwnerChrome();
const adapter = new PlaywrightCdpAdapter();

function discovered(nodes, expectedName) {
  const matches = nodes.filter(node => node.name === expectedName);
  assert.equal(matches.length, 1, `Expected one "${expectedName}" in ${JSON.stringify(nodes)}`);
  const node = matches[0];
  assert.equal(node.role, 'textbox');
  return { node, locator: { role: node.role, name: node.name } };
}

// Start with the node at the browser's real textbox position. Query and fill use only its reported identity.
async function fillObservedTextbox(name, textboxRect, value) {
  const nodes = await adapter.snapshot();
  const candidates = nodes.filter(node => node.role === 'textbox' && node.name === name);
  const textbox = candidates.find(node => isDeepStrictEqual(node.rect, textboxRect));
  assert.ok(textbox, 'the text field must have its own discoverable identity');
  const locator = { role: textbox.role, name: textbox.name };
  const query = await adapter.query(locator);
  await adapter.fill(locator, value);
  return { nodes, textboxRects: candidates.map(node => node.rect), queryRect: query.rect };
}

describe('discovering user input on the selected page', () => {
  before(async () => {
    await chrome.start();
    await adapter.connect({ port: chrome.port });
    adapter.selectTarget(await chrome.nativeTargetId());
  });
  after(async () => {
    try { await adapter.disconnect(); } finally { await chrome.stop(); }
  });

  it('discovers an input inside an open shadow root', async () => {
    await chrome.page.setContent(`<section id="booking"></section>
      <script>document.querySelector('section').attachShadow({mode:'open'}).innerHTML =
      '<input role="textbox" aria-label="Booking reference">';</script>`);
    const expected = await chrome.page.getByRole('textbox', { name: 'Booking reference', exact: true }).boundingBox();
    assert.ok(expected && expected.width > 0);
    const { node, locator } = discovered(await adapter.snapshot(), 'Booking reference');
    assert.equal(node.visible, true);
    assert.deepEqual(node.rect, expected);
    const queried = await adapter.query(locator);
    assert.deepEqual(queried.rect, expected);
  });

  const names = [
    { method: 'two associated labels', labels: '<label for="destination">Warehouse</label><label for="destination">Destination</label>', attributes: '' },
    { method: 'two aria-labelledby references', labels: '<span id="noun">Warehouse</span><span id="qualifier">Destination</span>', attributes: 'aria-labelledby="noun qualifier" aria-label="Temporary name"' },
  ];
  for (const { method, labels, attributes } of names) it(`uses ${method} to change exactly one field`, async () => {
    await chrome.page.setContent(`<form id="shipment">
      <label for="source">Warehouse</label><input id="source" name="source" value="Harbor">
      ${labels}<input id="destination" name="destination" value="Uptown" ${attributes}>
      <output id="receipt"></output></form>
      <script>document.querySelector('form').oninput = event => {
        const data = new FormData(event.currentTarget);
        document.querySelector('output').append(event.target.name + ': ' + data.get('source') + ' → ' + data.get('destination') + '\\n');
      };</script>`);
    const name = 'Warehouse Destination';
    const target = chrome.page.getByRole('textbox', { name, exact: true });
    assert.equal(await target.count(), 1);
    const expected = await target.boundingBox();
    assert.ok(expected && expected.width > 0);
    const { node, locator } = discovered(await adapter.snapshot(), name);
    assert.equal(node.visible, true);
    assert.deepEqual(node.rect, expected);
    const query = await adapter.query(locator);
    assert.equal(query.name, name);
    assert.deepEqual(query.rect, expected);
    await adapter.fill(locator, 'North depot');
    assert.deepEqual(await chrome.page.locator('input').evaluateAll(inputs => inputs.map(input => input.value)),
      ['Harbor', 'North depot']);
    assert.equal(await chrome.page.locator('output').textContent(), 'destination: Harbor → North depot\n');
  });

  it('queries and fills the same textbox when a file chooser shares its name', async () => {
    await chrome.page.setContent(`<form>
      <input type="file" name="attachment" aria-label="Item reference">
      <input type="text" name="reference" aria-label="Item reference" value="Draft">
      <output></output></form>`);
    const fileInput = chrome.page.locator('input[type=file]');
    await fileInput.setInputFiles({ name: 'receipt.txt', mimeType: 'text/plain', buffer: Buffer.from('Original receipt') });
    await chrome.page.evaluate(() => {
      document.querySelector('form').oninput = event => {
        document.querySelector('output').append(event.target.name + '\n');
      };
    });

    const name = 'Item reference';
    const textbox = chrome.page.getByRole('textbox', { name, exact: true });
    assert.equal(await textbox.count(), 1);
    assert.equal(await textbox.getAttribute('name'), 'reference');
    const textboxRect = await textbox.boundingBox();
    const fileRect = await fileInput.boundingBox();
    assert.ok(textboxRect && fileRect && !isDeepStrictEqual(textboxRect, fileRect));

    const { nodes, textboxRects, queryRect } = await fillObservedTextbox(name, textboxRect, 'Item 42');
    const fileNode = nodes.find(node => isDeepStrictEqual(node.rect, fileRect));
    assert.ok(fileNode, 'the file chooser must remain discoverable');

    const form = await chrome.page.locator('form').evaluate(async element => {
      const data = new FormData(element);
      const file = data.get('attachment');
      return { text: data.get('reference'), file: file.name, contents: await file.text(), events: element.querySelector('output').textContent };
    });
    assert.deepEqual({ fileIsTextbox: fileNode.role === 'textbox', textboxRects, queryRect, form }, {
      fileIsTextbox: false, textboxRects: [textboxRect], queryRect: textboxRect,
      form: { text: 'Item 42', file: 'receipt.txt', contents: 'Original receipt', events: 'reference\n' },
    });
  });

  it('keeps an unnamed textbox distinct from its genuinely labelled neighbour', async () => {
    await chrome.page.setContent(`<form>
      <input name="Reference" value="Keep">
      <label for="tracking">Reference</label><input id="tracking" name="tracking" value="Draft">
      <output></output></form>
      <script>document.querySelector('form').oninput = event => {
        document.querySelector('output').append(event.target.name + '\\n');
      };</script>`);
    const parameter = chrome.page.getByRole('textbox', { name: '', exact: true });
    assert.equal(await parameter.count(), 1);
    assert.equal(await parameter.getAttribute('name'), 'Reference');
    const textbox = chrome.page.getByRole('textbox', { name: 'Reference', exact: true });
    assert.equal(await textbox.count(), 1);
    assert.equal(await textbox.getAttribute('id'), 'tracking');
    const textboxRect = await textbox.boundingBox();
    assert.ok(textboxRect && textboxRect.width > 0);

    const { textboxRects, queryRect } = await fillObservedTextbox('Reference', textboxRect, 'B-204');
    const form = await chrome.page.locator('form').evaluate(element => {
      const data = new FormData(element);
      return { parameter: data.get('Reference'), tracking: data.get('tracking'), events: element.querySelector('output').textContent };
    });
    assert.deepEqual({ textboxRects, queryRect, form }, {
      textboxRects: [textboxRect], queryRect: textboxRect,
      form: { parameter: 'Keep', tracking: 'B-204', events: 'tracking\n' },
    });
  });

  it('discovers the visible editing area for its zero-width native EditContext', async () => {
    await chrome.page.setContent(visualOwnerFixture());
    const original = await nativeVisualObservation(chrome.page);
    const host = original.hosts[0];
    assert.equal(original.nativeConstructor, true);
    assert.equal(host.nativeInstance, true);
    assert.equal(host.hostRect.width, 0);
    assert.ok(host.ownerContains && host.sameRoot && host.ownerRect.width > 0);
    const { node, locator } = discovered(await adapter.snapshot(), host.name);
    assert.equal(node.visible, true);
    assert.deepEqual(node.rect, host.ownerRect);
    const query = await adapter.query(locator);
    assert.equal(query.visible, true);
    assert.deepEqual(query.rect, host.ownerRect);
    assert.deepEqual(await nativeVisualObservation(chrome.page), original);
  });

  it('keeps an ordinary zero-width node invisible in the same editing area', async () => {
    await chrome.page.setContent(visualOwnerFixture({ noEC: true }));
    const original = await nativeVisualObservation(chrome.page);
    const host = original.hosts[0];
    assert.equal(host.nativeInstance, false);
    assert.equal(host.hostRect.width, 0);
    assert.ok(host.ownerRect.width > 0);
    const { node, locator } = discovered(await adapter.snapshot(), host.name);
    assert.equal(node.visible, false);
    assert.equal(node.rect?.width, 0);
    const query = await adapter.query(locator);
    assert.equal(query.visible, false);
    assert.equal(query.rect.width, 0);
    assert.deepEqual(await nativeVisualObservation(chrome.page), original);
  });
});
