// @vitest-environment jsdom
// snapshot 在收集可交互节点时顺带填 rect（getBoundingClientRect），不升 schema。

import { describe, it, expect, beforeEach } from 'vitest';
import { SNAPSHOT_COLLECT } from '../src/cdp/webview-session';

describe('snapshot 节点带 rect', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  it('收集脚本给每个节点填 x/y/width/height，旧字段仍在', () => {
    const btn = document.createElement('button');
    btn.getBoundingClientRect = () => ({
      x: 4, y: 8, width: 40, height: 16, left: 4, top: 8, right: 44, bottom: 24, toJSON() { return {}; },
    }) as DOMRect;
    btn.setAttribute('aria-label', 'Approve order');
    btn.textContent = 'Go';
    document.body.appendChild(btn);
    const nodes = new Function(`return ${SNAPSHOT_COLLECT}`)() as Array<{
      name?: string; tag?: string; text?: string; rect?: { x: number; y: number; width: number; height: number };
    }>;
    expect(nodes).toHaveLength(1);
    expect(nodes[0]).toMatchObject({
      name: 'Approve order', tag: 'button', text: 'Go',
      rect: { x: 4, y: 8, width: 40, height: 16 },
    });
  });

  it('快照能按组合标签识别嵌套开放 ShadowRoot 中的原生表单输入', () => {
    const formHost = document.body.appendChild(document.createElement('section'));
    const formRoot = formHost.attachShadow({ mode: 'open' });
    const fieldHost = formRoot.appendChild(document.createElement('div'));
    fieldHost.attachShadow({ mode: 'open' }).innerHTML = `
      <span id="qualifier">Destination</span><span id="subject">Warehouse</span>
      <input name="destination" aria-label="Temporary name" aria-labelledby="subject qualifier">
    `;

    const nodes = new Function(`return ${SNAPSHOT_COLLECT}`)() as Array<{ tag?: string }>;
    expect(nodes.filter(node => node.tag === 'input')).toEqual([
      expect.objectContaining({ role: 'textbox', name: 'Warehouse Destination' }),
    ]);
  });
});

describe('snapshot text preview', () => {
  const prefix = 'z'.repeat(199);
  const fitsWithEmoji = 'z'.repeat(198) + '😀';

  it.each([
    ['retains short text', 'Ready 😀', 'Ready 😀'],
    ['retains exactly 200 ASCII units', prefix + 'x', prefix + 'x'],
    ['keeps the existing ASCII preview limit', prefix + 'xy', prefix + 'x'],
    ['retains a complete emoji ending at the limit', fitsWithEmoji + 'more', fitsWithEmoji],
    ['ends before an emoji spanning the limit', prefix + '😀SEA', prefix],
  ])('%s', (_case, input, expected) => {
    const card = document.createElement('div');
    card.onclick = () => {};
    card.textContent = input;
    document.body.replaceChildren(card);

    const nodes = new Function(`return ${SNAPSHOT_COLLECT}`)() as Array<{ text: string }>;
    expect(nodes.map(node => node.text)).toEqual([expected]);
  });
});
