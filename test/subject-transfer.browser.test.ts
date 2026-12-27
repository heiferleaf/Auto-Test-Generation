import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { KernelSession } from '../src/session/kernel-session';
import { useOrderSession } from './helpers/independent-order-session';
import { withScreenshotTransport } from './helpers/screenshot-transport';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const script = { schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps: [
  { id: 'edit', type: 'fill', source: 'agent', locator: { css: '#note' }, params: { value: '新备注' } },
] };

function expectMarkedNote(shot: string, x: number) {
  expect(shot).toMatch(/^data:image\/png;base64,/);
  const png = PNG.sync.read(Buffer.from(shot.split(',')[1], 'base64'));
  expect([png.width, png.height]).toEqual([640, 360]);
  const pixel = (left: number, top: number) => {
    const offset = (top * png.width + left) * 4;
    return [...png.data.subarray(offset, offset + 4)];
  };
  expect(pixel(170, 16), '配图必须来自写入前').toEqual([17, 85, 51, 255]);
  const blue = (u: number, v: number) => {
    const [r, g, b, a] = pixel(u, v);
    return a === 255 && b > r + 50 && b > g + 40;
  };
  for (const left of [60, 360]) {
    // Sample the amber field away from the text. Allow a translucent highlight.
    for (const v of [98, 110, 122]) for (const u of [80, 110, 140]) {
      const [r, g, b, a] = pixel(left + u, v);
      expect(a === 255 && r > 180 && r > b + 30 && g > b + 15, '控件底色 x=' + left).toBe(left === x);
    }
    for (const [u, v, dx, dy, length] of [[left, 90, 0, 1, 40], [left + 160, 90, 0, 1, 40],
      [left, 90, 1, 0, 160], [left, 130, 1, 0, 160]]) {
      for (let p = 6; p < length - 6; p++) {
        const marked = [-2, -1, 0, 1, 2].some(d => blue(u + p * dx + d * dy, v + p * dy + d * dx));
        expect(marked, '蓝框坐标 ' + (u + p * dx) + ',' + (v + p * dy)).toBe(left === x);
      }
    }
  }
}

