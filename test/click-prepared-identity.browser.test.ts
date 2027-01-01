import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { RunResultWithProgress } from '../src/types/run';
import { SCRIPT_SCHEMA, type Locator, type Script, type Step } from '../src/types/step';
import { surfaces, type Surface, useScopedClickSession } from './helpers/scoped-click-session';
import { expectReadFailure } from './helpers/read-text-failure';
import { expectTargetRefusal } from './helpers/target-refusal';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
type Change = '稳定' | '换按钮' | '仅换接收按钮' | '仅换定位文案' | '原件改成删除';
type Scene = '普通按钮' | '范围精确文字' | '旧选择器失效' | '长标题' | '录制原稿' | '原生折叠面板';
const prefix = 'Coastal monitoring stations - monthly equipment inspection, maintenance, shipping and delivery review. '.repeat(2);
const extended: [Scene, Locator][] = [
  ['范围精确文字', { css: 'section button', text: '订单 B', textExact: true }],
  ['旧选择器失效', { css: '#retired-approve', testId: 'approve' }],
  ['长标题', { text: prefix + 'Order B', textExact: true }],
];
const box = (scene: Scene) => scene === '长标题' ? [370, 20, 300, 80] : [300, 48, 160, 40];
const direct: [string, Locator][] = [
  ['角色和名称', { role: 'button', name: '确认订单 B', textExact: true }],
  ['名称', { name: '确认订单 B', textExact: true }],
  ['testId', { testId: 'approve' }],
  ['CSS', { css: '#approve' }],
  ['精确文字', { text: '订单 B', textExact: true }],
  ['XPath', { xpath: '//button[@id="approve"]' }],
];
const captions: [string, Locator][] = [['CSS', { css: '#caption' }], ['testId', { testId: 'caption' }]];
const changed = /替换|脱离|移除|失效|已变|改变|变化|变更|不一致|不再匹配|detached|replaced|stale|changed|mismatch/i;

// Each document has the same two commands. The stamp identifies the run, document
// and preparation phase even when both the HTML and the coordinates stay identical.
function stamp(surface: Surface, round: number) {
  return [60 + round, 70 + surfaces.indexOf(surface) * 50, 20];
}

