import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { describe, expect, it, onTestFinished } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON ?? process.env.INDEPENDENT_ORDER_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const fileRoot = fileURLToPath(new URL('./fixtures/independent-png/', import.meta.url));
const filename = 'red-2x1-stored.png';
const fields = [
  { type: 'select', html: '<select aria-label="运输"><option value="self">自取</option><option value="transit">公共交通</option></select>',
    params: { value: 'transit' }, initial: 'self', result: 'transit', events: ['input', 'change'] },
  { type: 'fill', html: '<input aria-label="备注" placeholder="待填写">',
    params: { value: '甲' }, initial: '', result: '甲', events: ['input'] },
  { type: 'selectFile', html: '<input aria-label="附件" type="file">',
    params: { files: [filename] }, initial: '', result: filename, events: ['input', 'change'] },
];
type Field = typeof fields[number];
type Scene = 'direct' | 'dialog' | 'shadow' | 'label' | 'caption' | 'rich';
type Change = 'replace' | 'rebind' | 'move';
const fill = fields.find(field => field.type === 'fill')!;
const editor = { ...fill, initial: '原备注' };
type Run = { ok: boolean; runId: string; failedStepId?: string; progress: Record<string, string> };
const position = { x: 330, y: 140, width: 160, height: 40 };

// A translucent overlay can change the padding colour. Measure the text against
// each frame's own padding and compare its visible shape with the original.
function ink(frame: PNG) {
  const at = (x: number, y: number) => 4 * ((position.y + y) * frame.width + position.x + x);
  const padding = at(10, 20);
  const samples: number[] = [];
  for (let y = 6; y < position.height - 6; y++) {
    for (let x = 6; x < position.width - 6; x++) {
      const i = at(x, y);
      if (frame.data[i + 3] !== 255) throw new Error('框内文字区不应透明');
      samples.push([0, 1, 2].reduce((total, c) => total + Math.abs(frame.data[padding + c] - frame.data[i + c]), 0));
    }
  }
  return { samples, total: samples.reduce((sum, sample) => sum + sample, 0) };
}

function checkFrame(shot: string, original: PNG) {
  expect(shot).toMatch(/^data:image\/png;base64,/);
  const png = PNG.sync.read(Buffer.from(shot.split(',')[1], 'base64'));
  for (const image of [png, original]) expect([image.width, image.height]).toEqual([640, 360]);
  const changed = (x: number, y: number) => {
    const i = (y * png.width + x) * 4;
    return [0, 1, 2, 3].some(c => Math.abs(png.data[i + c] - original.data[i + c]) > 64);
  };
  // Each edge must be visible *in the exported pixels*, even above the opaque dialog.
  for (const left of [130, position.x]) {
    expect(changed(left + 10, position.y + 20), '框内不应被实色覆盖').toBe(false);
    for (const horizontal of [true, false]) {
      const length = horizontal ? position.width : position.height;
      const ends = horizontal ? [position.y, position.y + position.height - 1] : [left, left + position.width - 1];
      for (const end of ends) {
        for (let p = 8; p < length - 8; p++) {
          const stroke = [-2, -1, 0, 1, 2].some(d =>
            horizontal ? changed(left + p, end + d) : changed(end + d, position.y + p));
          expect(stroke, `控件 x=${left} 的${horizontal ? '横' : '竖'}边 ${end}，位置 ${p}`).toBe(left === position.x);
        }
      }
    }
  }
  const prior = ink(original);
  const actual = ink(png);
  expect(prior.total, '原控件文字可见').toBeGreaterThan(2550);
  expect(actual.total, '高亮框不能遮盖原文').toBeGreaterThan(prior.total * 0.6);
  const difference = prior.samples.reduce((sum, sample, i) =>
    sum + Math.abs(sample / prior.total - actual.samples[i] / actual.total), 0);
  expect(difference, '框内必须保留派发前的文字').toBeLessThan(0.1);
  // Include the label, the sibling control and the pending result.
  for (const [left, top, width, height] of [[0, 0, 640, 30], [110, 65, 420, 45], [120, 130, 180, 60], [120, 202, 400, 42]]) {
    let wrong = 0;
    for (let y = top; y < top + height; y++) {
      const start = 4 * (y * png.width + left);
      if (!png.data.subarray(start, start + width * 4).equals(original.data.subarray(start, start + width * 4))) wrong++;
    }
    expect(wrong, '应保留派发前的标题、标签、相邻控件及待处理状态').toBe(0);
  }
}