describe.runIf(!!executablePath)('UC-07 预拍、清框与写入之间的变动', () => {
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call } = session;

  for (const mode of ['保持缓冲', '更换缓冲', '保持显示区', '更换显示区', '保持位置', '移动控件']) {
    it(mode, async () => {
      const code = mode.endsWith('显示区');
      const editor = code || mode.endsWith('缓冲');
      const replace = mode === '更换缓冲';
      const transfer = mode === '更换显示区';
      const blocked = replace || transfer;
      const move = mode === '移动控件';
      const { page } = session;
      const field = editor ? '<div id="note" role="textbox" tabindex="0">原备注</div>' : '<input id="note" value="原备注">';
      await page.setContent(`<!doctype html><title>订单</title>
        <style>
          #note, [role=code] {position:absolute; left:60px; top:90px; width:160px; height:40px; background:#fc7;
            border:none; box-sizing:border-box; padding:0 10px}
          [role=code] #note {position:static; width:0; height:20px; padding:0; white-space:nowrap}
          output {position:absolute; left:15px; top:10px; width:180px; height:30px; background:#153}
        </style>
        ${code ? '<div role="code">' + field + '</div>' : field}
        <output>待处理</output>
        <script>(() => {
          const note = document.querySelector('#note');
          const owner = note.closest('[role=code]');
          const events = [];
          const record = (owner, event, value) => {
            events.push([owner, event.type, event.isTrusted, value, cleared]);
            document.querySelector('output').style.background = '#fcc';
            document.querySelector('output').textContent = owner + '/' + value;
          };
          // Identical content, host and selection. Only the native editing buffer changes.
          const buffers = ${editor} ? ['A', 'B'].map(owner => {
            const ec = new EditContext({ text: '原备注', selectionStart: 3, selectionEnd: 3 });
            ec.addEventListener('textupdate', event => {
              note.textContent = ec.text;
              record(owner, event, ec.text);
            });
            return ec;
          }) : [];
          if (buffers.length) {
            note.editContext = buffers[0];
            note.onkeydown = event => {
              if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
                event.preventDefault();
                note.editContext.updateSelection(0, note.editContext.text.length);
              }
            };
          } else note.oninput = event => record('A', event, note.value);

          const original = (owner ?? note).getBoundingClientRect();
          let frame, cleared = false, moved = false;
          const observer = new MutationObserver(records => {
            for (const record of records) for (const node of record.addedNodes) {
              if (frame || !(node instanceof Element)) continue;
              for (const el of [node, ...node.querySelectorAll('*')]) {
                const style = getComputedStyle(el), box = el.getBoundingClientRect();
                if (!parseFloat(style.borderTopWidth) && !parseFloat(style.outlineWidth)) continue;
                if (!['left','top','right','bottom'].every(side => Math.abs(box[side] - original[side]) <= 3)) continue;
                frame = el;
                if (${move}) {
                  note.style.left = '360px';
                  moved = frame.isConnected && note.getBoundingClientRect().left > original.right;
                }
                break;
              }
            }
            if (frame && !frame.isConnected) {
              observer.disconnect();
              cleared = true;
              if (${replace}) note.editContext = buffers[1];
              if (${transfer}) {
                const other = owner.cloneNode(false);
                owner.after(other);
                other.moveBefore(note, null);
                owner.remove();
              }
            }
          });
          observer.observe(document.documentElement, { childList: true, subtree: true });
          window.readOrder = () => ({
            same: document.querySelector('#note') === note, sameOwner: owner === note.closest('[role=code]'),
            x: (note.closest('[role=code]') ?? note).getBoundingClientRect().x,
            current: buffers.indexOf(note.editContext), models: buffers.map(ec => ec.text),
            displayed: buffers.length ? note.textContent : note.value, events, cleared, moved,
          });
        })()</script>`);
      const read = () => page.evaluate('readOrder()');
      const initial = { same: true, sameOwner: true, x: 60, current: editor ? 0 : -1, models: editor ? ['原备注', '原备注'] : [],
        displayed: '原备注', events: [], cleared: false, moved: false };
      expect(await read()).toEqual(initial);
      expect(await call('script.open', { script })).toMatchObject({ opened: true });
      const result = await call<{ runId: string }>('actions.execute_steps', { script, includeProgress: true });
      const expected = { ...initial, cleared: true, moved: move, sameOwner: !transfer, x: move ? 360 : 60,
        current: replace ? 1 : initial.current, models: editor && !blocked ? ['新备注', '原备注'] : initial.models,
        displayed: blocked ? '原备注' : '新备注',
        events: blocked ? [] : [['A', editor ? 'textupdate' : 'input', true, '新备注', true]] };
      expect.soft(await read()).toEqual(expected);
      expect.soft(result).toMatchObject(blocked ? { ok: false, failedStepId: 'edit', progress: { edit: 'fail' } }
        : { ok: true, progress: { edit: 'pass' } });
      const dir = await mkdtemp(join(tmpdir(), 'subject-transfer-'));
      onTestFinished(() => rm(dir, { recursive: true, force: true }));
      const path = join(dir, '订单.json');
      const { runId } = result;
      expect(runId).toMatch(/\S/);
      const receipt = await call('script.export', { path, runId });
      const { shots, ...saved } = JSON.parse(await readFile(path, 'utf8'));
      // Missing is safe on movement. An implementation that follows the same
      // object must actually show the new location and no stale frame.
      const captured = !blocked && (!move || shots?.edit !== undefined);
      if (captured) expectMarkedNote(shots?.edit, expected.x);
      expect.soft(receipt).toEqual({ path, runId,
        capturedStepIds: captured ? ['edit'] : [], missingStepIds: captured ? [] : ['edit'],
        notRunStepIds: [], noTargetStepIds: [] });
      expect(saved).toStrictEqual(script);
      expect.soft(Object.keys(shots ?? {})).toEqual(captured ? ['edit'] : []);
      expect.soft(await read()).toEqual(expected);
      expect(await page.locator('output').innerText()).toBe(blocked ? '待处理' : 'A/新备注');
    }, 30_000);
  }
});