function prepare(surface: Surface, round: number, caption: boolean, change: Change, scene: Scene) {
  const [x, y, width, height] = box(scene);
  const title = (id: string) => scene === '长标题' ? prefix + 'Order ' + id : '订单 ' + id;
  const label = caption ? '<span id="caption" data-testid="caption" style="display:block;line-height:40px">订单 B</span>' : title('B');
  const outside = scene === '范围精确文字' ? '<button id="outside" style="left:530px">订单 B</button>' : '';
  const command = scene === '原生折叠面板'
    ? `<details><summary id="approve" aria-label="查看订单 B">${label}</summary><p>订单 B 配送详情</p></details>`
    : `<button id="approve" data-testid="approve" aria-label="确认订单 B">${label}</button>`;
  const html = `
    <style>
      main {height:140px}
      main button, main summary {position:fixed;top:${y}px;left:40px;height:${height}px;width:${width}px;box-sizing:border-box;
        padding:0;margin:0;border:0;background:#eee;color:#111;
        ${scene === '长标题' ? 'padding:0 16px;font:12px/14px Arial' : ''}}
      main #approve {left:${x}px}
      main summary {display:block;text-align:center}
      main details p {position:fixed;top:100px;left:300px;margin:0}
      main i {position:fixed;top:4px;left:4px;width:12px;height:12px;background:rgb(${stamp(surface, round)})}
      main output {position:fixed;top:110px;left:40px}
    </style>
    <i></i>${outside}<section><button id="other" aria-label="确认订单 A">${title('A')}</button>
    ${command}</section>
    <output>待处理</output>`;
  return `(() => {
    window.stopProbe?.();
    const main = document.querySelector('main');
    main.innerHTML = ${JSON.stringify(html)};
    const original = main.querySelector('#approve');
    if ('${scene}' === '旧选择器失效' && (document.querySelector('#retired-approve') ||
        document.querySelectorAll('[data-testid="approve"]').length !== 1)) throw Error('旧稿恢复前置不满足');
    if ('${scene}' === '长标题') {
      const other = main.querySelector('#other');
      if (original.innerText.slice(0, 200) !== other.innerText.slice(0, 200) ||
          original.innerText === other.innerText || original.scrollHeight > original.clientHeight) throw Error('长标题不可辨认');
    }
    const selected = () => main.querySelector('${caption ? '#caption' : '#approve'}');
    const node = selected();
    const output = main.querySelector('output');
    const events = [], controller = new AbortController();
    const panel = main.querySelector('details');
    const hits = [];
    let transitions = 0;
    const expansion = new MutationObserver(records => { transitions += records.length; });
    if (panel) expansion.observe(panel, { attributes:true, attributeFilter:['open'] });
    let removed = false;
    const observe = event => {
      const button = event.composedPath().find(el => el instanceof HTMLButtonElement || el.localName === 'summary');
      if (panel) hits.push(event.target === node ? '原文案' : event.target === selected() ? '替代文案' : '其他');
      const who = button === original ? '原件' : button?.id === 'approve' ? '替代件' : '其他';
      events.push([event.type, who, event.isTrusted, removed]);
      if (event.type === 'click') output.value += '/' + (button?.ariaLabel === '删除订单 B' ? '删除' : who);
    };
    for (const type of ['pointerdown', 'mousedown', 'click']) {
      document.addEventListener(type, observe, { capture:true, signal:controller.signal });
      // Detached originals no longer bubble to the document.
      for (const item of new Set([original, node])) item.addEventListener(type, event => {
        if (!item.isConnected && event.target === item) observe(event);
      }, { signal:controller.signal });
    }
    const bounds = el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return [x, y, width, height];
    };
    const initial = original.outerHTML;
    const frames = new Set();
    const observer = new MutationObserver(records => {
      for (const record of records) {
        for (const added of record.addedNodes) {
          if (!(added instanceof Element)) continue;
          for (const box of [added, ...added.querySelectorAll('*')]) {
            const style = getComputedStyle(box);
            if (!parseFloat(style.borderTopWidth) && !parseFloat(style.outlineWidth)) continue;
            const area = bounds(original);
            if (bounds(box).every((v, i) => Math.abs(v - area[i]) <= 4)) frames.add(box);
          }
        }
        if (![...record.removedNodes].some(n => [...frames].some(f => !f.isConnected && n.contains(f)))) continue;
        observer.disconnect();
        removed = true;
        main.querySelector('i').style.background = 'black';
        const mode = '${change}';
        if (mode === '换按钮') original.replaceWith(original.cloneNode(true));
        if (mode === '仅换接收按钮') {
          const other = original.cloneNode(false);
          other.append(node);
          original.replaceWith(other);
        }
        if (mode === '仅换定位文案') node.replaceWith(node.cloneNode(true));
        if (mode === '原件改成删除') original.setAttribute('aria-label', '删除订单 B');
        return;
      }
    });
    observer.observe(document.documentElement, { childList:true, subtree:true });
    window.stopProbe = () => { observer.disconnect(); expansion.disconnect(); controller.abort(); };
    window.readProbe = () => {
      const button = main.querySelector('#approve');
      return { events, result:output.value, removed, sameButton:button === original, sameNode:selected() === node,
        ...(panel && { hits, transitions, open:panel.open, owns:panel === button.parentNode && button.firstElementChild === selected(),
          // A closed details element can retain layout boxes for its unpainted content.
          detailVisible:document.elementFromPoint(320, 108) === panel.querySelector('p') }),
        sameHTML:button.outerHTML === initial, action:button.ariaLabel, box:bounds(button),
        hit:document.elementFromPoint(${x + width / 2}, ${y + height / 2}) === selected() };
    };
  })()`;
}

