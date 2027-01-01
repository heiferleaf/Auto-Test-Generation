import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { WebSocket } from 'ws';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { createMcpServer } from '../src/mcp/server';
import { createLiveSession } from '../src/mcp/session';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { SerializedNode, TargetInfo } from '../src/cdp/adapter';
import { SCRIPT_SCHEMA, type Locator, type Script } from '../src/types/step';

const root = fileURLToPath(new URL('../', import.meta.url));

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('discovering detail cards through public MCP', () => {
  const client = new Client({ name: 'discovery-contract', version: '1' });
  let profile: string;
  let context: BrowserContext;
  let page: Page;
  let targetId: string;
  let ownWorkbench = false;
  let workbenchUrl: string;

  async function call<T>(name: string, args: Record<string, unknown> = {}, caller = client): Promise<T> {
    const result = await caller.callTool({ name, arguments: args });
    const block = (result.content as Array<{ type: string; text?: string }>).find(b => b.type === 'text');
    if (result.isError || !block?.text) throw new Error(`${name}: ${block?.text ?? 'missing tool response'}`);
    return JSON.parse(block.text) as T;
  }

  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'detail-card-contract-'));
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true, args: ['--remote-debugging-port=0'],
    });
    page = context.pages()[0];
    await page.setContent('<title>Card catalogue fixture</title>');
    const cdpPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    await client.connect(new StdioClientTransport({
      command: process.execPath, cwd: root, args: ['--import', 'tsx', 'src/mcp/main.ts'],
    }));
    const reservation = createServer();
    await new Promise<void>((resolve, reject) => {
      reservation.once('error', reject).listen(0, '127.0.0.1', resolve);
    });
    const port = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(err => err ? reject(err) : resolve()));
    const workbench = await call<{ url: string; reused: boolean }>('workbench.start', { port, cdpPort });
    ownWorkbench = workbench.reused === false;
    workbenchUrl = workbench.url;
    expect(ownWorkbench).toBe(true);
    expect(Number(new URL(workbench.url).port)).toBe(port);
    await call('app.connect', { port: cdpPort });
    const targets = (await call<TargetInfo[]>('app.list_targets')).filter(t => t.title === 'Card catalogue fixture');
    expect(targets).toHaveLength(1);
    targetId = targets[0].id;
  }, 45_000);

  afterAll(async () => {
    try {
      if (ownWorkbench) await call('workbench.stop');
    } finally {
      try { await client.close(); }
      finally {
        await context?.close();
        if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }, 30_000);

  it('reads each explicitly requested preview during concurrent discovery', async () => {
    const documentName = 'April specimen report.docx';
    const slidesName = 'April specimen briefing.pptx';
    const slides = await context.newPage();
    const session = createLiveSession(root, { workbenchUrl });
    const server = createMcpServer(session);
    const otherClient = new Client({ name: 'preview-discovery', version: '1' });
    const [caller, receiver] = InMemoryTransport.createLinkedPair();
    const snapshot = (id?: string) => call<SerializedNode[]>('page.snapshot', id ? { targetId: id } : {});
    const buttons = (nodes: SerializedNode[]) => nodes.filter(node => node.visible && node.role === 'button').map(node => node.name);
    try {
      await page.setContent(`<title>Card catalogue fixture</title><button>${documentName}</button>`);
      await slides.setContent(`<title>Slides preview fixture</title><button>${slidesName}</button>`);
      const targets = await call<TargetInfo[]>('app.list_targets');
      const preview = targets.filter(info => info.title === 'Slides preview fixture');
      expect(preview).toHaveLength(1);
      const slidesId = preview[0].id;
      expect(slidesId).not.toBe(targetId);

      expect(buttons(await snapshot(slidesId))).toEqual([slidesName]);
      expect(buttons(await snapshot())).toEqual([slidesName]);
      await expect(snapshot('missing-preview-' + randomUUID())).rejects.toThrow();
      await server.connect(receiver);
      await otherClient.connect(caller);
      // Let another public client finish while the first one's real WS reply is in transit.
      // An atomic read has already captured the requested renderer by that point.
      let slideRead: Promise<SerializedNode[]> | undefined;
      const wireCall = RpcClient.prototype.call;
      const delivery = vi.spyOn(RpcClient.prototype, 'call').mockImplementation(async function<T>(
        this: RpcClient, method: string, args?: unknown[], timeout?: number,
      ): Promise<T> {
        const result = await wireCall.call(this, method, args, timeout);
        if (method !== 'refreshTargets') await (slideRead ??= snapshot(slidesId));
        return result as T;
      });
      try {
        const documentSnapshot = await call<SerializedNode[]>('page.snapshot', { targetId }, otherClient);
        const slideSnapshot = await (slideRead ?? snapshot(slidesId));
        expect.soft(buttons(documentSnapshot)).toEqual([documentName]);
        expect(buttons(slideSnapshot)).toEqual([slidesName]);
      } finally { delivery.mockRestore(); }
    } finally {
      try { await otherClient.close(); await server.close(); }
      finally { await session.dispose(); await slides.close(); }
    }
  });

  async function replayClick(locator: Locator) {
    const script: Script = {
      schema: SCRIPT_SCHEMA, app: { name: 'Catalogue' },
      steps: [{ id: 'open-selected', type: 'click', source: 'agent', target: targetId, locator }],
    };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    expect(await call('actions.execute_steps', { script })).toMatchObject({ ok: true });
  }

  it.each([
    { covered: false, role: false, hover: false }, { covered: true, role: false, hover: false },
    { covered: false, role: true, hover: false }, { covered: true, role: true, hover: false },
    { covered: false, role: false, hover: true }, { covered: true, role: false, hover: true },
    { covered: false, role: true, hover: true }, { covered: true, role: true, hover: true },
  ])('opens the requested file row without pressing its independent Delete button (covered=$covered, role=$role, hover=$hover)', async ({ covered, role, hover }) => {
    const file = 'April acceptance report.docx';
    await page.mouse.move(500, 400);
    await page.setContent(`<title>Card catalogue fixture</title><style>
      [data-testid] { position:relative; width:250px; height:70px; }
      button { position:absolute; ${covered ? 'inset:0;width:100%;height:100%' : 'left:25%;top:20%;width:50%;height:60%'} }
      </style><main><div ${role ? 'role="button"' : ''} data-testid="april-report">${file}<button ${hover ? 'hidden' : ''}>删除</button></div>
      <div data-testid="march-report">March report.docx<button>删除</button></div></main><aside></aside><output></output>`);
    const box = await page.evaluate(hover => {
      const list = document.querySelector('main')!;
      const row = list.querySelector<HTMLElement>('[data-testid]')!;
      const button = row.querySelector('button')!;
      if (hover) {
        row.addEventListener('mouseenter', () => { button.hidden = false; });
        row.addEventListener('mouseleave', () => { button.hidden = true; });
      }
      list.addEventListener('pointerdown', record);
      list.addEventListener('click', record);
      function record(event: Event) {
        if (!event.isTrusted || !(event.target instanceof Element)) return;
        const fileRow = event.target.closest<HTMLElement>('[data-testid]');
        if (!fileRow) return;
        const action = event.target.closest('button') ? 'delete' : 'open';
        document.querySelector('output')!.append(`${event.type} ${action} ${fileRow.dataset.testid}\n`);
        if (event.type === 'click') {
          if (action === 'delete') fileRow.remove();
          else document.querySelector('aside')!.textContent = fileRow.firstChild?.textContent ?? '';
        }
      }
      const rect = row.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }, hover);
    const geometry = () => page.evaluate(rect => {
      const button = document.querySelector('[data-testid="april-report"] button')!;
      const hitsDelete = (x: number, y: number) => document.elementFromPoint(x, y) === button;
      return [hitsDelete(rect.x + rect.width / 2, rect.y + rect.height / 2), hitsDelete(rect.x + 4, rect.y + 4)];
    }, box);
    if (hover) {
      expect(await geometry()).toEqual([false, false]);
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    }
    expect(await geometry()).toEqual([true, covered]);
    await page.mouse.move(500, 400);
    if (hover) expect(await geometry()).toEqual([false, false]);
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: 'File catalogue' }, steps: [
      { id: 'open-april-report', type: 'click', source: 'agent', target: targetId, locator: { testId: 'april-report' } },
    ] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const result = await call<{ ok: boolean; failedStepId?: string }>('actions.execute_steps', { script });
    expect.soft(await page.locator('output').textContent()).toBe(covered ? '' : 'pointerdown open april-report\nclick open april-report\n');
    expect.soft(await page.locator('[data-testid]').count()).toBe(2);
    expect.soft(await page.locator('aside').textContent()).toBe(covered ? '' : file);
    expect(result).toMatchObject(covered ? { ok: false, failedStepId: 'open-april-report' } : { ok: true });
  }, 30_000);

  it.each([
    { tag: 'a', mode: 'insert-on-hover', covered: false }, { tag: 'a', mode: 'insert-on-hover', covered: true },
    { tag: 'button', mode: 'insert-on-hover', covered: false }, { tag: 'button', mode: 'insert-on-hover', covered: true },
    { tag: 'div', mode: 'disable-on-hover', covered: false },
    { tag: 'div', mode: 'delegated-delete', covered: false }, { tag: 'div', mode: 'delegated-delete', covered: true },
    { tag: 'div', mode: 'click-file-caption', covered: false },
  ])('preserves the selected file action on $tag with $mode (covered=$covered)', async ({ tag, mode, covered }) => {
    await page.mouse.move(500, 400);
    await page.setContent(`<style>main > * {display:block;position:relative;width:200px;height:60px;}
      [data-testid=delete-file] {position:absolute; ${covered ? 'inset:0' : 'inset:15% 25%'} }</style>
      <main><${tag} data-testid="file" ${tag === 'a' ? 'href="#contract"' : ''}>April contract</${tag}></main><output></output><aside></aside>`);
    await page.evaluate(mode => {
      const main = document.querySelector('main')!;
      const file = main.firstElementChild as HTMLElement;
      function addDelete() {
        const child = document.createElement('span');
        child.dataset.testid = 'delete-file';
        if (mode === 'insert-on-hover') child.setAttribute('role', 'button');
        child.textContent = '删除';
        file.append(child);
      }
      if (mode === 'insert-on-hover') file.addEventListener('mouseenter', addDelete, { once: true });
      if (mode === 'disable-on-hover') file.addEventListener('mouseenter', () => file.setAttribute('aria-disabled', 'true'), { once: true });
      if (mode === 'delegated-delete' || mode === 'click-file-caption') {
        const caption = document.createElement('span');
        caption.dataset.testid = 'file-caption';
        caption.textContent = file.textContent;
        file.replaceChildren(caption);
        if (mode === 'delegated-delete') addDelete();
      }
      function act(event: Event) {
        if (!event.isTrusted || !(event.target instanceof Element)) return;
        const deleted = !!event.target.closest('[data-testid="delete-file"]');
        document.querySelector('output')!.append(event.type + (deleted ? ' delete\n' : ' open\n'));
        if (event.type !== 'click') return;
        event.preventDefault();
        if (deleted) file.remove();
        else document.querySelector('aside')!.textContent = 'April contract';
      }
      main.addEventListener('pointerdown', act);
      main.addEventListener('click', act);
    }, mode);
    expect(await page.locator('[data-testid=file]').evaluate(el => ({
      childCount: el.childElementCount, disabled: el.getAttribute('aria-disabled'),
    }))).toEqual({ childCount: mode === 'delegated-delete' ? 2 : mode === 'click-file-caption' ? 1 : 0, disabled: null });
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: 'File catalogue' }, steps: [
      { id: 'open-contract', type: 'click', source: 'agent', target: targetId,
        locator: { testId: mode === 'click-file-caption' ? 'file-caption' : 'file' } },
    ] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const result = await call('actions.execute_steps', { script });
    const blocked = covered || mode === 'disable-on-hover';
    expect.soft(await page.locator('output').textContent()).toBe(blocked ? '' : 'pointerdown open\nclick open\n');
    expect.soft(await page.locator('[data-testid=file]').count()).toBe(1);
    expect.soft(await page.locator('aside').textContent()).toBe(blocked ? '' : 'April contract');
    expect(result).toMatchObject(blocked ? { ok: false, failedStepId: 'open-contract' } : { ok: true });
  }, 30_000);

  it.each(['second pointer move', 'recycled record'])('keeps the intended file when hover changes a row on %s', async mode => {
    await page.mouse.move(500, 400);
    await page.setContent('<style>article{position:relative;width:200px;height:60px}button{position:absolute;inset:0;width:100%;height:100%}</style>' +
      '<main><article data-testid="april">April.docx</article><article data-testid="may">May.docx</article></main><output></output><aside></aside>');
    await page.evaluate(mode => {
      const main = document.querySelector('main')!;
      const [first, second] = main.querySelectorAll('article');
      let moves = 0;
      first.addEventListener('pointermove', () => {
        main.dataset.moves = String(++moves);
        if (mode === 'second pointer move' && moves === 2) {
          first.insertAdjacentHTML('beforeend', '<button>Delete</button>');
        }
        if (mode === 'recycled record' && moves === 1) {
          first.dataset.testid = 'may'; first.textContent = 'May.docx';
          second.dataset.testid = 'april'; second.textContent = 'April.docx';
        }
      });
      function record(event: Event) {
        if (!event.isTrusted || !(event.target instanceof HTMLElement)) return;
        const row = event.target.closest('article');
        if (!row) return;
        const action = event.target.closest('button') ? 'delete' : 'open';
        document.querySelector('output')!.append([event.type, action, row.dataset.testid].join(' ') + '\n');
        if (event.type === 'click') {
          if (action === 'delete') row.remove();
          else document.querySelector('aside')!.textContent = row.textContent;
        }
      }
      main.addEventListener('pointerdown', record);
      main.addEventListener('click', record);
    }, mode);
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: 'File catalogue' }, steps: [
      { id: 'open-april', source: 'agent', type: 'click', target: targetId, locator: { testId: 'april' } },
    ] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const result = await call('actions.execute_steps', { script });
    const recycled = mode === 'recycled record';
    expect.soft(await page.locator('main').getAttribute('data-moves')).toBe('1');
    expect.soft(await page.locator('article').allTextContents()).toEqual(recycled ? ['May.docx', 'April.docx'] : ['April.docx', 'May.docx']);
    expect.soft(await page.locator('output').textContent()).toBe(recycled ? '' : 'pointerdown open april\nclick open april\n');
    expect.soft(await page.locator('aside').textContent()).toBe(recycled ? '' : 'April.docx');
    expect(result).toMatchObject(recycled ? { ok: false, failedStepId: 'open-april' } : { ok: true });
  }, 30_000);

  // Unique titles are fixture oracles. The replay locator must come exclusively from snapshot data.
  const mount = async (focusable: boolean, shadow: boolean) => {
    const title = `Folio ${randomUUID().slice(0, 8)}`;
    await page.setContent('<title>Card catalogue fixture</title><main></main><output></output><div>Catalogue notes</div>');
    await page.evaluate(({ title, focusable, shadow }) => {
      const host = document.querySelector('main')!;
      const container = shadow ? host.attachShadow({ mode: 'open' }) : host;
      const card = document.createElement('div');
      if (focusable) card.tabIndex = 0;
      const heading = document.createElement('h3');
      heading.textContent = title;
      const pin = document.createElement('button');
      pin.textContent = 'Pin';
      pin.onclick = event => {
        event.stopPropagation();
        document.querySelector('output')!.append('pinned\n');
      };
      card.append(heading, pin);
      container.append(card);
      if (focusable) card.setAttribute('onclick', "document.querySelector('output').append(this.querySelector('h3').textContent + '\\n')");
      else card.onclick = () => document.querySelector('output')!.append(heading.textContent + '\n');
    }, { title, focusable, shadow });
    return title;
  };

  it.each([
    { focusable: false, shadow: false },
    { focusable: true, shadow: true },
  ])('discovers and opens one card exactly once (tabindex=$focusable, open shadow=$shadow)', async ({ focusable, shadow }) => {
    const title = await mount(focusable, shadow);
    const nodes = await call<SerializedNode[]>('page.snapshot', { targetId });
    expect(await page.locator('output').textContent()).toBe('');
    const buttons = nodes.filter(n => n.visible && n.role === 'button');
    expect(buttons.map(n => n.name)).toEqual(['Pin']);
    const cards = nodes.filter(n => n.visible && n.tag === 'div');
    expect(cards, JSON.stringify(nodes)).toHaveLength(1);
    const card = cards[0];
    const pinName = buttons[0].name!;
    // A snapshot may include the nested action in the card's own visible text, separated by whitespace or adjoining it.
    const label = (card.text || card.name || '').trim();
    const observedTitle = label.endsWith(pinName) ? label.slice(0, -pinName.length).trim() : label;
    expect(observedTitle).toBe(title);
    await replayClick({ text: observedTitle, textExact: true });
    expect(await page.locator('output').textContent()).toBe(`${title}\n`);
  }, 30_000);

  it('retains the independent native action in an open shadow root', async () => {
    await mount(true, true);
    const nodes = await call<SerializedNode[]>('page.snapshot', { targetId });
    const pins = nodes.filter(n => n.visible && n.tag === 'button');
    expect(pins).toHaveLength(1);
    const pin = pins[0];
    expect(pin).toMatchObject({ role: 'button', name: 'Pin' });
    await replayClick({ role: pin.role, name: pin.name });
    expect(await page.locator('output').textContent()).toBe('pinned\n');
  }, 30_000);

  it.each([
    { hit: 'card', shadow: false, selector: 'article:last-of-type', expected: 'Opened Cobalt' },
    { hit: 'decoration', shadow: false, selector: 'article:last-of-type i', expected: 'Opened Cobalt' },
    { hit: 'button', shadow: false, selector: 'article:last-of-type button', expected: 'Pinned Cobalt' },
    { hit: 'static note', shadow: false, selector: 'p', expected: '' },
    { hit: 'component decoration', shadow: 'shared', selector: 'article:last-of-type catalogue-mark', expected: 'Opened Cobalt' },
    { hit: 'decoration in the second shadow root', shadow: 'separate', selector: 'section:nth-of-type(2) catalogue-mark', expected: 'Opened Cobalt' },
  ])('records a click on $hit and reproduces its catalogue effect from exported steps', async ({ selector, expected, shadow }) => {
    // Navigate to give each recording its own document and event listeners.
    await page.goto('data:text/html,' + encodeURIComponent(`<title>Card catalogue fixture</title><main><style>
      article { padding: 12px; width: 280px; } i, catalogue-mark { display: inline-block; width: 12px; height: 12px; }
      </style>${['Amber', 'Cobalt'].map(name =>
        `<article><i></i><catalogue-mark></catalogue-mark><span>${name}</span> <button>Pin ${name}</button></article>`).join('')}</main>
      <p>Catalogue notes</p><output></output>`));
    await page.evaluate(shadow => {
      customElements.define('catalogue-mark', class extends HTMLElement {
        override get onclick(): never {
          this.dataset.reads = String(Number(this.dataset.reads ?? 0) + 1);
          throw new Error('The decorative component owns this getter');
        }
      });
      const output = document.querySelector('output')!;
      for (const card of document.querySelectorAll('article')) {
        const name = card.querySelector('span')!.textContent;
        card.onclick = () => output.append(`Opened ${name}\n`);
        card.querySelector('button')!.onclick = event => {
          event.stopPropagation();
          output.append(`Pinned ${name}\n`);
        };
      }
      // A delegated listener may observe every click without making the whole document an action.
      document.body.onclick = () => {};
      if (shadow === 'separate') {
        for (const card of document.querySelectorAll('article')) {
          const host = document.createElement('section');
          card.replaceWith(host);
          const root = host.attachShadow({ mode: 'open' });
          const style = document.querySelector('style')!.cloneNode(true) as HTMLStyleElement;
          style.append('article { position: relative; height: 60px } button { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%) }');
          root.append(style, card);
          card.querySelector('button')!.onpointerdown = () => output.append('Pin pressed\n');
        }
      } else if (shadow === 'shared') {
        const host = document.querySelector('main')!;
        host.attachShadow({ mode: 'open' }).append(...Array.from(host.childNodes));
      }
    }, shadow);
    const visible = (await call<SerializedNode[]>('page.snapshot', { targetId })).filter(node => node.visible);
    expect(visible.filter(node => node.tag === 'article').map(node => node.text)).toEqual([
      expect.stringContaining('Amber'), expect.stringContaining('Cobalt'),
    ]);
    expect(visible.filter(node => ['body', 'p', 'i', 'span', 'catalogue-mark'].includes(node.tag ?? ''))).toEqual([]);
    const effects = page.locator('output');
    expect(await effects.textContent()).toBe('');
    if (shadow === 'separate') {
      const centres = await page.locator('article').evaluateAll(cards => cards.map(card => {
        const rect = card.getBoundingClientRect();
        return (card.getRootNode() as ShadowRoot).elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)?.tagName;
      }));
      expect(centres).toEqual(['BUTTON', 'BUTTON']);
    }
    await call('record.start');
    try {
      // Use the corner so the card case hits its own padding, outside the inline controls.
      await page.locator(selector).click({ position: { x: 3, y: 3 } });
    } finally { await call('record.stop'); }
    const expectedLog = expected && `${expected}\n`;
    expect(await effects.textContent()).toBe(expectedLog);
    expect(await page.locator('catalogue-mark[data-reads]').count(), 'component getter accesses').toBe(0);
    const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
    expect(steps.map(step => step.type)).toEqual(expected ? ['click'] : []);
    if (!expected) return;
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: 'Catalogue' }, steps };
    const { json } = await call<{ json: string }>('script.export', { script });
    // Only the output log changes on this fixture. Clear it to replay from the same state.
    await effects.evaluate(el => el.replaceChildren());
    expect(await call('script.open', { script: json })).toMatchObject({ opened: true });
    expect(await call('actions.execute_steps', { script: json })).toMatchObject({ ok: true });
    expect(await effects.textContent()).toBe(expectedLog);
  }, 30_000);

  it('distinguishes native actions from delegation roots and focusable reading surfaces', async () => {
    await page.setContent(`<button onclick="this.disabled = true">Previous</button>
      <div tabindex="0"><span style="cursor: pointer">Catalogue notes</span></div>
      <button>Continue</button><output></output>`);
    await page.evaluate(() => {
      // Delegation roots observe bubbled events across the page; they do not open individual records.
      document.documentElement.onclick = document.body.onclick = event => {
        if (event.target instanceof HTMLButtonElement) document.querySelector('output')!.append(event.target.textContent);
      };
    });
    const nodes = await call<SerializedNode[]>('page.snapshot', { targetId });
    const visible = nodes.filter(node => node.visible);
    expect(visible.filter(n => ['html', 'body', 'div', 'span'].includes(n.tag ?? ''))).toEqual([]);
    expect(visible.filter(n => n.tag === 'button').map(n => n.name)).toEqual(['Previous', 'Continue']);
    expect(await page.locator('output').textContent()).toBe('');
  }, 30_000);

  it.each([
    { mode: 'returns-function', registered: false }, { mode: 'throws', registered: false },
    { mode: 'throws', registered: true },
  ])('observes the native click slot (registered=$registered) without calling a component getter that $mode', async ({ mode, registered }) => {
    const title = await mount(false, false);
    const tag = `catalogue-note-${mode}-${registered}`;
    await page.evaluate(({ tag, mode, registered }) => {
      customElements.define(tag, class extends HTMLElement {
        override get onclick() {
          const count = Number(this.dataset.reads ?? 0);
          this.dataset.reads = String(count + 1);
          if (mode === 'throws') throw new Error('Component state is not ready');
          return () => {};
        }
      });
      const note = document.createElement(tag);
      note.textContent = registered ? 'Read catalogue note' : 'Static catalogue note';
      if (registered) note.setAttribute('onclick', "document.querySelector('output').append('Note opened')");
      note.dataset.reads = '0';
      document.body.append(note);
    }, { tag, mode, registered });
    let discovered: SerializedNode | undefined;
    try {
      const nodes = await call<SerializedNode[]>('page.snapshot', { targetId });
      const notes = nodes.filter(n => n.tag === tag);
      expect.soft(notes).toHaveLength(registered ? 1 : 0);
      discovered = notes[0];
      expect(nodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ tag: 'div', text: expect.stringContaining(title), visible: true }),
        expect.objectContaining({ role: 'button', name: 'Pin', visible: true }),
      ]));
    } finally {
      expect.soft(await page.locator(tag).getAttribute('data-reads'), 'snapshot getter reads').toBe('0');
    }
    if (registered) {
      expect(discovered?.text).toBe('Read catalogue note');
      await replayClick({ text: discovered!.text, textExact: true });
      expect(await page.locator('output').textContent()).toBe('Note opened');
    }
  }, 30_000);

  // Compare DOM identity at recording time. The saved selector may also encode the button's purpose.
  async function expectRecordedButton(locator: Locator, position: string, name: string) {
    const button = page.locator(position);
    expect(await button.getAttribute('aria-label')).toBe(name);
    expect(locator.css).toBeTruthy();
    expect(await button.evaluate((original, css) => {
      const matches = document.querySelectorAll(css);
      return matches.length === 1 && matches[0] === original;
    }, locator.css!), locator.css).toBe(true);
  }

  it.each(['moved', 'removed', 'moved under a Chinese ID'] as const)(
    'replays the recorded named button after it was %s from its original position',
    async mode => {
      const moved = mode !== 'removed';
      async function mountToolbar(order: string[]) {
        const toolbar = mode === 'moved under a Chinese ID' ? '<nav id="操作栏"></nav>' : '<nav></nav>';
        await page.setContent('<main><input aria-label="查询" value="示例查询">' + toolbar + '</main>' +
          '<dialog>新建定时任务</dialog><output></output>');
        await page.evaluate(labels => {
          const toolbar = document.querySelector('nav')!;
          for (const label of labels) {
            const button = document.createElement('button');
            button.setAttribute('aria-label', label);
            button.textContent = '·';
            button.addEventListener('click', () => {
              document.querySelector('output')!.append(label + '\n');
              if (label === '清除') document.querySelector('input')!.value = '';
              if (label === '新建定时任务') document.querySelector('dialog')!.showModal();
            });
            toolbar.append(button);
          }
        }, order);
      }

      await mountToolbar(['清除', '新建定时任务', '帮助']);
      await call('record.start');
      await page.getByRole('button', { name: '清除', exact: true }).click();
      await call('record.stop');
      expect(await page.locator('output').textContent()).toBe('清除\n');
      expect(await page.getByRole('textbox', { name: '查询' }).inputValue()).toBe('');
      const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
      expect(steps).toHaveLength(1);
      expect(steps[0]).toMatchObject({ type: 'click', source: 'recorded', locator: { name: '清除' } });
      const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '定时任务' }, steps };
      const { json } = await call<{ json: string }>('script.export', { script });
      const original = await call<Script>('script.import', { json });
      expect(original.steps).toEqual(steps);

      const position = mode === 'moved under a Chinese ID' ? '#操作栏 > button:nth-of-type(1)' : 'main > nav > button:nth-of-type(1)';
      await expectRecordedButton(original.steps[0].locator!, position, '清除');
      const scripts = [original];
      if (mode === 'moved under a Chinese ID') {
        await page.locator('#操作栏').evaluate(toolbar => {
          const other = toolbar.cloneNode(true) as HTMLElement;
          other.id = '历史操作栏';
          toolbar.before(other);
        });
        await expectRecordedButton(original.steps[0].locator!, position, '清除');
        scripts.push({ ...original, steps: [
          { ...steps[0], locator: { css: position, role: 'button', name: '清除', textExact: true } },
        ] });
      }
      for (const candidate of scripts) {
        await mountToolbar(moved ? ['新建定时任务', '清除', '帮助'] : ['新建定时任务', '帮助']);
        // The original slot now belongs to a different business action.
        expect(await page.locator(position).getAttribute('aria-label')).toBe('新建定时任务');
        await call('script.open', { script: candidate });
        const result = await call<{ ok: boolean }>('actions.execute_steps', { script: candidate });
        expect.soft(result.ok).toBe(moved);
        expect.soft(await page.locator('output').textContent()).toBe(moved ? '清除\n' : '');
        expect.soft(await page.getByLabel('查询', { exact: true }).inputValue()).toBe(moved ? '' : '示例查询');
        expect(await page.locator('dialog').isVisible()).toBe(false);
      }
    }, 30_000,
  );

  it.each(['moved search', 'missing clear'] as const)(
    'keeps the recorded named button in the original toolbar when its wrapper changes (%s)',
    async scenario => {
      const moves = scenario === 'moved search';
      const action = moves ? '搜索定时任务/记录' : '清除';
      const control = (name: string) => {
        const button = '<button aria-label="' + name + '">·</button>';
        return '<div>' + (moves ? button : '<span>' + button + '</span>') + '</div>';
      };
      async function mount(original: boolean) {
        const buttons = original ? [action, '新建定时任务'] : ['新建定时任务', moves ? action : '帮助'];
        await page.setContent('<main><nav aria-label="定时任务">' + buttons.map(control).join('') +
          '</nav><nav aria-label="历史记录">' + control(action) + '</nav></main>' +
          '<output></output><section hidden>搜索区域</section><dialog>新建定时任务</dialog>');
        await page.evaluate(() => {
          for (const button of document.querySelectorAll('nav button')) {
            button.addEventListener('click', () => {
              const label = button.getAttribute('aria-label');
              const toolbar = button.closest('nav')!.getAttribute('aria-label');
              document.querySelector('output')!.append(toolbar + '/' + label + '\n');
              if (label === '新建定时任务') document.querySelector('dialog')!.showModal();
              else document.querySelector('section')!.hidden = false;
            });
          }
        });
      }

      await mount(true);
      await call('record.start');
      await page.getByRole('navigation', { name: '定时任务' }).getByRole('button', { name: action, exact: true }).click();
      await call('record.stop');
      expect(await page.locator('output').textContent()).toBe('定时任务/' + action + '\n');
      const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
      expect(steps).toHaveLength(1);
      expect(steps[0].locator).toMatchObject({ name: action });
      const position = 'main > nav[aria-label="定时任务"] > div:nth-of-type(1) > ' + (moves ? 'button' : 'span > button');
      await expectRecordedButton(steps[0].locator!, position, action);
      const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '定时任务' }, steps };
      const { json } = await call<{ json: string }>('script.export', { script });
      const imported = await call<Script>('script.import', { json });
      expect(imported.steps).toEqual(steps);

      await mount(false);
      expect(await page.locator(position).getAttribute('aria-label')).toBe('新建定时任务');
      await call('script.open', { script: imported });
      const result = await call<{ ok: boolean }>('actions.execute_steps', { script: imported });
      expect.soft(result.ok).toBe(moves);
      expect.soft(await page.locator('output').textContent()).toBe(moves ? '定时任务/' + action + '\n' : '');
      expect.soft(await page.locator('section').isVisible()).toBe(moves);
      expect(await page.locator('dialog').isVisible()).toBe(false);
    }, 30_000,
  );

  it('exports the activated native tab under its own title inside a named navigation', async () => {
    async function mount() {
      await page.setContent('<nav aria-label="任务导航"><button role="tab" aria-selected="true">新建任务</button>' +
        '<button role="tab" aria-selected="false">定时任务</button></nav><output></output>');
      await page.evaluate(() => {
        for (const tab of document.querySelectorAll('button')) {
          tab.addEventListener('click', () => {
            for (const other of document.querySelectorAll('button')) other.setAttribute('aria-selected', String(other === tab));
            document.querySelector('output')!.append(tab.textContent + '\n');
          });
        }
      });
    }
    await mount();
    await call('record.start');
    await page.getByRole('tab', { name: '定时任务', exact: true }).click();
    await call('record.stop');
    expect(await page.locator('output').textContent()).toBe('定时任务\n');
    const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
    expect(steps).toHaveLength(1);
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '任务导航' }, steps };
    const { json } = await call<{ json: string }>('script.export', { script });
    const imported = await call<Script>('script.import', { json });
    expect.soft(imported.steps[0]).toMatchObject({ type: 'click', locator: { role: 'tab', name: '定时任务' } });
    await mount();
    expect(await page.getByRole('tab', { selected: true }).textContent()).toBe('新建任务');
    await call('script.open', { script: imported });
    expect(await call('actions.execute_steps', { script: imported })).toMatchObject({ ok: true });
    expect(await page.locator('output').textContent()).toBe('定时任务\n');
    expect(await page.getByRole('tab', { selected: true }).textContent()).toBe('定时任务');
  }, 30_000);

  it('records the title of a native button without calling its nested icon matches method', async () => {
    await page.setContent('<button><recorded-title-icon>查看详情</recorded-title-icon></button><output></output>');
    await page.evaluate(() => {
      customElements.define('recorded-title-icon', class extends HTMLElement {
        override matches(_selector: string): boolean {
          this.dataset.matchesCalls = String(1 + Number(this.dataset.matchesCalls ?? 0));
          throw new Error('Component owns this method');
        }
      });
      document.querySelector('button')!.onclick = () => document.querySelector('output')!.append('详情\n');
    });

    const snapshot = await call<SerializedNode[]>('page.snapshot', { targetId }).catch(() => []);
    expect.soft(snapshot).toContainEqual(expect.objectContaining({ tag: 'button', name: '查看详情', visible: true }));
    await call('record.start');
    const bounds = await page.locator('button').boundingBox();
    expect(bounds).not.toBeNull();
    await page.mouse.click(bounds!.x + bounds!.width / 2, bounds!.y + bounds!.height / 2);
    await call('record.stop');
    expect(await page.locator('output').textContent()).toBe('详情\n');
    const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
    expect.soft(await page.locator('recorded-title-icon').getAttribute('data-matches-calls')).toBeNull();
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ type: 'click', locator: { name: '查看详情' } });
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '详情' }, steps };
    const { json } = await call<{ json: string }>('script.export', { script });
    const imported = await call<Script>('script.import', { json });
    await call('script.open', { script: imported });
    expect(await call('actions.execute_steps', { script: imported })).toMatchObject({ ok: true });
    expect(await page.locator('output').textContent()).toBe('详情\n详情\n');
    expect(await page.locator('recorded-title-icon').getAttribute('data-matches-calls')).toBeNull();
  }, 30_000);

  it('replays two recorded clicks when the search button becomes ready after navigation', async () => {
    async function mount(delayMs: number) {
      await page.setContent('<style>#schedule-tools button{position:absolute;top:100px;left:40px;width:120px;height:40px;' +
        'background:white;color:black;border:0}#schedule-tools button[aria-label="搜索"]{left:240px}</style>' +
        '<button id="schedules" role="tab" aria-label="定时任务">定时任务</button>' +
        '<nav id="schedule-tools" hidden><div><button>·</button></div><div><button>·</button></div></nav><output></output>');
      await page.evaluate(delay => {
        const toolbar = document.querySelector('nav')!;
        const [first, second] = toolbar.querySelectorAll('button');
        document.getElementById('schedules')!.onclick = () => {
          first.setAttribute('aria-label', '新建任务');
          second.setAttribute('aria-label', '帮助');
          toolbar.hidden = false;
          setTimeout(() => {
            first.setAttribute('aria-label', '搜索');
            second.setAttribute('aria-label', '新建任务');
          }, delay);
        };
        for (const button of [first, second]) {
          for (const eventType of ['pointerdown', 'click']) {
            button.addEventListener(eventType, () => {
              document.querySelector('output')!.append(eventType + '/' + button.getAttribute('aria-label') + '\n');
              if (eventType === 'click') toolbar.hidden = true;
            });
          }
        }
      }, delayMs);
    }

    await mount(0);
    await call('record.start');
    await page.getByRole('tab', { name: '定时任务' }).click();
    await page.getByRole('button', { name: '搜索', exact: true }).click();
    await call('record.stop');
    const receipt = 'pointerdown/搜索\nclick/搜索\n';
    expect(await page.locator('output').textContent()).toBe(receipt);
    const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
    expect(steps.map(s => s.type)).toEqual(['click', 'click']);
    expect(steps[1].locator).toMatchObject({ name: '搜索' });
    await expectRecordedButton(steps[1].locator!, '#schedule-tools > div:nth-of-type(1) > button', '搜索');
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '定时任务' }, steps };
    const { json } = await call<{ json: string }>('script.export', { script });
    const original = await call<Script>('script.import', { json });
    expect(original.steps).toEqual(steps);

    await mount(650);
    await call('script.open', { script: original });
    const result = await call<{ ok: boolean }>('actions.execute_steps', { script: original });
    expect.soft(await page.locator('output').textContent()).toBe(receipt);
    expect(result.ok).toBe(true);
    // The click hides both buttons. Only an image captured once the search control appeared can show its outline.
    await expectSecondButtonOutlined(steps[1].id);
  }, 30_000);

  // Both fixtures place white buttons at (40, 100) and (240, 100). Check the left edges of the actual step picture.
  async function expectSecondButtonOutlined(stepId: string) {
    const rpc = new RpcClient(httpToKernelWs(workbenchUrl), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    try {
      const state = await rpc.call<{ script: Script }>('session.state');
      const url = state.script.shots?.[stepId];
      expect(url).toMatch(/^data:image\/png;base64,/);
      const png = PNG.sync.read(Buffer.from(url!.split(',')[1], 'base64'));
      const scale = png.width / await page.evaluate(() => innerWidth);
      function outlined(left: number) {
        let blue = 0;
        for (let y = Math.round(105 * scale); y < Math.round(135 * scale); y++) {
          for (let x = Math.round((left - 2) * scale); x < Math.round((left + 3) * scale); x++) {
            const p = (y * png.width + x) * 4;
            if (png.data[p] < 100 && png.data[p + 1] > 90 && png.data[p + 2] > 200) blue++;
          }
        }
        return blue > 15;
      }
      expect([outlined(40), outlined(240)]).toEqual([false, true]);
    } finally { rpc.close(); }
  }

  describe('equal button IDs across component roots', () => {
    const named = { css: '#open', role: 'button', name: 'Open Cobalt', textExact: true };
    const exact = { ...named, text: 'Cobalt' };
    const descendant = { ...named, css: 'main #open' };

    async function mountButtons(mode: string) {
      await page.mouse.move(1, 1);
      await page.setContent('<title>Card catalogue fixture</title><main></main><output></output><aside></aside>');
      await page.evaluate(mode => {
        for (const item of ['Amber', 'Cobalt']) {
          const host = document.createElement('section');
          document.querySelector('main')!.append(host);
          const isFirst = item === 'Amber';
          const card = mode === 'card' || mode === 'card-loses-handler';
          const button = document.createElement(card ? 'div' : 'button');
          const root = isFirst && mode.startsWith('mixed') ? host : host.attachShadow({ mode: 'open' });
          root.append(button);
          if (card) button.setAttribute('role', 'button');
          button.id = mode === 'unique' && isFirst ? 'other' : 'open';
          button.dataset.testid = item.toLowerCase();
          button.textContent = item;
          button.setAttribute('aria-label', 'Open ' + (mode.endsWith('same-name') ? 'Cobalt' : item));
          button.style.cssText = 'position:absolute;top:100px;left:' + (isFirst ? 40 : 240) +
            'px;width:120px;height:40px;border:0;background:white;color:black';
          button.onclick = () => { document.querySelector('aside')!.textContent = item; };
          if (!isFirst) {
            button.onpointerenter = event => {
              if (!event.isTrusted) return;
              if (mode === 'renamed-on-hover' || mode === 'renamed-last') {
                button.setAttribute('aria-label', 'Archive Cobalt');
                if (mode === 'renamed-last') document.querySelector('section')!.remove();
              }
              if (mode === 'card-loses-handler') button.onclick = null;
            };
          }
        }
        // Observe all dispatches independently, including a press after the card lost its action.
        for (const type of ['pointerdown', 'click']) {
          document.querySelector('main')!.addEventListener(type, event => {
            const hit = event.composedPath()[0] as HTMLElement;
            document.querySelector('output')!.append(event.type + '/' + hit.textContent + '\n');
          }, true);
        }
      }, mode);
    }

    it.each([
      { description: 'accessible name', mode: 'normal', locator: named, opens: true },
      { description: 'accessible name and exact visible text', mode: 'normal', locator: exact, opens: true },
      { description: 'test ID', mode: 'normal', locator: { css: '#open', testId: 'cobalt' }, opens: true },
      { description: 'a unique CSS candidate', mode: 'unique', locator: { css: '#open' }, opens: true },
      { description: 'only the shared CSS', mode: 'normal', locator: { css: '#open' }, opens: false },
      { description: 'the same accessible name twice', mode: 'same-name', locator: named, opens: false },
      { description: 'a stale name', mode: 'normal', locator: { ...named, name: 'Open Jasper' }, opens: false },
      { description: 'a name changing before the press', mode: 'renamed-on-hover', locator: named, opens: false },
      { description: 'a renamed last candidate after hover', mode: 'renamed-last', locator: named, opens: false },
      { description: 'a role button card with a click handler', mode: 'card', locator: named, opens: true },
      { description: 'a role button card losing its click handler', mode: 'card-loses-handler', locator: named, opens: false },
      { description: 'an aria-hidden target', mode: 'aria-hidden', locator: named, opens: false },
      { description: 'a descendant across a shadow host', mode: 'mixed', locator: descendant, opens: true },
      { description: 'same-name descendants across a shadow host', mode: 'mixed-same-name', locator: descendant, opens: false },
    ])('checks $description before dispatching a press', async ({ mode, locator, opens }) => {
      await mountButtons(mode);
      const buttons = (await call<SerializedNode[]>('page.snapshot', { targetId }))
        .filter(node => node.visible && node.role === 'button');
      expect(buttons.map(node => node.name).sort()).toEqual([mode.endsWith('same-name') ? 'Open Cobalt' : 'Open Amber', 'Open Cobalt']);
      const script: Script = {
        schema: SCRIPT_SCHEMA, app: { name: 'Catalogue' },
        steps: [{ id: 'open-record', type: 'click', source: 'agent', target: targetId, locator }],
      };
      expect(await call('script.open', { script })).toMatchObject({ opened: true });
      const selected = page.locator('[data-testid="cobalt"]');
      if (mode === 'aria-hidden') await selected.evaluate(node => node.setAttribute('aria-hidden', 'true'));
      if (mode === 'card-loses-handler') expect(await selected.evaluate(node => typeof (node as HTMLElement).onclick)).toBe('function');
      const result = await call('actions.execute_steps', { script });
      if (mode === 'card-loses-handler') expect.soft(await selected.evaluate(node => (node as HTMLElement).onclick === null)).toBe(true);
      if (mode === 'renamed-last') {
        expect.soft(await selected.getAttribute('aria-label')).toBe('Archive Cobalt');
        expect.soft(await page.locator('#open').count()).toBe(1);
      }
      expect.soft(await page.locator('output').textContent()).toBe(opens ? 'pointerdown/Cobalt\nclick/Cobalt\n' : '');
      expect.soft(await page.locator('aside').textContent()).toBe(opens ? 'Cobalt' : '');
      expect.soft(result).toMatchObject(opens ? { ok: true } : { ok: false, failedStepId: 'open-record' });
      if (opens) await expectSecondButtonOutlined('open-record');
    }, 30_000);
  });

  describe('legacy text wait before a registration', () => {
    const receipt = 'Parcel cleared for registration';

    async function prepare(surface: 'hidden' | 'script' | 'style' | 'empty' | 'visible' | 'delayed') {
      await page.setContent('<title>Card catalogue fixture</title><button aria-label="Start"></button>' +
        '<main></main><button aria-label="Register"></button><output></output>');
      await page.evaluate(({ surface, receipt }) => {
        const area = document.querySelector('main')!;
        const label = document.createElement('span');
        if (surface === 'script' || surface === 'style') {
          const source = document.createElement(surface);
          if (surface === 'script') source.setAttribute('type', 'application/json');
          source.textContent = surface === 'script' ? JSON.stringify({ receipt }) : '/* ' + receipt + ' */';
          area.append(source);
        } else if (surface !== 'empty') {
          label.textContent = receipt;
          label.hidden = surface !== 'visible';
          area.append(label);
        }
        const output = document.querySelector('output')!;
        const [start, register] = document.querySelectorAll('button');
        start.onclick = () => {
          output.dataset.started = String(performance.now());
          if (surface === 'delayed') setTimeout(() => { label.hidden = false; }, 1200);
        };
        register.onclick = () => {
          const visible = label.isConnected && label.getClientRects().length > 0;
          output.append(visible ? 'visible;' : 'unavailable;');
          output.dataset.elapsed = String(performance.now() - Number(output.dataset.started));
        };
      }, { surface, receipt });
    }

    async function register(params: { key?: string; durationMs: number }) {
      const script: Script = {
        schema: SCRIPT_SCHEMA, app: { name: 'Card catalogue fixture' },
        steps: [
          { id: 'begin', type: 'click', source: 'manual', target: targetId, locator: { role: 'button', name: 'Start' } },
          { id: 'receipt-wait', type: 'wait', source: 'manual', target: targetId, params },
          { id: 'register', type: 'click', source: 'manual', target: targetId, locator: { role: 'button', name: 'Register' } },
        ],
      };
      expect(await call('script.open', { script })).toMatchObject({ opened: true });
      const result = await call<{ ok: boolean; failedStepId?: string }>('actions.execute_steps', { script });
      return { result, registrations: await page.locator('output').textContent() };
    }

    it.each(['hidden', 'script', 'style', 'empty'] as const)(
      'times out with zero registrations when the requested text is %s', async surface => {
        await prepare(surface);
        expect(await register({ key: receipt, durationMs: 300 })).toMatchObject({
          result: { ok: false, failedStepId: 'receipt-wait' }, registrations: '',
        });
      }, 15_000,
    );

    it.each(['visible', 'empty'] as const)('makes an immediate observation with a zero budget on %s', async surface => {
      await prepare(surface);
      const expected = surface === 'visible' ? { result: { ok: true }, registrations: 'visible;' } :
        { result: { ok: false, failedStepId: 'receipt-wait' }, registrations: '' };
      expect(await register({ key: receipt, durationMs: 0 })).toMatchObject(expected);
    }, 15_000);

    it('registers once after the receipt actually becomes visible', async () => {
      await prepare('delayed');
      expect(await register({ key: receipt, durationMs: 5000 })).toMatchObject({
        result: { ok: true }, registrations: 'visible;',
      });
    }, 15_000);

    it('still permits a pure timer to elapse without any receipt', async () => {
      await prepare('empty');
      expect(await register({ durationMs: 300 })).toMatchObject({ result: { ok: true }, registrations: 'unavailable;' });
      expect(Number(await page.locator('output').getAttribute('data-elapsed'))).toBeGreaterThanOrEqual(295);
    }, 15_000);
  });

  describe('native input button captions in a parcel form', () => {
    const register = 'Register parcel';
    const reset = 'Clear parcel';
    const preview = 'Preview parcel';

    async function mount(reordered = false) {
      const submitControl = '<input type="submit" value="Register parcel">';
      const resetControl = '<input type="reset" value="Clear parcel">';
      const controls = reordered ? resetControl + submitControl : submitControl + resetControl;
      await page.setContent(`<form aria-label="Parcel desk"><section>${controls}
        <input type="button" value="Preview parcel">
        <input type="button" value="Copy" aria-label="Copy parcel code">
        </section><input type="text" value="draft-marker-392">
        <input type="password" value="synthetic-secret-942"></form><output></output>`);
      await page.evaluate(() => {
        const form = document.querySelector('form')!;
        const output = document.querySelector('output')!;
        for (const action of form.querySelectorAll<HTMLInputElement>('section input')) {
          action.addEventListener('click', () => output.append('click/' + action.value + '\n'));
        }
        for (const event of ['reset', 'submit']) form.addEventListener(event, e => {
          e.preventDefault();
          output.append('form/' + e.type + '\n');
        });
      });
    }

    it('shows the explicit captions and accessible override without exposing editable values', async () => {
      await mount();
      const nodes = await call<SerializedNode[]>('page.snapshot', { targetId });
      expect(nodes.filter(node => node.tag === 'input' && node.role === 'button' && node.visible)
        .map(node => node.name).sort()).toEqual([register, reset, preview, 'Copy parcel code'].sort());
      for (const value of ['draft-marker-392', 'synthetic-secret-942']) {
        expect(JSON.stringify(nodes)).not.toContain(value);
      }
      expect(await page.locator('output').textContent()).toBe('');
    });

    it('waits for the named submit action and registers once with adjacent actions untouched', async () => {
      await mount(true);
      const locator = { role: 'button', name: register };
      const script: Script = {
        schema: SCRIPT_SCHEMA, app: { name: 'Parcel desk' }, steps: [
          { id: 'register-ready', type: 'waitUntil', source: 'agent',
            params: { assertion: { kind: 'visible', locator }, timeoutMs: 500 } },
          { id: 'register-once', type: 'click', source: 'agent', locator },
          { id: 'check-receipt', type: 'assert', source: 'agent',
            expect: { kind: 'textContains', locator: { css: 'output' }, value: 'form/submit' } },
        ],
      };
      expect(await call('script.open', { script })).toMatchObject({ opened: true });
      const result = await call('actions.execute_steps', { script });
      expect.soft(result).toMatchObject({ ok: true });
      expect(await page.locator('output').textContent()).toBe('click/Register parcel\nform/submit\n');
    });

    it('exports the activated input caption and uses it after the submit and reset positions swap', async () => {
      await mount();
      await call('record.start');
      try { await page.getByRole('button', { name: register, exact: true }).click(); }
      finally { await call('record.stop'); }
      const receipt = 'click/Register parcel\nform/submit\n';
      expect(await page.locator('output').textContent()).toBe(receipt);
      const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
      const script: Script = { schema: SCRIPT_SCHEMA, app: { name: 'Parcel desk' }, steps };
      const { json } = await call<{ json: string }>('script.export', { script });
      const imported = await call<Script>('script.import', { json });
      expect(imported.steps).toHaveLength(1);
      expect.soft(imported.steps[0]).toMatchObject({ type: 'click', locator: { name: register } });
      await mount(true);
      expect(await call('script.open', { script: imported })).toMatchObject({ opened: true });
      expect(await call('actions.execute_steps', { script: imported })).toMatchObject({ ok: true });
      expect(await page.locator('output').textContent()).toBe(receipt);
    });

    it.each([
      ['same caption on old position, original submit moved', 'moved', ''],
      ['same caption on old position, original submit removed', 'removed', ''],
      ['same caption on reset holding the original stable id', 'id-reset', 'parcel-register'],
      ['same caption on a button holding the original stable id', 'id-button', 'parcel-register'],
      ['the original dotted id still on submit beside a same-caption reset', 'moved', 'parcel.register'],
      ['the original dotted id reassigned to a same-caption reset', 'id-reset', 'parcel.register'],
    ] as const)('preserves the recorded form action with %s', async (_label, change, stableId) => {
      await mount();
      if (stableId) await page.locator('input[type=submit]').evaluate((el, id) => { el.id = id; }, stableId);
      await call('record.start');
      try { await page.getByRole('button', { name: register, exact: true }).click(); }
      finally { await call('record.stop'); }
      const receipt = 'click/Register parcel\nform/submit\n';
      const output = page.locator('output');
      expect(await output.textContent()).toBe(receipt);
      const { steps } = await call<Pick<Script, 'steps'>>('record.get_steps');
      expect(steps).toHaveLength(1);
      const script: Script = { schema: SCRIPT_SCHEMA, app: { name: 'Parcel desk' }, steps };
      const { json } = await call<{ json: string }>('script.export', { script });
      const imported = await call<Script>('script.import', { json });

      await page.evaluate(({ change, stableId }) => {
        const submit = document.querySelector<HTMLInputElement>('input[type=submit]')!;
        const reset = document.querySelector<HTMLInputElement>('input[type=reset]')!;
        const output = document.querySelector('output')!;
        output.textContent = '';
        submit.before(reset);
        reset.value = submit.value;
        if (change === 'removed') submit.remove();
        if (change === 'id-reset' || change === 'id-button') {
          // A different control now occupies the durable identifier, while an unrelated submit still has the caption.
          submit.id = 'another-parcel';
          if (change === 'id-reset') reset.id = stableId;
          else {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = reset.value;
            button.id = stableId;
            button.addEventListener('click', () => output.append('click/replacement button\n'));
            reset.replaceWith(button);
          }
        }
      }, { change, stableId });
      expect(await call('script.open', { script: imported })).toMatchObject({ opened: true });
      const result = await call('actions.execute_steps', { script: imported });
      if (change === 'moved') {
        expect.soft(result).toMatchObject({ ok: true });
        expect(await output.textContent()).toBe(receipt);
      } else {
        expect.soft(result).toMatchObject({ ok: false, failedStepId: steps[0].id });
        expect(await output.textContent()).toBe('');
      }
    }, 30_000);
  });

  it.each(['returns-false', 'throws'])('matches semantic controls without running a component matches method that %s', async mode => {
    const tag = `catalogue-link-${mode}`;
    await page.setContent(`<${tag} id="catalogue" role="link" aria-label="Catalogue index">Index</${tag}>
      <button>Continue</button><output></output>`);
    await page.evaluate(({ tag, mode }) => {
      customElements.define(tag, class extends HTMLElement {
        override matches(_selector: string): boolean {
          this.dataset.calls = String(Number(this.dataset.calls ?? 0) + 1);
          if (mode === 'throws') throw new Error('Component matcher is unavailable');
          return false;
        }
      });
      const link = document.getElementById('catalogue')!;
      link.addEventListener('click', () => document.querySelector('output')!.append('Index opened'));
      link.dataset.calls = '0';
    }, { tag, mode });
    try {
      const nodes = await call<SerializedNode[]>('page.snapshot', { targetId });
      expect(nodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ tag, role: 'link', name: 'Catalogue index', visible: true }),
        expect.objectContaining({ role: 'button', name: 'Continue', visible: true }),
      ]));
    } finally {
      const calls = await page.evaluate(() => document.getElementById('catalogue')!.dataset.calls);
      expect.soft(calls, 'component matches calls during snapshot').toBe('0');
    }
  }, 30_000);
});
