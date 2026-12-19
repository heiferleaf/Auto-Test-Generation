import { expect, it, onTestFinished } from 'vitest';
import { cssCandidatesSource } from '../src/cdp/dom-query';
import { nativeClickSubjectSource } from '../src/cdp/native-click';
import { independentDom } from './helpers/independent-dom';

function createDesk() {
  const { window } = independentDom('<main><desk-panel></desk-panel></main>') as { window: Window & typeof globalThis };
  onTestFinished(() => window.close());
  const panel = window.document.querySelector('desk-panel')!.attachShadow({ mode: 'open' });
  const candidates = window.eval('(' + cssCandidatesSource(true) + ')') as (selector: string) => Element[];
  const subject = (css: string) => window.eval(nativeClickSubjectSource({
    css, role: 'button', name: 'Open Cobalt', textExact: true,
  }, 'return el;'));
  return { window, panel, candidates, subject };
}

const card = '<div class="card archive"><button id="open" aria-label="Open Cobalt">Cobalt</button></div>';

it.each(['.archive .card > #open', '.card .card > #open'])('does not reuse the card itself as its own ancestor for %s', css => {
  const { window, panel, candidates, subject } = createDesk();
  panel.innerHTML = card;
  expect(window.document.querySelector('.archive')).toBeNull();
  expect(panel.querySelector(css)).toBeNull();
  expect.soft(candidates(css)).toHaveLength(0);
  expect(() => subject(css)).toThrow();
});

it.each(['.archive .card > #open', '.archive   .card>#open', '.archive\t.card > #open'])(
  'matches a genuine outer ancestor across an open host for %j', css => {
    const { window, panel, candidates, subject } = createDesk();
    window.document.querySelector('main')!.className = 'archive';
    panel.innerHTML = '<div class="card"><button id="open" aria-label="Open Cobalt">Cobalt</button></div>';
    const button = panel.querySelector('button')!;
    expect(candidates(css)).toEqual([button]);
    expect(subject(css)).toBe(button);
  },
);

it('crosses two open hosts without skipping the middle scope or conflating adjacent ancestors', () => {
  const { window, panel, candidates, subject } = createDesk();
  window.document.querySelector('main')!.className = 'archive';
  panel.innerHTML = '<section class="collection"><record-view></record-view></section>';
  const inner = panel.querySelector('record-view')!.attachShadow({ mode: 'open' });
  inner.innerHTML = card;
  const button = inner.querySelector('button')!;
  const css = '.archive .collection  .card > #open';
  expect(candidates(css)).toEqual([button]);
  expect(subject(css)).toBe(button);
  expect(candidates('.collection .archive .card > #open')).toHaveLength(0);
});

function countProbes(depth: number, nestedHosts: boolean) {
  const { window, panel, candidates } = createDesk();
  let parent: Element | ShadowRoot = panel;
  for (let i = 0; i < depth; i++) {
    const item = window.document.createElement('div');
    item.className = 'item';
    parent.appendChild(item);
    parent = nestedHosts ? item.attachShadow({ mode: 'open' }) : item;
  }
  // Count ancestor traversal, including transitions between component roots. A search using
  // precomputed sets can walk the same chain repeatedly without calling Element.matches.
  const prototype = window.Element.prototype;
  const parentElement = Object.getOwnPropertyDescriptor(window.Node.prototype, 'parentElement')!.get!;
  const getRootNode = prototype.getRootNode;
  let probes = 0;
  Object.defineProperty(prototype, 'parentElement', {
    configurable: true,
    get() {
      probes++;
      return parentElement.call(this);
    },
  });
  prototype.getRootNode = function (options) {
    probes++;
    return getRootNode.call(this, options);
  };
  expect(candidates('.missing .item')).toHaveLength(0);
  return probes;
}

it.each([false, true])('avoids rechecking every shared ancestor as nesting doubles (nested hosts: %s)', nestedHosts => {
  const small = countProbes(32, nestedHosts);
  const large = countProbes(64, nestedHosts);
  expect(large, '32 levels: ' + small + ', 64 levels: ' + large).toBeLessThanOrEqual(3 * small + 8);
});
