import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { SCRIPT_SCHEMA, type Locator, type Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const route = { role: 'combobox', name: 'Route' };
const invisible = /可见|隐藏|不可用|不可访问|目标失效|visib|hidden|inaccessible|unavailable/i;
const desks = { Host: 'Main desk', Guest: 'Coastal desk', Peer: 'Inland desk' };
const pair = ['Host', 'Guest'] as const;
const allDesks = [...pair, 'Peer'] as const;
type Surface = keyof typeof desks;
const viewSelector = { Guest: 'webview:not(#peer)', Peer: '#peer' };
type View = HTMLElement & {
  executeJavaScript(code: string): Promise<unknown>;
  sendInputEvent(event: { type: string; keyCode: string }): Promise<void>;
};

describe.runIf(!!executablePath)('native delivery options through Electron MCP', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call } = session;
  const ids = { Host: '', Guest: '' };

  // Only the fixture sets up the form and observes the independent application state.
  function inspect(surface: Surface, code: string) {
    if (surface === 'Host') return session.page.evaluate(code);
    return session.page.locator(viewSelector[surface]).evaluate((el, code) => (el as View).executeJavaScript(code), code);
  }

  async function mount(identity = 'aria-label', surfaces: readonly Surface[] = pair) {
    for (const surface of surfaces) {
      const label = surface === 'Peer' ? 'Guest' : surface;
      const options = `<option value="">Pickup</option><option value="post" label="${label} express">Postal</option>`;
      const ref = identity === 'aria-labelledby' ? ' aria-labelledby="caption"' : '';
      const control = identity === 'label' || ref
        ? `<label id="caption">Route<select${ref}>${options}<option hidden>Old</option></select></label>`
        : `<select ${identity}="Route">${options}</select>`;
      const html = `<button>${desks[surface]}</button><select data-testid="backup">${options}</select>${control}<output>Pending</output>`;
      await inspect(surface, `(() => {
        const main = document.querySelector('main');
        main.innerHTML = ${JSON.stringify(html)};
        window.journal = [];
        main.querySelectorAll('select').forEach((control, index) => {
          for (const type of ['pointerdown', 'click', 'focus', 'input', 'change']) {
            control.addEventListener(type, () => {
              window.journal.push([index, type, control.value]);
              if (type === 'change') main.querySelector('output').value = '${surface} booked ' + control.value;
            });
          }
        });
      })()`);
    }
  }

  beforeEach(async () => {
    await session.page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    const targets = await call<{ type: string; title: string; id: string }[]>('app.list_targets');
    for (const [surface, type, title] of [['Host', 'page', 'Scoped ledger'], ['Guest', 'webview', 'Scoped guest ledger']] as const) {
      const matches = targets.filter(t => t.type === type && t.title === title);
      expect(matches).toHaveLength(1);
      ids[surface] = matches[0].id;
    }
    expect(ids.Host).not.toBe(ids.Guest);
  }, 30_000);

  async function checkState(changed?: Surface, { recording = false, surfaces = pair as readonly Surface[] } = {}) {
    for (const surface of surfaces) {
      const state = await inspect(surface, `({
        values: [...document.querySelectorAll('select')].map(el => el.value),
        receipt: document.querySelector('output').value,
        events: window.journal.filter(([, type]) => !${recording} || type !== 'focus')
      })`);
      expect(state, surface).toEqual(surface === changed
        ? { values: ['', 'post'], receipt: surface + ' booked post', events: [[1, 'input', 'post'], [1, 'change', 'post']] }
        : { values: ['', ''], receipt: 'Pending', events: [] });
    }
  }

  async function replay(steps: Step[]) {
    const script = { schema: SCRIPT_SCHEMA, app: { name: 'Scoped ledger' }, steps };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return call<{ ok: boolean; error?: string }>('actions.execute_steps', { script });
  }

  function read(targetId: string, locator: Locator) {
    return call('page.read_options', { targetId, locator });
  }

  function expected(surface: Surface, booked: boolean) {
    return { disabled: false, nextOffset: null, options: [
      { label: 'Pickup', value: '', group: null, selected: !booked, disabled: false },
      { label: surface + ' express', value: 'post', group: null, selected: booked, disabled: false },
    ] };
  }

  it.each(pair)('inspects and selects only the %s route', async surface => {
    await mount();
    const targetId = ids[surface];
    const other = surface === 'Guest' ? 'Host' : 'Guest';
    const nodes = await call<Locator[]>('page.snapshot', { targetId });
    expect(nodes).toContainEqual(expect.objectContaining({ ...route, visible: true }));
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    try { await rpc.call('selectTarget', [ids[other]]); }
    finally { rpc.close(); }
    const cursor = async () => (await call<Locator[]>('page.snapshot')).filter(n => n.role === 'button').map(n => n.name);
    expect(await cursor()).toEqual([desks[other]]);
    expect(await read(targetId, route)).toEqual(expected(surface, false));
    expect(await cursor()).toEqual([desks[other]]);
    await checkState();
    const receipt = () => call('page.read_text', { targetId, locator: { css: 'output' } });
    expect(await receipt()).toEqual({ text: 'Pending', truncated: false });
    const params = surface === 'Host' ? { optionText: 'Host express' } : { value: 'post' };
    const result = await replay([{ id: 'route', target: targetId, type: 'select', source: 'agent', locator: route, params }]);
    expect(result.ok, result.error).toBe(true);
    expect(await read(targetId, route)).toEqual(expected(surface, true));
    expect(await receipt()).toEqual({ text: surface + ' booked post', truncated: false });
    await checkState(surface);
  }, 30_000);

  // Observe the write independently, even when the read unexpectedly succeeds.
  async function expectDeniedRead(target: string, locator: Locator, reason: RegExp) {
    const reply = await session.client.callTool({ name: 'page.read_options', arguments: { targetId: target, locator } });
    expect.soft(reply.isError, JSON.stringify(reply.content)).toBe(true);
    expect.soft(JSON.stringify(reply.content)).toMatch(reason);
  }

  async function refuseGuest(locator: Locator, reason: RegExp) {
    await expectDeniedRead(ids.Guest, locator, reason);
    const result = await replay([{ id: 'route', target: ids.Guest, type: 'select', source: 'agent', locator, params: { value: 'post' } }]);
    expect.soft(result).toMatchObject({ ok: false, failedStepId: 'route', error: expect.stringMatching(reason) });
    await checkState();
  }

  it('refuses conflicting clues in the guest even when both controls have the requested option', async () => {
    await mount();
    await refuseGuest({ css: 'select[aria-label=Route]', testId: 'backup' }, /冲突|矛盾|不一致|不相符|conflict|mismatch|inconsistent/i);
  }, 30_000);

  it.each([['opacity', '0'], ['transform', 'scale(0)']])('refuses a live guest hidden by %s: %s', async (key, value) => {
    await mount();
    const view = session.page.locator('webview');
    await view.evaluate((el, pair) => el.style.setProperty(pair[0], pair[1]), [key, value]);
    try {
      if (key === 'transform') expect(await view.evaluate(el => el.getBoundingClientRect().width)).toBe(0);
      expect(await inspect('Guest', 'document.querySelector("[aria-label=Route]").offsetWidth')).toBeGreaterThan(0);
      await refuseGuest(route, invisible);
    } finally { await view.evaluate((el, property) => el.style.removeProperty(property), key); }
  }, 30_000);

  it('blocks the guest while the host has a modal dialog open', async () => {
    await mount();
    await session.page.evaluate(() => {
      const modal = document.createElement('dialog');
      modal.textContent = 'Review delivery changes';
      document.body.append(modal);
      modal.showModal();
    });
    try { await refuseGuest(route, /模态|对话框|遮挡|modal|dialog|blocked/i); }
    finally { await session.page.locator('dialog').evaluate(el => el.remove()); }
  }, 30_000);

  async function withPeer(exercise: (targets: Record<'Guest' | 'Peer', string>) => Promise<void>) {
    const { page } = session;
    try {
      await page.evaluate(async () => {
        const peer = document.createElement('webview');
        peer.id = 'peer';
        const ready = new Promise<void>(resolve => peer.addEventListener('dom-ready', () => resolve(), { once: true }));
        peer.setAttribute('src', document.querySelector('webview')!.getAttribute('src')!);
        document.body.append(peer);
        await ready;
      });
      await mount('aria-label', allDesks);
      expect(await inspect('Peer', 'location.href')).toBe(await inspect('Guest', 'location.href'));
      // Identify the desks by their public content while both hosts are visible.
      const targets = await call<{ type: string; title: string; id: string }[]>('app.list_targets');
      const guests = targets.filter(t => t.type === 'webview' && t.title === 'Scoped guest ledger');
      expect(guests).toHaveLength(2);
      const byDesk = new Map<string, string>();
      for (const { id } of guests) {
        const nodes = await call<Locator[]>('page.snapshot', { targetId: id });
        const buttons = nodes.filter(n => n.role === 'button');
        expect(buttons).toHaveLength(1);
        byDesk.set(buttons[0].name!, id);
      }
      expect([...byDesk.keys()].sort()).toEqual([desks.Guest, desks.Peer]);
      const targetsByDesk = { Guest: byDesk.get(desks.Guest)!, Peer: byDesk.get(desks.Peer)! };
      expect(targetsByDesk.Guest).not.toBe(targetsByDesk.Peer);
      await exercise(targetsByDesk);
    } finally {
      await page.evaluate(() => {
        document.querySelector('#peer')?.remove();
        document.querySelector<HTMLElement>('webview')!.style.removeProperty('opacity');
      });
    }
  }

  it('reads both visible guests concurrently without losing or swapping either response', async () => {
    await withPeer(async targets => {
      await inspect('Peer', 'document.querySelector("[aria-label=Route]").options[1].label = "Peer express"');
      for (const order of [['Guest', 'Peer'], ['Peer', 'Guest']] as const) {
        const results = await Promise.all(order.map(surface => read(targets[surface], route).catch(error => String(error))));
        expect.soft(results).toEqual(order.map(surface => expected(surface, false)));
      }
      await checkState(undefined, { surfaces: allDesks });
    });
  }, 30_000);

  it.each(['Guest', 'Peer'] as const)('allows only %s among two live guests with identical URLs and options', async visible => {
    await withPeer(async targets => {
      const hidden = visible === 'Guest' ? 'Peer' : 'Guest';
      const allowed = targets[visible];
      const blocked = targets[hidden];
      await session.page.locator(viewSelector[hidden]).evaluate(el => { el.style.opacity = '0'; });
      const select = (target: string) => replay([{ id: 'book', target, type: 'select', source: 'agent', locator: route, params: { value: 'post' } }]);
      const allowedRead = () => read(allowed, route).catch(error => String(error));
      expect.soft(await allowedRead()).toEqual(expected('Guest', false));
      await checkState(undefined, { surfaces: allDesks });
      expect.soft(await select(allowed)).toMatchObject({ ok: true });
      await checkState(visible, { surfaces: allDesks });
      expect.soft(await allowedRead()).toEqual(expected('Guest', true));
      await expectDeniedRead(blocked, route, invisible);
      expect.soft(await select(blocked)).toMatchObject({ ok: false, failedStepId: 'book', error: expect.stringMatching(invisible) });
      await checkState(visible, { surfaces: allDesks });
    });
  }, 30_000);

  for (const surface of pair) {
    it.each(['name', 'data-testid', 'label', 'aria-labelledby'])('records and replays the ' + surface + ' route identified by %s', async identity => {
      await mount(identity);
      const nodes = await call<Array<Locator & { visible: boolean }>>('page.snapshot', { targetId: ids[surface] });
      const matches = nodes.filter(node => node.visible === true && node.role === route.role && node.name === route.name);
      expect.soft(matches, JSON.stringify(nodes)).toHaveLength(1);
      await call('record.start');
      try {
        if (surface === 'Host') await session.page.locator('select').last().press('End');
        else {
          await inspect('Guest', 'document.querySelectorAll("select")[1].focus()');
          await session.page.evaluate(async () => {
            const view = document.querySelector<View>('webview')!;
            for (const type of ['keyDown', 'keyUp']) await view.sendInputEvent({ type, keyCode: 'End' });
          });
        }
        await vi.waitFor(() => checkState(surface, { recording: true }));
      } finally { await call('record.stop'); }
      const { steps } = await call<{ steps: Step[] }>('record.get_steps');
      expect(steps).toMatchObject([{ type: 'select', source: 'recorded', target: ids[surface], params: { value: 'post' } }]);
      expect(steps[0].locator?.name).toBe(route.name);
      await mount(identity);
      await checkState();
      const result = await replay(steps);
      expect.soft(result.ok, result.error + ' ' + JSON.stringify(steps[0].locator)).toBe(true);
      await checkState(surface);
      expect(await read(ids[surface], steps[0].locator!)).toMatchObject({ options: [
        { value: '', selected: false }, { value: 'post', selected: true },
      ] });
    }, 30_000);
  }
});
