import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import type { RunResultWithProgress } from '../src/types/run';
import type { Locator, Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const ready = 'Parcel 75 ready';
const accepted = 'Parcel 75 accepted';
const archived = 'Parcel 31 archived';
const sourceOnly = 'DO_NOT_RENDER_SOURCE_771';
const region = { css: '#receipt' };
const approve = { role: 'button', name: 'Approve parcel', textExact: true };
const condition = (value: string) => ({ kind: 'textContains', locator: region, value } as const);
const ambiguous = /歧义|不唯一|多个|多处|多项|无法唯一|ambiguous|multiple|not unique/i;
const lost = /不可见|隐藏|失效|移除|替换|脱离|切换|已变|变化|变更|改变|不一致|无法确认|重新观察|stale|hidden|detached|changed|replaced|not visible/i;
const unavailable = /未找到|找不到|未定位|无匹配|没有匹配|不存在|不可用|不可见|隐藏|未就绪|未加载|无法确认|重新观察|not found|no match|unavailable|hidden|not visible|not ready/i;
type Target = { type: string; title: string; id: string };
type Node = { visible: boolean; role?: string; name?: string };

// Keep the journal in the webview, outside all child documents. Even a press on an
// empty part of the shell (e.g. unadjusted local coordinates) must be observable.
const setup = `(() => {
  document.body.replaceChildren();
  const source = document.createElement('script');
  source.textContent = '// ${sourceOnly}';
  document.body.append(source);
  window.journal = [];
  function watch(doc, surface) {
    for (const type of ['pointerdown', 'click']) doc.addEventListener(type, event => {
      window.journal.push([surface, type, event.target.id, event.isTrusted]);
      if (type === 'click' && event.target.id === 'submit') {
        doc.querySelector('#receipt').textContent = surface === 'live' ? '${accepted}' : 'Wrong parcel';
      }
    }, true);
  }
  window.watchShell?.abort();
  const controller = window.watchShell = new AbortController();
  for (const type of ['pointerdown', 'click']) document.addEventListener(type, event => {
    window.journal.push(['shell', type, event.target.id, event.isTrusted]);
  }, { capture: true, signal: controller.signal });
  const frames = window.panels = {};
  window.mountPanel = (name, receipt) => new Promise(resolve => {
    const frame = frames[name] ??= document.createElement('iframe');
    const x = { live: 196, archive: 480, blank: 5 }[name];
    frame.style.cssText = 'position:absolute;top:96px;left:' + x + 'px;border:0;width:' +
      (name === 'blank' ? 120 : 260) + 'px;height:126px';
    if (name === 'archive') frame.style.opacity = '0';
    frame.onload = () => {
      watch(frame.contentDocument, name);
      resolve(frame.contentDocument.querySelector('#receipt')?.innerText ?? null);
    };
    frame.srcdoc = '<!doctype html><body>' + (receipt ?
      '<button id="submit" style="width:160px;height:42px">Approve parcel</button>' +
      '<div id="receipt">' + receipt + '</div>' : '') + '<script>// ${sourceOnly}</script>';
    if (!frame.isConnected) document.body.append(frame);
  });
  window.inspectPanels = () => ({
    live: frames.live.contentDocument.querySelector('#receipt')?.innerText ?? null,
    archive: frames.archive.contentDocument.querySelector('#receipt').innerText,
    journal: window.journal,
  });
})()`;

describe.runIf(!!executablePath)('stdio MCP reconnects to a webview containing same-origin documents', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call, client } = session;
  let host: string, target: string;

  function guest(code: string) {
    return session.page.locator('webview').evaluate((el, source) =>
      (el as HTMLElement & { executeJavaScript(code: string): Promise<unknown> }).executeJavaScript(source), code);
  }

  async function connection() {
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    try { return await rpc.call<{ connected: boolean; connectedPort?: number }>('session.state'); }
    finally { rpc.close(); }
  }

  async function targets() {
    const entries = await call<Target[]>('app.list_targets');
    function id(type: string, title: string) {
      const matches = entries.filter(t => t.type === type && t.title === title);
      expect(matches).toHaveLength(1);
      return matches[0].id;
    }
    return { host: id('page', 'Scoped ledger'), target: id('webview', 'Scoped guest ledger') };
  }

  beforeEach(async () => {
    await session.page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await session.page.locator('main').evaluate(main => {
      main.innerHTML = '<button id="submit">Approve parcel</button><div id="receipt">Host waiting</div>';
      main.dataset.journal = '';
      main.onpointerdown = main.onclick = event => {
        main.dataset.journal += event.type;
        main.querySelector('#receipt')!.textContent = 'Wrong host';
      };
    });
    await guest(setup);
    ({ host, target } = await targets());
    expect(host).not.toBe(target);
  }, 30_000);

  async function arrange(liveFirst = false, delayed = false) {
    const mount = (name: string, status?: string) =>
      guest(`window.mountPanel('${name}', ${JSON.stringify(status ?? '')})`);
    if (liveFirst) expect(await mount('live', ready)).toBe(ready);
    expect(await mount('blank')).toBeNull();
    expect(await mount('archive', archived)).toBe(archived);
    if (!liveFirst) expect(await mount('live', delayed ? '' : ready)).toBe(delayed ? null : ready);
    expect(await guest('document.body.innerText.trim()')).toBe('');
    await checkState(delayed ? null : ready);
  }

  async function reconnect() {
    const port = (await connection()).connectedPort;
    expect(port).toBeGreaterThan(0);
    await call('app.disconnect');
    try { expect(await connection()).toMatchObject({ connected: false, targets: [] }); }
    finally { await call('app.connect', { port }); }
    expect(await connection()).toMatchObject({ connected: true, connectedPort: port });
    const current = await targets();
    expect(current.host).not.toBe(current.target);
    if (target !== current.target) await rejectExpiredTarget(target);
    if (host !== current.host) await rejectExpiredTarget(host);
    ({ host, target } = current);
  }

  async function rejectExpiredTarget(targetId: string) {
    const stale = /失效|选择失败|未找到|找不到|不存在|无效|不可用|已关闭|过期|未知|重新观察|stale|invalid|not found|unknown|unavailable|closed|expired/i;
    const read = await client.callTool({ name: 'page.read_text', arguments: { targetId } });
    expect(expectReadFailure(read, [ready, archived, 'Host waiting', sourceOnly])).toMatch(stale);
    // Exercise dispatch directly. A prior failing receipt check could mask an unsafe fallback click.
    const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'Parcel ledger' }, steps: [
      { id: 'expired', type: 'click', source: 'agent', target: targetId, locator: approve },
    ] };
    const reply = await client.callTool({ name: 'actions.execute_steps', arguments: { script, includeProgress: true } });
    expect(await session.page.locator('main').getAttribute('data-journal')).toBe('');
    expect(await session.page.locator('#receipt').innerText()).toBe('Host waiting');
    expect(await guest('window.journal')).toEqual([]);
    const text = replyText(reply);
    if (reply.isError) expect(text).toMatch(stale);
    else expect(JSON.parse(text)).toMatchObject({
      ok: false, failedStepId: 'expired', error: expect.stringMatching(stale), progress: { expired: 'fail' },
    });
  }

  async function reconnectDraft(original: Script): Promise<Script> {
    const previous = target;
    await reconnect();
    if (target === previous) return original;
    return { ...original, steps: original.steps.map(step => step.target === previous ? { ...step, target } : step) };
  }

  async function checkState(live: string | null) {
    expect.soft(await session.page.locator('main').getAttribute('data-journal')).toBe('');
    expect.soft(await session.page.locator('#receipt').innerText()).toBe('Host waiting');
    expect.soft(await guest('window.inspectPanels()')).toEqual({
      live, archive: archived, journal: live === accepted ?
        [['live', 'pointerdown', 'submit', true], ['live', 'click', 'submit', true]] : [],
    });
  }

  const read = () => call('page.read_text', { targetId: target, locator: region });
  // One failed read must not skip the reconnect or conceal a misdirected action.
  async function probe(name: string, args: object = {}, timeout?: number) {
    const reply = await client.callTool({ name, arguments: { targetId: target, ...args } },
      undefined, timeout === undefined ? undefined : { timeout });
    const text = replyText(reply);
    expect.soft(reply.isError, name + ' ' + text).not.toBe(true);
    return reply.isError ? undefined : JSON.parse(text);
  }

  async function observe() {
    const nodes: Node[] = await probe('page.snapshot') ?? [];
    expect.soft(JSON.stringify(nodes.filter(n => n.visible))).not.toContain(sourceOnly);
    expect.soft(nodes.filter(n => n.visible && n.role === 'button').map(n => n.name)).toEqual([approve.name]);
    expect.soft(await probe('page.read_text'))
      .toEqual({ text: approve.name + '\n' + ready, truncated: false });
    expect.soft(await probe('page.read_text', { locator: region })).toEqual({ text: ready, truncated: false });
    expect.soft(await probe('page.waitUntil', { ...condition(ready), timeoutMs: 0 }))
      .toMatchObject({ ok: true });
    await checkState(ready);
  }

  function draft(guarded = true): Script {
    const check: Step = { id: 'ready', source: 'agent', type: 'assert', target, expect: condition(ready) };
    const click: Step = { id: 'approve', source: 'agent', type: 'click', target, locator: approve, expect: condition(accepted) };
    const finish: Step = { id: 'finish', source: 'agent', type: 'click', target: host, locator: approve };
    return { schema: 'electron-auto-test/step/v2', app: { name: 'Parcel ledger' },
      steps: guarded ? [check, click] : [click, finish] };
  }
  const run = (script: Script) => call<RunResultWithProgress>('actions.execute_steps', { script, includeProgress: true });

  async function approveOnce(script: Script) {
    const result = await run(script);
    await checkState(accepted);
    expect(result, result.error).toMatchObject({ ok: true, progress: { ready: 'pass', approve: 'pass' } });
    expect(await read()).toEqual({ text: accepted, truncated: false });
    await checkState(accepted);
  }

  async function refuseClick(reason: RegExp, live: string | null = ready) {
    const result = await run(draft(false));
    await checkState(live);
    expect.soft(result, JSON.stringify(result)).toMatchObject({
      ok: false, failedStepId: 'approve', error: expect.stringMatching(reason),
    });
    expect.soft(result.progress).toEqual({ approve: 'fail' });
    // Hover may have completed. Only the press and submission must be absent.
    expect.soft(result.error).not.toMatch(/(?:已经?|可能)(?:按下|点击|提交|执行点击)|(?:按下|点击|提交)(?:已经?|可能)(?:触发|派发|发送|执行|完成|成功)|(?:press|click|submission) (?:was |may have been )?(?:sent|dispatched|performed|completed)/i);
  }

  it.each([true, false])('uses the same guest before and after reconnect, live frame first = %s', async first => {
    await arrange(first);
    const script = draft();
    await observe();
    const current = await reconnectDraft(script);
    await observe();
    await approveOnce(current);
  }, 30_000);

  it.each([
    { labelled: true, mode: 'live' },
    { labelled: false, mode: 'live' },
    { labelled: true, mode: 'cancel after swap' },
    { labelled: true, mode: 'pick after swap' },
  ])('picks the live child control after reconnect without activating it, then releases the next click, aria-label = $labelled, $mode', async ({ labelled, mode }) => {
    await arrange();
    // The capture journal also sees events that a picker intercepts. Count the
    // business operation at the button itself, independently of that journal.
    await guest(`(() => {
      window.previews = [];
      const { live, archive } = window.panels;
      for (const [panel, parcel] of [[live, '75'], [archive, '31']]) {
        const doc = panel.contentDocument;
        const preview = doc.createElement('button');
        preview.id = 'preview';
        preview.dataset.testid = 'preview-' + parcel;
        preview.textContent = 'Preview';
        if (${labelled}) preview.setAttribute('aria-label', 'Preview');
        for (const type of ['pointerdown', 'mousedown', 'click']) {
          preview.addEventListener(type, event => {
            window.previews.push([parcel, event.type, event.isTrusted]);
            if (event.type === 'click') doc.querySelector('#receipt').textContent = 'Previewing ' + parcel;
          });
        }
        doc.querySelector('#submit').after(preview);
      }
      window.previewPoint = panel => {
        const other = panel === live ? archive : live;
        const doc = panel.contentDocument;
        const box = doc.querySelector('#preview').getBoundingClientRect();
        const frame = panel.getBoundingClientRect();
        const x = Math.round(box.left + box.width / 2), y = Math.round(box.top + box.height / 2);
        if (getComputedStyle(panel).opacity !== '1' || getComputedStyle(other).opacity !== '0' ||
            doc.elementFromPoint(x, y)?.id !== 'preview' || document.elementFromPoint(frame.x + x, frame.y + y) !== panel)
          throw new Error('Preview is not reachable in the expected panel');
        return { x: frame.x + x, y: frame.y + y };
      };
    })()`);
    await reconnect();
    expect(await guest(`['live', 'archive'].map(name => {
      const control = window.panels[name].contentDocument.querySelector('#preview');
      return [control.dataset.testid, control.getAttribute('aria-label'), control.innerText];
    })`)).toEqual(['75', '31'].map(id => ['preview-' + id, labelled ? 'Preview' : null, 'Preview']));
    const show = async (panel: 'live' | 'archive') => guest(`(() => {
      const { live, archive } = window.panels;
      live.style.opacity = '${panel === 'live' ? 1 : 0}';
      archive.style.opacity = '${panel === 'archive' ? 1 : 0}';
      return window.previewPoint(${panel});
    })()`) as Promise<{ x: number; y: number }>;
    const livePoint = await show('live');
    const press = (point: { x: number; y: number }) => session.page.locator('webview').evaluate(async (el, at) => {
      const view = el as HTMLElement & { sendInputEvent(event: object): Promise<void> };
      await view.sendInputEvent({ type: 'mouseMove', ...at });
      for (const type of ['mouseDown', 'mouseUp']) {
        await view.sendInputEvent({ type, ...at, button: 'left', clickCount: 1 });
      }
    }, point);
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    const hits: { targetId: string; locator: Locator }[] = [];
    rpc.on('pick', event => hits.push(event as typeof hits[number]));
    try {
      await rpc.call('startPick');
      let point = livePoint;
      try {
        expect(await rpc.call('session.state')).toMatchObject({ mode: 'picking' });
        expect(hits).toEqual([]);
        if (mode !== 'live') point = await show('archive');
        if (mode !== 'cancel after swap') {
          await press(point);
          await vi.waitFor(() => expect(hits).toHaveLength(1), { timeout: 3000 });
        }
      } finally {
        await rpc.call('cancelPick');
        expect.soft(await guest('window.previews')).toEqual([]);
        expect.soft(await guest('window.inspectPanels()')).toMatchObject({ live: ready, archive: archived });
        expect.soft(await session.page.locator('main').getAttribute('data-journal')).toBe('');
      }
      expect(await rpc.call('session.state')).toMatchObject({ mode: 'idle' });
      if (mode === 'cancel after swap') {
        expect(hits).toEqual([]);
        expect(await guest('window.journal')).toEqual([]);
      } else {
        const testId = mode === 'live' ? 'preview-75' : 'preview-31';
        expect(hits).toMatchObject([{ targetId: target, locator: { testId } }]);
        // A text-only button can be identified without copying its text into
        // Locator.name. Any supplied name must agree with the selected button.
        if (labelled || hits[0].locator.name !== undefined) expect(hits[0].locator.name).toBe('Preview');
        expect(await call('page.read_text', { targetId: hits[0].targetId, locator: hits[0].locator }))
          .toEqual({ text: 'Preview', truncated: false });
      }
      expect(await guest('window.previews')).toEqual([]);
      // Exercise the still-visible document before restoring the original one.
      // A listener left on either document could swallow its next business click.
      const swapped = mode !== 'live';
      const pressed = (parcel: string) => ['pointerdown', 'mousedown', 'click'].map(type => [parcel, type, true]);
      if (swapped) {
        await press(point);
        await vi.waitFor(async () => expect(await guest('window.previews')).toEqual(pressed('31')));
        expect(await guest('window.inspectPanels()')).toMatchObject({ live: ready, archive: 'Previewing 31' });
      }
      await press(swapped ? await show('live') : livePoint);
      await vi.waitFor(async () => expect(await guest('window.previews'))
        .toEqual(swapped ? [...pressed('31'), ...pressed('75')] : pressed('75')));
      expect(await guest('window.inspectPanels()')).toMatchObject({
        live: 'Previewing 75', archive: swapped ? 'Previewing 31' : archived,
      });
      expect(await session.page.locator('main').getAttribute('data-journal')).toBe('');
      expect(hits).toHaveLength(mode === 'cancel after swap' ? 0 : 1);
    } finally { rpc.close(); }
  }, 30_000);

  it('ignores a fully opaque copy scaled to zero while the only usable panel remains visible', async () => {
    await arrange();
    expect(await guest(`(() => {
      const { archive, live } = window.panels;
      archive.style.opacity = '1';
      archive.style.transform = 'scale(0)';
      return [getComputedStyle(archive).opacity, archive.getBoundingClientRect().width,
        archive.contentDocument.querySelector('#submit').offsetWidth > 0, live.getBoundingClientRect().width > 0];
    })()`)).toEqual(['1', 0, true, true]);
    const current = await reconnectDraft(draft());
    await observe();
    await approveOnce(current);
  }, 30_000);

  const layouts = ['padded', 'scaled', 'mirrored', 'rotated', 'covered'] as const;
  async function arrangePointer(layout: typeof layouts[number]) {
    await arrange();
    await reconnect();
    await session.page.locator('webview').evaluate(view =>
      (view as HTMLElement & { sendInputEvent(event: object): Promise<void> })
        .sendInputEvent({ type: 'mouseMove', x: 750, y: 270 }));
    // The intended center in content coordinates is (156, 68). Omitting the
    // frame's padding would send the pointer to the other button at (60, 44).
    const geometry = await guest(`(() => {
      const mode = '${layout}';
      const { live, archive } = window.panels;
      archive.style.pointerEvents = 'none';
      const entries = window.panels.entries = [];
      const track = el => el.addEventListener('pointerenter', event => entries.push([el.id, event.isTrusted]));
      track(archive.contentDocument.querySelector('button'));
      Object.assign(live.style, {
        left: '150px', top: '50px', padding: '24px 0 0 96px', border: '6px solid gray',
        transformOrigin: mode === 'scaled' ? 'top left' : 'center',
        transform: ({ scaled: 'scale(1.2,1.25)', mirrored: 'scaleX(-1)', rotated: 'rotate(8deg)' })[mode] || 'none',
      });
      const doc = live.contentDocument;
      const button = doc.querySelector('#submit');
      button.style.cssText = 'position:absolute;left:120px;top:48px;width:72px;height:40px';
      const other = button.cloneNode(true);
      other.id = 'adjacent';
      other.style.left = '24px';
      other.style.top = '24px';
      button.before(other);
      other.onclick = () => { doc.querySelector('#receipt').textContent = 'Wrong approval'; };
      track(button);
      track(other);
      if (mode === 'covered') {
        const cover = document.createElement('div');
        cover.id = 'cover';
        cover.style.cssText = 'position:absolute;left:365px;top:120px;width:90px;height:60px;background:gray;z-index:2';
        document.body.append(cover);
        track(cover);
      }
      const style = getComputedStyle(live);
      const matrix = new DOMMatrix(style.transform === 'none' ? undefined : style.transform);
      const [ox, oy] = style.transformOrigin.split(' ').map(parseFloat);
      const center = new DOMPoint(258 - ox, 98 - oy).matrixTransform(matrix);
      const hit = document.elementFromPoint(150 + ox + center.x, 50 + oy + center.y);
      return { intended: doc.elementFromPoint(156, 68).id, missed: doc.elementFromPoint(60, 44).id,
        hit: hit === live ? 'frame' : hit?.id, flipped: matrix.a < 0, rotated: matrix.b !== 0 };
    })()`);
    expect(geometry).toMatchObject({
      intended: 'submit', missed: 'adjacent', flipped: layout === 'mirrored', rotated: layout === 'rotated',
      hit: layout === 'covered' ? 'cover' : 'frame',
    });
    await checkState(ready);
  }

  for (const type of ['hover', 'click'] as const) {
    it.each(layouts)(type + ' on a %s frame never enters or presses the adjacent namesake', async layout => {
      await arrangePointer(layout);
      const required = layout === 'padded' || layout === 'scaled';
      // A refusal must stop before the next real action. Give that action its
      // own host control so a correct transformed click can also complete.
      if (!required) await session.page.locator('main').evaluate(main => {
        const finish = document.createElement('button');
        finish.id = 'finish-point';
        finish.textContent = 'Finish';
        finish.style.cssText = 'position:absolute;top:12px;left:500px';
        finish.dataset.events = '';
        finish.onpointerdown = finish.onclick = event => {
          event.stopPropagation();
          finish.dataset.events += event.type + '/' + event.isTrusted + ' ';
        };
        main.append(finish);
      });
      const action: Step = { id: 'point', type, source: 'agent', target, locator: { css: '#submit' } };
      const follow: Step = { id: 'finish', type: 'click', source: 'agent', target: host, locator: { css: '#finish-point' } };
      const result = await run({ schema: 'electron-auto-test/step/v2', app: { name: 'Parcel ledger' },
        steps: required ? [action] : [action, follow] });
      const entries = await guest('window.panels.entries') as unknown[];
      const reached = required || ((layout === 'mirrored' || layout === 'rotated') && entries.length > 0);
      await checkState(reached && type === 'click' ? accepted : ready);
      expect.soft(entries).toEqual(reached ? [['submit', true]] : []);
      if (!required) expect.soft(await session.page.locator('#finish-point').getAttribute('data-events'))
        .toBe(reached ? 'pointerdown/true click/true ' : '');
      if (reached) {
        expect(result.ok, result.error).toBe(true);
        expect(result.progress).toEqual(required ? { point: 'pass' } : { point: 'pass', finish: 'pass' });
        expect(await read()).toEqual({ text: type === 'click' ? accepted : ready, truncated: false });
      } else {
        const reason = layout === 'covered' ? /遮挡|覆盖|命中|挡住|阻挡|覆盖层|blocked|occluded|covered|intercept/i
          : /变换|旋转|镜像|缩放|坐标|映射|翻转|transform|rotate|mirror|scale|coordinate/i;
        expect(result, JSON.stringify(result)).toMatchObject({
          ok: false, failedStepId: 'point', error: expect.stringMatching(reason),
        });
        expect(result.progress).toEqual({ point: 'fail' });
      }
    }, 30_000);
  }

  async function withSelfParent(exercise: () => Promise<void>) {
    await arrange();
    await reconnect();
    // An unbounded synchronous parent walk would also prevent the renderer from
    // running cleanup. Trip a local guard and fail the test even if a caller swallows it.
    try {
      expect(await guest(`(() => {
        const frame = window.panels.live;
        const child = frame.contentWindow;
        const original = Object.getOwnPropertyDescriptor(child, 'parent');
        let reads = 0;
        window.restoreChildParent = () => {
          if (original) Object.defineProperty(child, 'parent', original);
          else delete child.parent;
          delete window.restoreChildParent;
          return { restored: child.parent === window, tripped: reads > 256 };
        };
        Object.defineProperty(child, 'parent', { configurable: true, get() {
          if (++reads > 256) throw new Error('Cyclic window.parent traversal');
          return child;
        } });
        return child.parent === child && child.frameElement === frame && window.parent === window;
      })()`)).toBe(true);
      await exercise();
      expect(await guest('window.panels.live.contentWindow.parent === window.panels.live.contentWindow')).toBe(true);
      await checkState(ready);
    } finally {
      expect(await guest('window.restoreChildParent()')).toEqual({ restored: true, tripped: false });
    }
  }

  it('reads the business frame promptly when its application exposes itself as window.parent', async () => {
    await withSelfParent(async () => {
      const nodes: Node[] = await probe('page.snapshot', {}, 3_000) ?? [];
      expect.soft(nodes.filter(n => n.visible && n.role === 'button').map(n => n.name)).toEqual([approve.name]);
      expect.soft(await probe('page.read_text', {}, 3_000))
        .toEqual({ text: approve.name + '\n' + ready, truncated: false });
      expect.soft(await probe('page.read_text', { locator: region }, 3_000))
        .toEqual({ text: ready, truncated: false });
    });
  }, 30_000);

  const route = { role: 'combobox', name: 'Delivery route', textExact: true };
  async function mountRoutes() {
    await guest(`(() => {
      const panels = window.panels;
      panels.routeLog = [];
      for (const name of ['live', 'archive']) {
        const doc = panels[name].contentDocument;
        const label = name === 'live' ? 'Coastal' : 'Retired';
        doc.body.insertAdjacentHTML('beforeend', '<select aria-label="Delivery route">' +
          '<option value="">Pickup</option><option value="post">' + label + ' express</option>' +
          (name === 'archive' ? '<option value="old">Former route</option>' : '') +
          '</select><output>Pending</output>');
        const field = doc.querySelector('select');
        for (const type of ['focus', 'input', 'change']) field.addEventListener(type, () => {
          panels.routeLog.push([name, type, field.value]);
          if (type === 'change') doc.querySelector('output').value = label + ' booked ' + field.value;
        });
      }
    })()`);
    await checkRoutes(false);
  }

  async function checkRoutes(booked: boolean) {
    const state = await guest(`(() => {
      const read = ({ contentDocument: doc }) => {
        const field = doc.querySelector('select');
        return [field.value, field.selectedOptions[0].label, doc.querySelector('output').value];
      };
      const { live, archive, routeLog } = window.panels;
      return { live: read(live), archive: read(archive), routeLog };
    })()`);
    expect.soft(state).toEqual({
      live: booked ? ['post', 'Coastal express', 'Coastal booked post'] : ['', 'Pickup', 'Pending'],
      archive: ['', 'Pickup', 'Pending'],
      routeLog: booked ? [['live', 'input', 'post'], ['live', 'change', 'post']] : [],
    });
  }

  it('page.read_options lists only the visible choices without interaction under a self-referencing parent', async () => {
    await withSelfParent(async () => {
      await mountRoutes();
      try {
        expect(await probe('page.read_options', { locator: route }, 3_000)).toEqual({
          disabled: false, nextOffset: null, options: [
            { label: 'Pickup', value: '', group: null, selected: true, disabled: false },
            { label: 'Coastal express', value: 'post', group: null, selected: false, disabled: false },
          ],
        });
      } finally { await checkRoutes(false); }
    });
  }, 30_000);

  it.each(['post', 'old'])('select under a self-referencing parent checks the visible options for %s', async value => {
    await withSelfParent(async () => {
      await mountRoutes();
      const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'Parcel ledger' }, steps: [
        { id: 'route', source: 'agent', type: 'select', target, locator: route, params: { value } },
      ] };
      try {
        const reply = await client.callTool({ name: 'actions.execute_steps', arguments: { script, includeProgress: true } },
          undefined, { timeout: 5_000 });
        const text = replyText(reply);
        expect(reply.isError, text).not.toBe(true);
        const result = JSON.parse(text);
        if (value === 'post') expect(result, text).toMatchObject({ ok: true, progress: { route: 'pass' } });
        else expect(result, text).toMatchObject({
          ok: false, failedStepId: 'route', progress: { route: 'fail' }, error: expect.stringMatching(/选项|option/i),
        });
      } finally { await checkRoutes(value === 'post'); }
    });
  }, 30_000);

  it('keeps a script-only guest empty in the snapshot and whole-document read', async () => {
    await reconnect();
    expect(await guest('[document.body.textContent, document.body.innerText.trim(), window.frames.length]'))
      .toEqual(['// ' + sourceOnly, '', 0]);
    const nodes = await call<Node[]>('page.snapshot', { targetId: target });
    expect(JSON.stringify(nodes)).not.toContain(sourceOnly);
    expect(nodes.filter(n => n.visible && n.role === 'button')).toEqual([]);
    expect(await call('page.read_text', { targetId: target })).toEqual({ text: '', truncated: false });
    expect(await guest('window.journal')).toEqual([]);
    expect(await session.page.locator('main').getAttribute('data-journal')).toBe('');
  }, 30_000);

  it('recognizes a late navigation of a blank frame after reconnect without adopting the hidden copy', async () => {
    await arrange(false, true);
    const script = await reconnectDraft(draft());
    const before = await client.callTool({ name: 'page.snapshot', arguments: { targetId: target } });
    if (!before.isError) {
      const visible = (JSON.parse(replyText(before)) as Node[]).filter(n => n.visible);
      expect(visible.filter(n => n.role === 'button')).toEqual([]);
      expect(JSON.stringify(visible)).not.toContain(sourceOnly);
    }
    expectReadFailure(await client.callTool({ name: 'page.read_text', arguments: { targetId: target, locator: region } }),
      [archived, sourceOnly]);
    await checkState(null);
    await refuseClick(unavailable, null);
    expect(await guest(`window.mountPanel('live', '${ready}')`)).toBe(ready);
    await observe();
    await approveOnce(script);
  }, 30_000);

  async function mountShadowParcel(surface: 'shell' | 'sibling') {
    expect(await guest(`(() => {
      const frame = ${surface === 'sibling' ? 'window.panels.blank' : 'null'};
      const doc = frame ? frame.contentDocument : document;
      if (frame) {
        frame.style.width = '174px';
        doc.body.replaceChildren();
      }
      const owner = window.shadowOwner = doc.createElement('section');
      owner.id = 'parcel-component';
      const root = owner.attachShadow({ mode: 'open' });
      root.innerHTML = '<button data-testid="approve-42" style="width:144px;height:42px">Approve parcel</button>' +
        '<div data-testid="status-42">Parcel 42 ready</div>';
      doc.body.append(owner);
      const button = root.querySelector('button');
      const receipt = root.querySelector('div');
      const events = [];
      for (const type of ['pointerdown', 'click']) button.addEventListener(type, event => {
        events.push([type, event.isTrusted]);
        if (type === 'click') receipt.textContent = 'Parcel 42 accepted';
      });
      window.shadowState = () => ({ events, receipt: receipt.innerText });
      const box = button.getBoundingClientRect();
      const x = box.left + box.width / 2, y = box.top + box.height / 2;
      const parent = frame?.getBoundingClientRect();
      const live = window.panels.live;
      const peer = live.contentDocument.querySelector('button');
      const at = peer.getBoundingClientRect(), outer = live.getBoundingClientRect();
      return {
        lightButtons: doc.querySelectorAll('button').length,
        names: [button.innerText, peer.innerText],
        shadowReachable: root.elementFromPoint(x, y) === button && doc.elementFromPoint(x, y) === owner &&
          (!frame || document.elementFromPoint(parent.x + x, parent.y + y) === frame),
        peerReachable: live.contentDocument.elementFromPoint(at.x + 8, at.y + 8) === peer &&
          document.elementFromPoint(outer.x + at.x + 8, outer.y + at.y + 8) === live,
      };
    })()`)).toEqual({
      lightButtons: 0, names: [approve.name, approve.name], shadowReachable: true, peerReachable: true,
    });
  }

  it('keeps an open shadow control in the guest shell distinct from its namesake inside the frame', async () => {
    await arrange();
    await mountShadowParcel('shell');
    await reconnect();
    const button = { ...approve, testId: 'approve-42' };
    const status = { testId: 'status-42' };
    const nodes: Node[] = await probe('page.snapshot') ?? [];
    expect.soft(nodes).toContainEqual(expect.objectContaining({
      role: 'button', name: approve.name, testId: button.testId, visible: true,
    }));
    expect.soft(await probe('page.read_text', { locator: status })).toEqual({ text: 'Parcel 42 ready', truncated: false });
    expect.soft(await guest('window.shadowState()')).toEqual({ events: [], receipt: 'Parcel 42 ready' });
    await checkState(ready);
    const result = await run({ schema: 'electron-auto-test/step/v2', app: { name: 'Parcel ledger' }, steps: [
      { id: 'approve-shadow', type: 'click', source: 'agent', target, locator: button },
    ] });
    expect.soft(await guest('window.shadowState()')).toEqual({
      events: [['pointerdown', true], ['click', true]], receipt: 'Parcel 42 accepted',
    });
    expect.soft(await guest('window.inspectPanels()')).toEqual({
      live: ready, archive: archived,
      journal: [['shell', 'pointerdown', 'parcel-component', true], ['shell', 'click', 'parcel-component', true]],
    });
    expect.soft(await session.page.locator('main').getAttribute('data-journal')).toBe('');
    expect.soft(await session.page.locator('#receipt').innerText()).toBe('Host waiting');
    expect.soft(result, result.error).toMatchObject({ ok: true, progress: { 'approve-shadow': 'pass' } });
    expect(await probe('page.read_text', { locator: status })).toEqual({ text: 'Parcel 42 accepted', truncated: false });
  }, 30_000);

  async function refuseTwoCandidates() {
    for (const { name, args } of [
      { name: 'page.snapshot', args: {} },
      { name: 'page.read_text', args: {} },
      { name: 'page.read_text', args: { locator: region } },
      { name: 'page.waitUntil', args: { ...condition(ready), timeoutMs: 0 } },
    ]) {
      const reply = await client.callTool({ name, arguments: { targetId: target, ...args } });
      expect.soft(reply.isError, name + ' ' + JSON.stringify(args) + ' ' + replyText(reply)).toBe(true);
      if (reply.isError) expect.soft(expectReadFailure(reply, [archived, sourceOnly])).toMatch(ambiguous);
    }
    await refuseClick(ambiguous);
  }

  it('refuses two visible candidates when one sibling has only open shadow content', async () => {
    await arrange();
    await reconnect();
    await observe();
    await mountShadowParcel('sibling');
    await refuseTwoCandidates();
    expect(await guest('window.shadowState()')).toEqual({ events: [], receipt: 'Parcel 42 ready' });
    expect(await guest('window.journal')).toEqual([]);
    expect(await session.page.locator('main').getAttribute('data-journal')).toBe('');
    await guest('window.shadowOwner.remove()');
    await observe();
    await approveOnce(draft());
  }, 30_000);

  it('refuses two visible candidates, then allows a fresh observation after disambiguation', async () => {
    await arrange();
    await reconnect();
    await observe();
    await guest("window.panels.archive.style.opacity = '1'");
    await refuseTwoCandidates();
    await guest("window.panels.archive.style.opacity = '0'");
    await observe();
    await approveOnce(draft());
  }, 30_000);

  it('does not deliver a pending press to the replacement panel when hover changes the owner', async () => {
    await arrange();
    await reconnect();
    await observe();
    await session.page.locator('webview').evaluate(view =>
      (view as HTMLElement & { sendInputEvent(event: object): Promise<void> })
        .sendInputEvent({ type: 'mouseMove', x: 750, y: 270 }));
    await guest(`(() => {
      const { live, archive } = window.panels;
      window.swapped = false;
      live.contentDocument.querySelector('#submit').addEventListener('pointerenter', event => {
        live.style.opacity = '0';
        archive.style.left = live.style.left;
        archive.style.opacity = '1';
        window.swapped = event.isTrusted;
      }, { once: true });
    })()`);
    await refuseClick(lost);
    expect(await guest('window.swapped')).toBe(true);
  }, 30_000);
});
