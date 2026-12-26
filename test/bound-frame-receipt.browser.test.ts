import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { RunResultWithTrace } from '../src/types/run';
import type { Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const pending = 'Waiting for parcel 75';
const accepted = 'Parcel 75 accepted';
const hostReceipt = 'Warehouse 4 open';
const region = { css: '#receipt' };
const reading = (text: string) => ({ text, truncated: false });
const reasons = {
  scale: /缩放|尺寸|不可见|隐藏|未显示|不可读|无法读取|scale|size|not visible|hidden|unreadable/i,
  modal: /模态|对话框|弹窗|遮挡|阻挡|不可见|不可读|无法读取|modal|dialog|blocked|obstructed|unreadable/i,
};
type Block = keyof typeof reasons;
type Target = { id: string; type: string; title: string };
type Node = { visible: boolean; enabled: boolean; testId?: string };

// ATG_RENDERED_TEXT_ELECTRON selects the offscreen fixture. The normal receipt
// suite can also run this file with RECEIPT_CONDITIONS_LIVE=1 in headless Chrome.
describe.runIf(!!executablePath || process.env.RECEIPT_CONDITIONS_LIVE === '1')('receipts on an already bound same-origin frame', () => {
  const session = useOrderSession(executablePath ? { executablePath, fixture } : undefined);
  const { call, client } = session;
  let host: string, child: string;
  const events: string[] = [];

  let serving: Promise<void> | undefined;
  async function serve() {
    session.page.on('console', message => {
      if (message.text().startsWith('parcel:')) events.push(message.text().slice(7));
    });
    await session.page.route('https://parcels.test/**', route => {
      const main = route.request().url().endsWith('/desk');
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <title>${main ? 'Warehouse' : 'Parcel detail'}</title>
        <div id="receipt">${main ? hostReceipt : pending}</div>
        ${main ? `<iframe name="detail" src="/detail" width="420" height="140"></iframe>
          <section><button id="release">Release</button><button id="hold">Hold</button>
            <button id="finish">Finish</button><output></output></section><dialog></dialog>` : ''}
        <script>
          for (const type of ['pointerdown', 'click']) document.addEventListener(type, event => {
            console.log('parcel:' + [document.title, event.target.id, type, event.isTrusted].join('/'))
            if (type === 'click' && event.target.matches('button')) document.querySelector('output').append(event.target.id + '/')
          }, true)
        </script>` });
    });
  }

  beforeEach(async () => {
    await (serving ??= serve());
    await session.page.goto('https://parcels.test/desk');
    expect(await session.page.evaluate(() => document.querySelector('iframe')?.contentDocument?.title)).toBe('Parcel detail');
    const targets = await call<Target[]>('app.list_targets');
    const id = (type: string, title: string) => {
      const matches = targets.filter(t => t.type === type && t.title === title);
      expect(matches).toHaveLength(1);
      return matches[0].id;
    };
    host = id('page', 'Warehouse');
    child = id('webview', 'Parcel detail');
    expect(child).not.toBe(host);
    events.length = 0;
    expect(await call('page.read_text', { targetId: child, locator: region })).toEqual(reading(pending));
  });

  async function blocked(mode: Block, exercise: () => Promise<void>) {
    const { page } = session;
    const frame = page.locator('iframe');
    const state = () => page.evaluate(() => {
      const iframe = document.querySelector('iframe')!;
      const receipt = iframe.contentDocument!.querySelector<HTMLElement>('#receipt')!;
      return {
        collapsed: iframe.getBoundingClientRect().width === 0,
        modal: !!document.querySelector('dialog:modal'),
        inner: receipt.offsetWidth > 0 && receipt.innerText,
        reachable: [...document.querySelectorAll('button')].filter(button => {
          const r = button.getBoundingClientRect();
          return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === button;
        }).map(button => button.id),
      };
    });
    const expected = { collapsed: mode === 'scale', modal: mode === 'modal', inner: accepted, reachable: ['release', 'hold', 'finish'] };
    try {
      await frame.evaluate((iframe, mode) => {
        if (mode === 'scale') iframe.style.transform = 'scale(0)';
        else {
          // A wrong decision must still be able to perform either write and the following step.
          const dialog = document.querySelector('dialog')!;
          dialog.append(document.querySelector('section')!);
          dialog.showModal();
        }
      }, mode);
      await page.frameLocator('iframe').locator('#receipt').evaluate((el, text) => { el.textContent = text; }, accepted);
      expect(await state()).toEqual(expected);
      await exercise();
      expect(await state()).toEqual(expected);
      expect.soft(events).toEqual([]);
      expect.soft(await page.locator('output').textContent()).toBe('');
    } finally {
      await frame.evaluate(iframe => {
        iframe.style.removeProperty('transform');
        const dialog = document.querySelector('dialog')!;
        if (dialog.open) {
          dialog.close();
          dialog.before(document.querySelector('section')!);
        }
      });
    }
    expect(await state()).toEqual({ ...expected, collapsed: false, modal: false });
  }

  function route(scoped: boolean) {
    const click = (id: string): Step => ({ id, type: 'click', source: 'agent', target: host, locator: { css: '#' + id } });
    const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'Warehouse' }, steps: [{
      id: 'check', type: 'repeat', target: child, source: 'agent',
      control: { kind: 'if', condition: { kind: 'textContains', value: accepted, locator: scoped ? region : undefined } },
      children: [click('release'), click('hold')],
    }, click('finish')] };
    return call<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true });
  }

  it.each(['scale', 'modal', 'visible'] as const)('waitUntil starts before the %s layout and only then receives the receipt', async mode => {
    const { page } = session;
    await page.evaluate(() => {
      const button = document.querySelector<HTMLButtonElement>('#finish')!;
      button.addEventListener('pointerdown', () => {
        const detail = document.querySelector('iframe')!.contentDocument!;
        button.dataset.atPress = detail.querySelector<HTMLElement>('#receipt')!.innerText;
      });
    });
    const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'Warehouse' }, steps: [
      { id: 'receipt', source: 'agent', type: 'waitUntil', target: child,
        params: { timeoutMs: 3000, assertion: { kind: 'textContains', locator: region, value: accepted } } },
      { id: 'finish', source: 'agent', type: 'click', target: host, locator: { css: '#finish' } },
    ] };
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    // Observe a real in-progress step before changing the application. A timer
    // scheduled before starting the script might fire before target binding.
    const running = call<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true })
      .catch((error: Error) => error);
    const result = async () => {
      const value = await running;
      if (value instanceof Error) throw value;
      return value;
    };
    try {
      await vi.waitFor(async () => {
        expect(await rpc.call('session.state')).toMatchObject({
          mode: 'running', run: { status: 'running', steps: { receipt: 'running' } },
        });
      }, { timeout: 2500 });
      const receipt = page.frameLocator('iframe').locator('#receipt');
      expect(await receipt.innerText()).toBe(pending);
      // A running step may not have queried the child yet. Arm this probe after
      // our own read, then leave the page alone until the waiter reads the text.
      // This proves at least one main-world DOM read of the pending receipt.
      // It cannot count completed polls or observe isolated-world or CDP reads.
      const observed = await receipt.evaluate(async element => {
        const text = element.firstChild!;
        const probes = [
          [element, HTMLElement.prototype, 'innerText'], [element, Node.prototype, 'textContent'],
          [text, Node.prototype, 'nodeValue'], [text, Node.prototype, 'textContent'],
          [text, CharacterData.prototype, 'data'], [text, Text.prototype, 'wholeText'],
        ] as const;
        let timer: number | undefined;
        try {
          return await new Promise<string>((resolve, reject) => {
            timer = window.setTimeout(() => reject(new Error('No receipt text read during waitUntil')), 2000);
            for (const [node, prototype, property] of probes) {
              const descriptor = Object.getOwnPropertyDescriptor(prototype, property)!;
              Object.defineProperty(node, property, {
                ...descriptor, get() {
                  const value = descriptor.get!.call(this);
                  resolve(value);
                  return value;
                },
              });
            }
          });
        } finally {
          window.clearTimeout(timer);
          for (const [node, , property] of probes) Reflect.deleteProperty(node, property);
        }
      });
      expect(observed).toBe(pending);
      expect(events).toEqual([]);
      if (mode === 'visible') {
        await receipt.evaluate((el, text) => { el.textContent = text; }, accepted);
        const completed = await result();
        expect(completed, completed.error).toMatchObject({ ok: true, progress: { receipt: 'pass', finish: 'pass' } });
        expect(await page.locator('#finish').getAttribute('data-at-press')).toBe(accepted);
        expect(events).toEqual(['Warehouse/finish/pointerdown/true', 'Warehouse/finish/click/true']);
        expect(await page.locator('output').textContent()).toBe('finish/');
      } else {
        await blocked(mode, async () => {
          const refused = await result();
          expect.soft(refused, JSON.stringify(refused)).toMatchObject({
            ok: false, failedStepId: 'receipt', error: expect.stringMatching(reasons[mode]),
          });
          expect.soft(refused.progress).toEqual({ receipt: 'fail' });
          expect.soft(refused.trace.events).toEqual([{ stepId: 'receipt', status: 'fail' }]);
          expect.soft(await page.locator('#finish').getAttribute('data-at-press')).toBeNull();
        });
      }
      expect(await call('page.read_text', { targetId: child, locator: region })).toEqual(reading(accepted));
    } finally {
      rpc.close();
      await running;
    }
  }, 30_000);

  for (const mode of ['scale', 'modal'] as const) {
    it(mode + ' reports the bound frame visibility separately from modal actionability in snapshots', async () => {
      await session.page.evaluate(() => {
        const frame = document.querySelector('iframe')!.contentDocument!;
        frame.body.insertAdjacentHTML('beforeend', '<button data-testid="parcel-note">Receipt details</button>');
        document.body.insertAdjacentHTML('beforeend', '<input data-testid="desk-note" aria-label="Desk note">');
      });
      const observe = async (targetId: string, testId: string, enabled: boolean) => {
        const nodes = await call<Node[]>('page.snapshot', { targetId });
        expect(nodes.filter(node => node.testId === testId)).toMatchObject([{ visible: true, enabled }]);
      };
      await observe(child, 'parcel-note', true);
      await observe(host, 'desk-note', true);
      await blocked(mode, async () => {
        await observe(host, 'desk-note', mode !== 'modal');
        if (mode === 'modal') {
          await observe(child, 'parcel-note', false);
          return;
        }
        const reply = await client.callTool({ name: 'page.snapshot', arguments: { targetId: child } });
        if (reply.isError) expect(expectReadFailure(reply, [accepted, hostReceipt])).toMatch(reasons.scale);
        else {
          const nodes = JSON.parse(replyText(reply)) as Node[];
          expect(nodes.filter(node => node.visible !== false)).toEqual([]);
        }
      });
      await observe(child, 'parcel-note', true);
      await observe(host, 'desk-note', true);
      expect(events).toEqual([]);
    }, 30_000);

    it(mode + ' prevents both child reads while keeping the main page background observable', async () => {
      await blocked(mode, async () => {
        for (const locator of [undefined, region]) {
          const reply = await client.callTool({ name: 'page.read_text', arguments: { targetId: child, locator } });
          expect.soft(reply.isError, replyText(reply)).toBe(true);
          if (reply.isError) expect.soft(expectReadFailure(reply, [pending, accepted, hostReceipt])).toMatch(reasons[mode]);
        }
        expect(await call('page.read_text', { targetId: host, locator: region })).toEqual(reading(hostReceipt));
      });
      for (const locator of [undefined, region]) {
        expect(await call('page.read_text', { targetId: child, locator })).toEqual(reading(accepted));
      }
      expect(events).toEqual([]);
    }, 30_000);

    it.each([true, false])(mode + ' aborts the if and all successors, then recovers on the same ID, scoped = %s', async scoped => {
      await blocked(mode, async () => {
        const result = await route(scoped);
        expect.soft(result, JSON.stringify(result)).toMatchObject({
          ok: false, failedStepId: 'check', error: expect.stringMatching(reasons[mode]),
        });
        expect.soft(result.progress).toEqual({ check: 'fail' });
        expect.soft(result.trace).toEqual({ counts: { check: 1 }, events: [{ stepId: 'check', status: 'fail' }], omitted: 0 });
      });
      // Do not retry a write if either route actually fired.
      expect(events).toEqual([]);
      expect(await session.page.locator('output').textContent()).toBe('');
      const actions: string[] = [];
      for (const choice of ['release', 'hold']) {
        if (choice === 'hold') {
          await session.page.frameLocator('iframe').locator('#receipt').evaluate((el, text) => { el.textContent = text; }, pending);
        }
        const result = await route(scoped);
        actions.push(choice, 'finish');
        expect(events).toEqual(actions.flatMap(id => ['Warehouse/' + id + '/pointerdown/true', 'Warehouse/' + id + '/click/true']));
        expect(await session.page.locator('output').textContent()).toBe(actions.join('/') + '/');
        expect(result.ok, result.error).toBe(true);
        expect(result.progress).toEqual({ check: 'pass', [choice]: 'pass', finish: 'pass' });
        expect(result.trace.events).toEqual([
          { stepId: 'check', status: 'pass', decision: choice === 'release' },
          { stepId: choice, status: 'pass' }, { stepId: 'finish', status: 'pass' },
        ]);
      }
    }, 30_000);
  }
});