describe.runIf(!!executablePath)('独立内嵌页派发前更换控件', () => {
  const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const guest = (source: string) => session.page.locator('webview').evaluate((view, code) =>
    (view as HTMLElement & { executeJavaScript(text: string): Promise<unknown> }).executeJavaScript(code), source);

  it.each(['selectFile', 'hover'] as const)('%s 最后一次定位时同位置同标识换件，两个接收者都应没有操作', async type => {
    const fileAction = type === 'selectFile';
    await session.page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    const targets = await session.call<{ id: string; type: string }[]>('app.list_targets');
    const guests = targets.filter(t => t.type === 'webview');
    expect(guests).toHaveLength(1);
    const target = guests[0].id;
    const root = fileURLToPath(new URL('./fixtures/independent-png/', import.meta.url));
    const file = 'red-2x1-stored.png';
    vi.stubEnv('ATG_TEST_FILE_ROOT', root);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const mount = async () => {
      await session.page.locator('webview').evaluate(view =>
        (view as HTMLElement & { sendInputEvent(e: object): Promise<void> }).sendInputEvent({ type: 'mouseMove', x: 2, y: 2 }));
      await guest(`(() => {
      document.body.innerHTML = '<input type="${fileAction ? 'file' : 'button'}" id="proof" style="margin:40px;width:240px;height:40px">';
      const a = document.querySelector('input'), b = a.cloneNode(true), events = [];
      for (const [owner, el] of [['A', a], ['B', b]]) {
        el.onclick = event => event.preventDefault();
        const pointer = ['pointerenter', 'pointerdown', 'mousedown', 'click'];
        if (owner === 'B') pointer.push('pointerover', 'pointermove', 'mouseover', 'mouseenter', 'mousemove');
        for (const name of pointer) el.addEventListener(name, event => events.push([owner, name, event.isTrusted]));
        for (const name of ['input', 'change']) el.addEventListener(name, () =>
          events.push([owner, name, el.files?.[0]?.name]));
      }
      window.replaceProof = () => a.replaceWith(b);
      window.readProof = async () => ({
        attached: [a.isConnected, b.isConnected], events,
        files: await Promise.all([a,b].map(el => Promise.all(Array.from(el.files ?? [],
          async f => Array.from(new Uint8Array(await f.arrayBuffer()))))))
      });
      })()`);
    };
    const initial = { attached: [true, false], events: [], files: [[], []] };
    let phase: 'idle' | 'control' | 'replace' = 'idle';
    const methods: string[] = [];
    const requests = new Map<string, number>();
    const handles = new Map<string, number>();
    let boundary = -1, index = 0, replaced = false, deliveries = 0;
    // Trace a file delivery to its node, or the mouse coordinates to the
    // callable that produced them. Pause the corresponding outbound lookup
    // on replay. Neither the command nor Chromium's reply is modified.
    await withScreenshotTransport(session.workbenchUrl, async command => {
      if (phase !== 'control' || !command.path.endsWith('/' + target)) return;
      const node = command.result.result;
      const lookup = requests.get(command.stream + '/' + command.id);
      if (lookup === undefined) return;
      if (node && (node.subtype === 'node' || node.type === 'function') && 'objectId' in node) {
        handles.set(command.stream + '/' + node.objectId, lookup);
      }
      const point = node?.value;
      if (!fileAction && boundary < 0 && point && typeof point === 'object' && 'x' in point && 'y' in point)
        boundary = handles.get(command.stream + '/' + command.objectId) ?? -1;
    }, async adapter => {
      const kernel = new KernelSession(adapter, () => undefined);
      const run = () => kernel.playback({ schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps: [
        { id: 'proof', type, source: 'agent', target, locator: { css: '#proof' },
          ...(fileAction ? { params: { files: [file] } } : {}) },
      ] });
      try {
        await mount();
        expect(await guest('readProof()')).toEqual(initial);
        phase = 'control';
        const control = await run();
        phase = 'idle';
        expect(control).toMatchObject({ ok: true });
        expect(await guest('readProof()')).toEqual(fileAction
          ? { ...initial, events: [['A', 'input', file], ['A', 'change', file]], files: [[[...await readFile(join(root, file))]], []] }
          : { ...initial, events: [['A', 'pointerenter', true]] });
        expect(deliveries).toBe(fileAction ? 1 : 0);
        expect(boundary, JSON.stringify(methods)).toBeGreaterThan(0);
        await mount();
        expect(await guest('readProof()')).toEqual(initial);
        deliveries = 0;
        phase = 'replace';
        const result = await run();
        phase = 'idle';
        expect(replaced).toBe(true);
        expect.soft(await guest('readProof()')).toEqual({ ...initial, attached: [false, true] });
        expect.soft(deliveries).toBe(0);
        expect(result).toMatchObject({ ok: false, failedStepId: 'proof' });
      } finally { kernel.dispose(); }
    }, { beforeRequest: async ({ path, method, id, stream, objectId }) => {
      if (phase === 'idle' || !path.endsWith('/' + target)) return;
      if (method === 'DOM.setFileInputFiles') {
        deliveries++;
        if (phase === 'control' && fileAction) boundary = handles.get(stream + '/' + objectId) ?? -1;
      }
      if (method !== 'Runtime.evaluate' && method !== 'Runtime.callFunctionOn') return;
      if (phase === 'control') {
        requests.set(stream + '/' + id, methods.length);
        methods.push(method);
      } else if (!replaced) {
        expect(method).toBe(methods[index]);
        if (index++ === boundary) {
          await guest('replaceProof()');
          replaced = true;
        }
      }
    } });
  }, 30_000);
});