function checkPicture(shot: string, surface: Surface, round: number, scene: Scene) {
  const [targetX, y, width, height] = box(scene);
  expect(shot).toMatch(/^data:image\/png;base64,/);
  const png = PNG.sync.read(Buffer.from(shot.split(',')[1], 'base64'));
  const rgb = (x: number, y: number) => {
    const offset = 4 * (y * png.width + x);
    return [...png.data.subarray(offset, offset + 3)];
  };
  expect(rgb(8, 8)).toEqual(stamp(surface, round));
  const blue = (x: number, y: number) => {
    const [r, g, b] = rgb(x, y);
    return b > r + 50 && b > g + 40;
  };
  // Check four edges, the adjacent decoy, and the text inside each button.
  for (const x of [40, targetX, ...(scene === '范围精确文字' ? [530] : [])]) {
    for (const horizontal of [true, false]) {
      const ends = horizontal ? [y, y + height - 1] : [x, x + width - 1];
      for (const end of ends) {
        let covered = 0;
        const length = horizontal ? width : height;
        for (let p = 6; p < length - 6; p++) {
          if ([-2, -1, 0, 1, 2].some(d => horizontal ? blue(x + p, end + d) : blue(end + d, y + p))) covered++;
        }
        expect(covered, '框线 x=' + x + ' 边=' + end).toBe(x === targetX ? length - 12 : 0);
      }
    }
    // A translucent highlight may tint the background. The text must remain
    // legible against that button's own padding, including inside the outline.
    const padding = rgb(x + 10, y + height / 2);
    expect(Math.min(...padding)).toBeGreaterThan(160);
    let ink = 0;
    for (let row = y + 6; row < y + height - 6; row++) {
      for (let i = x + 40; i < x + width - 40; i++) {
        if (rgb(i, row).every((v, c) => v < padding[c] - 70)) ink++;
      }
    }
    expect(ink).toBeGreaterThan(20);
  }
}