describe.runIf(!!executablePath)('UC-07 配图与实际接收对象', () => {
  const session = useOrderSession(executablePath ? { executablePath, fixture, fileRoot } : undefined);
  const { call } = session;

  async function open(field: Field, scene: Scene) {
    const dir = await mkdtemp(join(tmpdir(), 'action-shot-identity-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const path = join(dir, '订单.json');
    const modal = scene === 'dialog' || scene === 'shadow';
    const labeled = scene === 'label' || scene === 'caption';
    const css = labeled ? '#' + scene : scene === 'rich' ? '#phrase' : '#field';
    const script = { schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps: [
      { id: 'save', type: field.type, params: field.params, source: 'agent', locator: { css } },
    ] };
    const container = modal ? 'dialog' : 'section';
    await session.page.setContent(`<!doctype html><title>订单</title>
      <style>
        body {background:#345}
        dialog::backdrop {background:#465}
        dialog, section {position:fixed; inset:50px auto auto 100px; width:440px; height:220px;
          margin:0; padding:0; border:0; background:#eee}
        h1 {margin:15px; font-size:20px; outline:0}
        label {position:absolute; left:230px; top:20px; width:140px; height:26px}
        input, select, [contenteditable] {position:absolute; left:230px; top:90px; box-sizing:border-box; width:160px;
          height:40px; padding:0 15px; border:none; background:#eee; appearance:none; outline:0; caret-color:transparent}
        [contenteditable] {line-height:40px}
        input::file-selector-button {display:none}
        #neighbor {left:30px}
        output {position:absolute; left:25px; top:160px; width:360px; height:30px; background:#bde}
      </style>
      <${container} id="order"><h1 tabindex="-1" autofocus>订单 A</h1>
        ${labeled ? '<label id="label" for="field"><span id="caption">配送备注</span></label>' : ''}
        ${scene === 'rich' ? `
          <div contenteditable="true" id="neighbor"></div>
          <div contenteditable="true" id="field"><span id="phrase">原备注</span></div>` : `
          ${scene !== 'direct' ? field.html.replace('aria-label', 'id="neighbor" aria-label') : ''}
          ${field.html.replace('aria-label', 'id="field" aria-label')}`}
        <output>待处理</output>
      </${container}>`);
    if (scene === 'shadow') await session.page.evaluate(() => {
      const field = document.getElementById('field')!;
      const shell = document.createElement('div');
      shell.id = 'shell';
      shell.style.cssText = 'position:absolute;left:220px;top:80px;width:180px;height:60px';
      field.replaceWith(shell);
      const root = shell.attachShadow({ mode: 'open' });
      field.style.left = field.style.top = '10px';
      root.append(document.querySelector('style')!.cloneNode(true), field);
    });
    if (modal) await session.page.locator('dialog').evaluate(el => (el as HTMLDialogElement).showModal());
    const targets = await call<{ id: string; title: string }[]>('app.list_targets');
    const orders = targets.filter(target => target.title === '订单');
    expect(orders).toHaveLength(1);
    const checkResult = async (text: string) => {
      expect(await call('page.read_text', { targetId: orders[0].id, locator: { css: 'output' } }))
        .toEqual({ text, truncated: false });
      expect(await session.page.locator('output').innerText()).toBe(text);
    };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    await checkResult('待处理');
    expect(await session.page.locator('#field').boundingBox()).toEqual(position);
    const actual = session.page.locator('#field');
    expect(await (scene === 'rich' ? actual.textContent() : actual.inputValue())).toBe(field.initial);
    if (labeled) expect(await session.page.locator('#label').evaluate(el =>
      (el as HTMLLabelElement).control === document.getElementById('field'))).toBe(true);
    const run = () => call<Run>('actions.execute_steps', { script, includeProgress: true });
    const save = async (runId: string, success: boolean) => {
      expect(runId).toMatch(/\S/);
      expect.soft(await call('script.export', { path, runId })).toEqual({
        path, runId, capturedStepIds: success ? ['save'] : [], missingStepIds: success ? [] : ['save'],
        notRunStepIds: [], noTargetStepIds: [],
      });
      const file = JSON.parse(await readFile(path, 'utf8'));
      const { shots, ...body } = file;
      expect(body).toStrictEqual(script);
      expect(await call('script.import', { path })).toStrictEqual(file);
      expect.soft(Object.keys(shots ?? {})).toEqual(success ? ['save'] : []);
      return shots?.save as string | undefined;
    };
    return { run, save, checkResult, css };
  }

  async function expectSuccess(field: Field, scene: Scene) {
    const { run, save, checkResult } = await open(field, scene);
    const page = session.page;
    const modal = scene === 'dialog' || scene === 'shadow';
    const dialog = page.locator('dialog:modal');
    expect(await dialog.count()).toBe(modal ? 1 : 0);
    expect(await page.locator('#neighbor').boundingBox()).toEqual({ ...position, x: 130 });
    const events = await page.evaluateHandle(() => {
      const ledger: string[] = [];
      const target = document.getElementById('shell')?.shadowRoot?.getElementById('field') ?? document.getElementById('field')!;
      for (const control of [target, document.getElementById('neighbor')!]) {
        for (const name of ['input', 'change']) control.addEventListener(name, () => {
          const value = control instanceof HTMLInputElement && control.type === 'file'
            ? control.files?.[0]?.name : control instanceof HTMLInputElement || control instanceof HTMLSelectElement
              ? control.value : control.textContent;
          ledger.push(control.id + '/' + name + '/' + value);
          const output = document.querySelector('output')!;
          output.style.background = '#edb';
          output.textContent = '已处理 ' + value;
        });
      }
      return ledger;
    });
    onTestFinished(() => events.dispose());
    const before = PNG.sync.read(await page.screenshot());
    const result = await run();
    expect(result).toMatchObject({ ok: true, progress: { save: 'pass' } });
    const expected = field.events.map(event => 'field/' + event + '/' + field.result);
    expect(await events.jsonValue()).toEqual(expected);
    await checkResult('已处理 ' + field.result);
    const shot = await save(result.runId, true);
    expect(await dialog.count()).toBe(modal ? 1 : 0);
    if (scene === 'rich') {
      expect(await page.locator('#neighbor').textContent()).toBe('');
      expect(await page.locator('#field').textContent()).toBe(field.result);
    } else {
      expect(await page.locator('#neighbor').inputValue()).toBe(field.initial);
      if (field.type === 'selectFile') {
        const contents = await page.locator('#field').evaluate(async el =>
          Promise.all(Array.from((el as HTMLInputElement).files!, async f => Array.from(new Uint8Array(await f.arrayBuffer())))));
        expect(contents).toEqual([[...await readFile(join(fileRoot, filename))]]);
      } else expect(await page.locator('#field').inputValue()).toBe(field.result);
    }
    expect(await events.jsonValue()).toEqual(expected);
    await checkResult('已处理 ' + field.result);
    checkFrame(shot!, before);
  }

  async function expectBlocked(field: Field, scene: Scene, change: Change, left: number) {
    const { run, save, checkResult, css } = await open(field, scene);
    const page = session.page;
    // Arm only after setup. Capture both nodes even if one becomes detached.
    const probe = await page.evaluateHandle(({ x, change, css }) => {
      const a = document.getElementById('field')!;
      const b = change === 'replace' ? a.cloneNode(true) as HTMLElement : document.getElementById('neighbor')!;
      const area = a.getBoundingClientRect();
      const anchor = document.querySelector(css)!.getBoundingClientRect();
      // At the same position A and B have identical markup.
      if (change === 'replace' && x !== area.left) b.style.left = x - 100 + 'px';
      const label = document.querySelector('label');
      const phrase = document.getElementById('phrase');
      const events: string[] = [];
      for (const [owner, control] of [['A', a], ['B', b]] as const) {
        for (const name of ['pointerdown', 'mousedown', 'click', 'keydown', 'beforeinput', 'input', 'change']) {
          control.addEventListener(name, () => {
            const value = control instanceof HTMLInputElement && control.type === 'file'
              ? Array.from(control.files!, file => file.name).join(',') : control instanceof HTMLInputElement || control instanceof HTMLSelectElement
                ? control.value : control.textContent;
            events.push(owner + '/' + name + '/' + value);
            if (name === 'input' || name === 'change') document.querySelector('output')!.textContent = '已处理 ' + owner + '/' + value;
          });
        }
      }
      // Detect an exact frame over the receiver or the requested locator. A frame
      // over just the locator must still expose misdelivery, and also fails below.
      const frames = new Map<Element, 'receiver' | 'locator'>();
      const seen: number[][] = [];
      let removed: 'receiver' | 'locator' | undefined;
      const observer = new MutationObserver(records => {
        for (const record of records) {
          for (const node of record.addedNodes) {
            if (!(node instanceof Element)) continue;
            for (const element of [node, ...node.querySelectorAll('*')]) {
              const bounds = element.getBoundingClientRect();
              const style = getComputedStyle(element);
              if (!bounds.width || !bounds.height || style.visibility !== 'visible' || Number(style.opacity) === 0) continue;
              const border = ['top', 'right', 'bottom', 'left'].every(side =>
                parseFloat(style.getPropertyValue('border-' + side + '-width')) > 0 &&
                !style.getPropertyValue('border-' + side + '-color').endsWith(', 0)'));
              if (!border && !(parseFloat(style.outlineWidth) > 0 && style.outlineStyle !== 'none')) continue;
              seen.push([bounds.x, bounds.y, bounds.width, bounds.height]);
              const sides = ['left', 'right', 'top', 'bottom'] as const;
              if (sides.every(side => Math.abs(bounds[side] - area[side]) <= 3)) frames.set(element, 'receiver');
              else if (sides.every(side => Math.abs(bounds[side] - anchor[side]) <= 3)) frames.set(element, 'locator');
            }
          }
          for (const node of record.removedNodes) {
            const match = [...frames].find(([frame]) => node.contains(frame) && !frame.isConnected);
            if (!match) continue;
            observer.disconnect();
            removed = match[1];
            if (change === 'rebind') label!.htmlFor = b.id;
            else if (change === 'move') b.append(phrase!);
            else a.replaceWith(b);
            if (!label && !phrase && x !== area.left) document.querySelector('h1')!.textContent = '订单 B';
            return;
          }
        }
      });
      observer.observe(document.documentElement, { subtree: true, childList: true });
      const replaced = () => a !== b && !a.isConnected && document.getElementById('field') === b;
      return { observer, seen, replaced, read: () => ({
        removed, aAttached: a.isConnected, bAttached: b.isConnected, events,
        a: a instanceof HTMLInputElement || a instanceof HTMLSelectElement ? a.value : a.textContent,
        b: b instanceof HTMLInputElement || b instanceof HTMLSelectElement ? b.value : b.textContent,
        associated: label ? (label.control === b ? 'B' : label.control === a ? 'A' : 'none') :
          phrase ? (phrase.parentElement === b ? 'B' : phrase.parentElement === a ? 'A' : 'none') : null,
      }) };
    }, { x: left, change, css });
    onTestFinished(async () => {
      try { await probe.evaluate(p => p.observer.disconnect()); }
      finally { await probe.dispose(); }
    });
    const read = () => probe.evaluate(p => p.read());
    expect(await read()).toEqual({
      removed: undefined, aAttached: true, bAttached: change !== 'replace', a: field.initial,
      b: change === 'move' ? '' : field.initial, events: [], associated: scene === 'direct' ? null : 'A',
    });
    const result = await run();
    const stopped = {
      removed: 'receiver', aAttached: change !== 'replace', bAttached: true, events: [],
      a: change === 'move' ? '' : field.initial, b: field.initial, associated: scene === 'direct' ? null : 'B',
    };
    const state = await read();
    const seen = await probe.evaluate(p => p.seen);
    expect(state.removed, '仅在本步骤目标框退场时换单，观察到的框 ' + JSON.stringify(seen)).toBeDefined();
    expect.soft(state, scene + '/' + change + ' 应框住接收控件且换件后不应派发').toEqual(stopped);
    expect(await page.locator(change === 'replace' ? '#field' : '#neighbor').boundingBox()).toEqual({ ...position, x: left });
    if (scene === 'direct') {
      expect(await probe.evaluate(p => p.replaced())).toBe(true);
      expect(await page.locator('h1').innerText()).toBe(left === position.x ? '订单 A' : '订单 B');
    }
    expect.soft(result).toMatchObject({ ok: false, failedStepId: 'save', progress: { save: 'fail' } });
    await save(result.runId, false);
    expect.soft(await read(), field.type + ' 导出后仍未派发').toEqual(stopped);
    await checkResult('待处理');
  }

  for (const field of fields) {
    it(`${field.type} 在实心原生模态框内操作一次，导出的图只框住弹窗中的目标`,
      () => expectSuccess(field, 'dialog'), 30_000);
    it.each([130, 330])(`${field.type} 绘制层清除时由 x=%i 的同标识订单接替，拒绝派发且不保存凭证`,
      left => expectBlocked(field, 'direct', 'replace', left), 30_000);
  }

  for (const via of ['label', 'caption'] as const) {
    it(`从 ${via} 填写时只框住实际接收输入的控件`, () => expectSuccess(fill, via), 30_000);
    it(`从 ${via} 填写，绘框退场后标签改绑应停止`, () => expectBlocked(fill, via, 'rebind', 130), 30_000);
    it(`从 ${via} 填写，绘框退场后同标识换件应停止`, () => expectBlocked(fill, via, 'replace', 330), 30_000);
  }

  it('原生模态框内的开放 shadow root 输入框上方必须有框', () => expectSuccess(fill, 'shadow'), 30_000);
  it('定位富文本内文字，填写并框住实际编辑宿主', () => expectSuccess(editor, 'rich'), 30_000);
  it('富文本内同一文字节点转移到另一编辑宿主时停止', () => expectBlocked(editor, 'rich', 'move', 130), 30_000);
});