describe.runIf(!!executablePath)('预拍后点击仍属于原订单', () => {
  const { session, call, inspect, mount } = useScopedClickSession(executablePath!);
  let round = 0;

  async function userClick(surface: Surface, panel: boolean) {
    const { page } = session;
    if (surface === '独立内嵌页') {
      await page.locator('webview').evaluate(async el => {
        const view = el as HTMLElement & { sendInputEvent(event: object): Promise<void> };
        await view.sendInputEvent({ type: 'mouseMove', x: 380, y: 68 });
        for (const type of ['mouseDown', 'mouseUp']) {
          await view.sendInputEvent({ type, x: 380, y: 68, button: 'left', clickCount: 1 });
        }
      });
      await vi.waitFor(async () => expect(await inspect(surface, 'window.readProbe().result')).toBe('待处理/原件'));
    } else {
      const scope = surface === '主页面' ? page : page.frameLocator('iframe[name="orders"]');
      const item = panel ? scope.locator('details > summary > span') : scope.getByRole('button', { name: '确认订单 B', exact: true });
      await item.click();
    }
  }

  async function recordOrder(surface: Surface, targets: Awaited<ReturnType<typeof mount>>) {
    await Promise.all(surfaces.map(s => inspect(s, prepare(s, round, false, '稳定', '录制原稿'))));
    await call('record.start');
    let stopped: { events: Pick<Step, 'type' | 'target' | 'locator'>[] };
    try { await userClick(surface, false); }
    finally { stopped = await call('record.stop'); }
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    for (const actions of [steps, stopped.events]) {
      expect(actions.map(a => [a.type, a.target ?? targets.主页面])).toEqual([['click', targets[surface]]]);
      expect(actions[0].locator).toBeDefined();
    }
    expect(steps[0].source).toBe('recorded');
    expect(steps[0].locator).toEqual(stopped.events[0].locator);
    for (const s of surfaces) {
      expect(await inspect(s, 'window.readProbe()')).toMatchObject({
        events: s === surface ? ['pointerdown', 'mousedown', 'click'].map(type => [type, '原件', true, false]) : [],
        result: s === surface ? '待处理/原件' : '待处理',
      });
    }
    return steps;
  }

  let mounted: ReturnType<typeof mount> | undefined;
  async function exercise(surface: Surface, locator: Locator | '录制原稿', caption: boolean, change: Change, scene: Scene = '普通按钮') {
    const targets = await (mounted ??= mount());
    round++;
    const stable = change === '稳定';
    const dir = await mkdtemp(join(tmpdir(), 'click-identity-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, '订单.json');
    onTestFinished(async () => { await Promise.all(surfaces.map(s => inspect(s, 'window.stopProbe?.()'))); });
    const steps: Step[] = locator === '录制原稿' ? await recordOrder(surface, targets) : [
      { id: 'approve-' + round, target: targets[surface], locator, source: 'agent', type: 'click' },
    ];
    const id = steps[0].id;
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '订单' }, steps };
    const panel = scene === '原生折叠面板';
    if (panel) {
      // Prove the fixture responds to a real click, then restore the closed panel
      // and discard all preflight events before the script binds its own object.
      await inspect(surface, prepare(surface, 0, true, '稳定', scene));
      expect(await inspect(surface, 'window.readProbe()')).toMatchObject({ open: false, transitions: 0, detailVisible: false });
      await userClick(surface, true);
      expect(await inspect(surface, 'window.readProbe()')).toMatchObject({
        events: ['pointerdown', 'mousedown', 'click'].map(type => [type, '原件', true, false]),
        hits: ['原文案', '原文案', '原文案'], open: true, transitions: 1, owns: true, detailVisible: true,
      });
    }
    await session.page.mouse.move(820, 680);
    await Promise.all(surfaces.map(s => inspect(s, prepare(s, round, caption, change, scene))));
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const before = { events: [], result: '待处理', removed: false, sameButton: true, sameNode: true,
      ...(panel && { hits: [], transitions: 0, open: false, owns: true, detailVisible: false }),
      sameHTML: true, action: panel ? '查看订单 B' : '确认订单 B', box: box(scene), hit: true };
    for (const s of surfaces) expect(await inspect(s, 'window.readProbe()'), s).toEqual(before);
    const result = await call<RunResultWithProgress & { runId: string }>('actions.execute_steps', { script, includeProgress: true });
    const renamed = change === '原件改成删除';
    const after = { ...before, removed: true, sameButton: stable || renamed || change === '仅换定位文案',
      ...(panel && stable && { hits: ['原文案', '原文案', '原文案'], transitions: 1, open: true, detailVisible: true }),
      sameNode: stable || renamed || change === '仅换接收按钮', sameHTML: !renamed, action: renamed ? '删除订单 B' : before.action,
      events: stable ? ['pointerdown', 'mousedown', 'click'].map(type => [type, '原件', true, true]) : [],
      result: stable ? '待处理/原件' : '待处理' };
    const verify = async () => {
      for (const s of surfaces) {
        expect.soft(await inspect(s, 'window.readProbe()'), [s, scene, change].join('/')).toEqual(s === surface ? after : before);
      }
    };
    await verify();
    expect.soft(result, result.error).toMatchObject(stable ? { ok: true } :
      { ok: false, failedStepId: id, error: expect.stringMatching(changed) });
    expect.soft(result.progress).toEqual({ [id]: stable ? 'pass' : 'fail' });
    if (!stable && result.error) expectReadFailure({ isError: !result.ok, content: [{ type: 'text', text: result.error }] });
    const { runId } = result;
    expect(runId).toMatch(/\S/);
    const saved = await call('script.export', { path, runId });
    const { shots, ...body } = JSON.parse(await readFile(path, 'utf8'));
    expect(body).toEqual(script);
    expect(saved).toEqual({ path, runId, capturedStepIds: stable ? [id] : [], missingStepIds: stable ? [] : [id],
      notRunStepIds: [], noTargetStepIds: [] });
    expect(Object.keys(shots ?? {})).toEqual(stable ? [id] : []);
    if (stable) checkPicture(shots[id], surface, round, scene);
    await verify();
  }

  describe.each(surfaces)('%s', surface => {
    it('Agent 用订单区域 CSS 和共用 testId 只点第二单，标识冲突或区域消失后不得改点唯一剩余按钮', async () => {
      const targets = await (mounted ??= mount());
      const id = 'sign-order-B';
      const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '订单' }, steps: [
        { id, type: 'click', source: 'agent', target: targets[surface], locator: { css: '#order-B button', testId: 'sign' } },
      ] };
      const run = () => call<RunResultWithProgress>('actions.execute_steps', { script, includeProgress: true });
      const orders = ['A', 'B'].map(order => `<section id="order-${order}">订单 ${order}
        <button type="button" data-testid="sign">确认签收</button><output>0</output></section>`).join('');
      // 内嵌页有自己的指针状态。移到两处空白区域，避免上次合法点击掩盖下一次误移入。
      async function parkPointer() {
        await session.page.mouse.move(820, 680);
        await session.page.locator('webview').evaluate(view =>
          (view as HTMLElement & { sendInputEvent(event: object): Promise<void> })
            .sendInputEvent({ type: 'mouseMove', x: 700, y: 240 }));
      }
      await parkPointer();
      onTestFinished(async () => { await Promise.all(surfaces.map(s => inspect(s, 'window.stopProbe?.()'))); });
      await Promise.all(surfaces.map(s => inspect(s, `(() => {
        window.stopProbe?.();
        const main = document.querySelector('main');
        main.innerHTML = '<style>main { height:140px }</style>' + ${JSON.stringify(orders)};
        const buttons = Array.from(main.querySelectorAll('button'));
        const counts = buttons.map(button => button.nextElementSibling);
        const events = [];
        // 按钮脱离文档后也保留回执，避免向旧节点派发却被判作安全停止。
        buttons.forEach((button, index) => {
          const order = button.parentElement.id;
          const types = ['pointerdown', 'mousedown', 'click', 'pointerenter', 'mouseenter'];
          for (const type of types) button.addEventListener(type, event => {
            if (type.endsWith('enter') && ${s === surface} && order === 'order-B' &&
                button.isConnected && button.dataset.testid === 'sign') return;
            events.push([order, type, event.isTrusted]);
            if (type === 'click') counts[index].value = String(Number(counts[index].value) + 1);
          });
        });
        window.readProbe = () => ({
          available: Array.from(main.querySelectorAll('button')).filter(button => {
            const r = button.getBoundingClientRect();
            return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === button;
          }).map(button => [button.parentElement.id, button.dataset.testid]),
          counts: counts.map(output => output.value), events,
        });
        window.stopProbe = () => { main.replaceChildren(); delete window.readProbe; delete window.stopProbe; };
      })()`)));
      const click = ['pointerdown', 'mousedown', 'click'].map(type => ['order-B', type, true]);
      let signed = 0;
      async function verify(secondTestId: string | null = 'sign') {
        for (const s of surfaces) {
          const total = s === surface ? signed : 0;
          const testId = s === surface ? secondTestId : 'sign';
          expect(await inspect(s, 'window.readProbe()'), s).toEqual({
            available: testId === null ? [['order-A', 'sign']] : [['order-A', 'sign'], ['order-B', testId]],
            counts: ['0', String(total)],
            events: Array.from({ length: total }, () => click).flat(),
          });
        }
      }
      async function sign() {
        await verify();
        const result = await run();
        signed++;
        await verify();
        expect(result, result.error).toMatchObject({ ok: true, progress: { [id]: 'pass' } });
        await parkPointer();
      }
      async function expectRefusal(secondTestId: string | null) {
        await verify(secondTestId);
        const refused = await run();
        await verify(secondTestId);
        expectTargetRefusal(refused, id);
        expect(refused.progress).toEqual({ [id]: 'fail' });
      }
      await sign();
      await inspect(surface, 'document.querySelector("#order-B button").dataset.testid = "cancel"');
      await expectRefusal('cancel');
      await inspect(surface, 'document.querySelector("#order-B button").dataset.testid = "sign"');
      await sign();
      await inspect(surface, 'document.querySelector("#order-B").remove()');
      await expectRefusal(null);
    }, 30_000);

    for (const mode of ['稳定', '换按钮'] as const) {
      it.each(direct)('%s 定位按钮，预拍后' + mode, (_, locator) => exercise(surface, locator, false, mode), 30_000);
    }
    for (const mode of ['稳定', '仅换接收按钮', '仅换定位文案'] as const) {
      it.each(captions)('%s 定位文案，预拍后' + mode, (_, locator) => exercise(surface, locator, true, mode), 30_000);
    }
    for (const mode of ['稳定', '仅换定位文案'] as const) {
      it.each(captions)('原生折叠面板 %s 定位 summary 内的 span，预拍后' + mode,
        (_, locator) => exercise(surface, locator, true, mode, '原生折叠面板'), 30_000);
    }
    for (const mode of ['稳定', '换按钮', '原件改成删除'] as const) {
      it.each(extended)('%s，预拍后' + mode, (scene, locator) => exercise(surface, locator, false, mode, scene), 30_000);
      it('录制原稿，预拍后' + mode, () => exercise(surface, '录制原稿', false, mode, '录制原稿'), 30_000);
    }
  });
});
