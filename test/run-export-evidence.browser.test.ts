import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { describe, expect, it, onTestFinished } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';
import { replyText } from './helpers/read-text-failure';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON ?? process.env.INDEPENDENT_ORDER_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const fileRoot = fileURLToPath(new URL('./fixtures/independent-png/', import.meta.url));
const draft = (...steps: object[]) => ({ schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps });
type Draft = ReturnType<typeof draft> & { shots?: Record<string, string> };
const click = (id: string, css: string) => ({
  id, type: 'click', source: 'agent', locator: { css, role: 'button', name: '提交', textExact: true },
});
const submit = click('submit', '#sendB');
const pause = (id: string) => ({ id, type: 'wait', source: 'agent', params: { durationMs: 10 } });
const note = { id: 'write', type: 'fill', source: 'agent', locator: { css: '#noteB' }, params: { value: '甲' } };
const positions = { noteA: [40, 50], noteB: [300, 50], sendA: [40, 130], sendB: [300, 130] };
type Region = { x: number; y: number; width: number; height: number };
type Scene = { before: PNG; after: PNG; shade: number; receipts: Region[]; order?: Region };

// Compare parts of the frame that visibly change, independently of the outline.
function checkMoment(png: PNG, { before, after }: Scene, area: Region, expected: 'before' | 'after', reason: string) {
  let changed = 0;
  let wrong = 0;
  for (let y = Math.floor(area.y); y < area.y + area.height; y++) {
    for (let x = Math.floor(area.x); x < area.x + area.width; x++) {
      const i = 4 * (y * png.width + x);
      const first = before.data.readUInt32LE(i);
      const last = after.data.readUInt32LE(i);
      if (first === last) continue;
      changed++;
      if (png.data.readUInt32LE(i) !== (expected === 'before' ? first : last)) wrong++;
    }
  }
  expect(changed, reason + '，前后画面须有可辨变化').toBeGreaterThan(10);
  expect(wrong, reason).toBe(0);
}

// A translucent highlight tints both the flat padding and the text. Measure each
// pixel against this image's own padding, then compare the shape of the text.
function controlInk(frame: PNG, [left, top]: number[]) {
  const padding = 4 * ((top + 20) * frame.width + left + 10);
  const samples: number[] = [];
  for (let y = top + 6; y < top + 34; y++) {
    for (let x = left + 6; x < left + 134; x++) {
      const i = 4 * (y * frame.width + x);
      if (frame.data[i + 3] !== 255) throw new Error('控件内容区不得透明');
      let ink = 0;
      for (let c = 0; c < 3; c++) ink += Math.abs(frame.data[padding + c] - frame.data[i + c]);
      samples.push(ink);
    }
  }
  return { samples, total: samples.reduce((sum, value) => sum + value, 0) };
}

function checkControlContent(png: PNG, reference: PNG, point: number[], blank = false) {
  const expected = controlInk(reference, point);
  const actual = controlInk(png, point);
  if (blank) {
    expect(expected.total, '执行前备注为空').toBe(0);
    expect(actual.total, '填写配图中的备注仍应为空').toBe(0);
    return;
  }
  expect(expected.total, '参照画面须有可见的控件内容').toBeGreaterThan(255 * 10);
  expect(actual.total, '配图须保留可见文字').toBeGreaterThan(expected.total * 0.6);
  const difference = expected.samples.reduce((sum, ink, i) =>
    sum + Math.abs(ink / expected.total - actual.samples[i] / actual.total), 0);
  expect(difference, '框内须保留原控件内容').toBeLessThan(0.1);
}

// All controls have the same flat grey as their surroundings, with text inset from their edges.
function checkFrame(url: string, target: keyof typeof positions, scene: Scene) {
  const { before, after, shade, receipts, order } = scene;
  expect(url).toMatch(/^data:image\/png;base64,/);
  const png = PNG.sync.read(Buffer.from(url.split(',')[1], 'base64'));
  expect([png.width, png.height]).toEqual([640, 360]);
  for (const shot of [before, after]) expect([shot.width, shot.height]).toEqual([png.width, png.height]);
  const pixel = (x: number, y: number) => png.data.subarray(4 * (y * png.width + x), 4 * (y * png.width + x + 1));
  expect([...pixel(4, 4)], '配图须来自本次运行').toEqual([shade, shade, shade, 255]);
  for (const [id, [x, y]] of Object.entries(positions)) {
    const stroke = (px: number, py: number) => {
      const [r, g, b, a] = pixel(px, py);
      return a === 255 && Math.min(r, g, b) < 170;
    };
    const offsets = [-2, -1, 0, 1, 2];
    const edges = [
      ...[x, x + 139].map(xx => (p: number, d: number) => stroke(xx + d, y + p)),
      ...[y, y + 39].map(yy => (p: number, d: number) => stroke(x + p, yy + d)),
    ];
    for (const [i, edge] of edges.entries()) {
      const length = i < 2 ? 40 : 140;
      for (let p = 8; p < length - 8; p++) {
        expect(offsets.some(d => edge(p, d)), `${target} 的配图，检查 ${id} 边 ${i} 位置 ${p}`).toBe(id === target);
      }
    }
    expect(stroke(x + 10, y + 20), '框内应保留控件底色').toBe(false);
  }
  const afterWrite = target === 'sendB' && receipts.length === 2;
  for (const [i, receipt] of receipts.entries()) {
    checkMoment(png, scene, receipt, afterWrite && i === 0 ? 'after' : 'before',
      `${target} 派发前画面的第 ${i + 1} 条本轮回执`);
  }
  if (!order && receipts.length === 2) {
    checkControlContent(png, afterWrite ? after : before, positions.noteB, !afterWrite);
  }
  if (order) {
    checkMoment(png, scene, order, 'before', '配图必须显示操作前的订单');
    checkControlContent(png, before, positions[target]);
  }
  const [left, top] = positions[target];
  const vertical = new Uint16Array(png.width);
  let receiptInk = 0;
  for (let y = 0; y < png.height; y++) {
    let horizontal = 0;
    for (let x = 0; x < png.width; x++) {
      const i = 4 * (y * png.width + x);
      const r = png.data[i], g = png.data[i + 1], b = png.data[i + 2];
      // Verify that the fixed prefix “待处理” remains visible on the actual saved frame.
      if (x < 80 && y >= 210 && y < 245 && Math.min(r, g, b) >= 190 && Math.max(r, g, b) < 225) receiptInk++;
      const nearTarget = x >= left - 4 && x < left + 144 && y >= top - 4 && y < top + 44;
      const pixelValue = png.data.readUInt32LE(i);
      if (nearTarget || before.data.readUInt32LE(i) === pixelValue || after.data.readUInt32LE(i) === pixelValue) {
        horizontal = vertical[x] = 0;
      } else if (++horizontal >= 12 || ++vertical[x] >= 12) {
        throw new Error(`${target} 以外出现额外描边 (${x}, ${y}) RGB(${r}, ${g}, ${b})`);
      }
    }
  }
  expect(receiptInk, '配图中的回执正文应当可见').toBeGreaterThan(10);
}

describe.runIf(!!executablePath || process.env.GENERIC_OBSERVATION_LIVE === '1')('UC-07 按运行交付离线步骤图', () => {
  const session = useOrderSession(executablePath ? { executablePath, fixture, fileRoot } : undefined);
  const { call } = session;

  async function open(script: Draft, replacement?: string) {
    const dir = await mkdtemp(join(tmpdir(), 'run-export-evidence-'));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await session.page.setContent(`<!doctype html><title>订单</title>
      <style>
        body, input, select, button {background:#eee}
        input, select, button {position:absolute; box-sizing:border-box; width:140px; height:40px; padding:0 15px;
          border:0; outline:none; appearance:none; caret-color:transparent; left:40px; top:50px}
        input::file-selector-button {display:none}
        #noteB, #sendB {left:300px} button {top:130px}
        #order {position:absolute; left:300px; top:16px; width:140px; height:24px; background:#bde}
        #stamp {position:absolute; top:0; left:0; width:12px; height:12px; background:#222}
        /* Reduce ClearType colour fringes on the changing receipt. */
        output {position:absolute; top:210px; color:#c6c6c6}
      </style>
      <div id="stamp"></div>
      <output>待处理</output>
      ${replacement ?? `
      <input id="noteA" aria-label="备注"><input id="noteB" aria-label="备注">
      <button id="sendA">提交</button><button id="sendB">提交</button>
      <script>
        for (const type of ['click', 'input']) document.addEventListener(type, e => {
          if (!e.target.matches('button,input') || (type === 'click' && e.target.matches('input'))) return
          document.querySelector('output').append(' ' + e.target.id + '/' + e.isTrusted + '/' + document.getElementById('noteB').value)
        })
      </script>`}`);
    const targets = await call<{ id: string; title: string }[]>('app.list_targets');
    const orders = targets.filter(t => t.title === '订单');
    expect(orders).toHaveLength(1);
    const ledger = async (text: string) => {
      expect(await call('page.read_text', { targetId: orders[0].id, locator: { css: 'output' } }))
        .toEqual({ text, truncated: false });
      expect(await session.page.locator('output').innerText()).toBe(text);
    };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    await ledger('待处理');
    const stamp = (colour: string) => session.page.locator('#stamp').evaluate((el, c) => { el.style.background = c; }, colour);
    const raw = async () => PNG.sync.read(await session.page.screenshot());
    const execute = async (shade = 77, expectedReceipts = 1) => {
      await stamp(`rgb(${shade}, ${shade}, ${shade})`);
      const output = session.page.locator('output');
      const start = await output.evaluate(el => el.childNodes.length);
      const order = replacement ? await session.page.locator('#order').boundingBox() : undefined;
      if (replacement) expect(order).toBeTruthy();
      const before = await raw();
      const run = await call<{ runId: string }>('actions.execute_steps', { script, includeProgress: true });
      await stamp('#999');
      expect(run.runId).toMatch(/\S/);
      const receipts = await output.evaluate((el, index) => Array.from(el.childNodes).slice(index).map(node => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const { x, y, width, height } = range.getBoundingClientRect();
        return { x, y, width, height };
      }), start);
      expect(receipts).toHaveLength(expectedReceipts);
      return { run, scene: { before, after: await raw(), shade, receipts, order: order ?? undefined } };
    };
    return { dir, path: join(dir, '订单.json'), ledger, execute };
  }

  async function readBack(path: string, original: Draft, ids: string[]) {
    const file = JSON.parse(await readFile(path, 'utf8'));
    const { shots, ...script } = file;
    expect(script).toStrictEqual(original);
    expect(Object.keys(shots).sort()).toEqual([...ids].sort());
    expect(await call('script.import', { path })).toStrictEqual(file);
    return shots as Record<string, string>;
  }

  async function exportSubmission(runId: string, path: string, scene: Scene) {
    expect(await call('script.export', { runId, path })).toEqual({
      path, runId, capturedStepIds: ['submit'], missingStepIds: [], notRunStepIds: [], noTargetStepIds: [],
    });
    const shots = await readBack(path, draft(submit), ['submit']);
    checkFrame(shots.submit, 'sendB', scene);
    return shots.submit;
  }

  const changes = [
    { type: 'select', control: '<select id="noteB" aria-label="运输"><option value="self">自取</option><option value="transit">公共交通</option></select>',
      params: { value: 'transit' }, event: 'change', result: 'transit', initial: 'self' },
    { type: 'fill', control: '<input id="noteB" placeholder="待填写" aria-label="备注">',
      params: { value: '甲' }, event: 'input', result: '甲', initial: '' },
    { type: 'selectFile', control: '<input id="noteB" type="file" aria-label="附件">',
      params: { files: ['red-2x1-stored.png'] }, event: 'change', result: 'red-2x1-stored.png', initial: '' },
  ];
  for (const { type, control, params, event, result, initial } of changes) {
    it.runIf(type !== 'selectFile' || !!executablePath).each([40, 300])(
      `${type} 后另一订单在 x=%i 复用标识，仅执行一次并框住原订单`, async left => {
        const script = draft({ id: 'change', type, source: 'agent', locator: { css: '#noteB' }, params });
        const { path, execute, ledger } = await open(script, `
          <div id="order">订单 101</div>
          <ol id="events" hidden></ol>
          <template>${control}</template>
          <script>
            function show(id, left) {
              const order = document.getElementById('order')
              const field = document.querySelector('template').content.firstElementChild.cloneNode(true)
              field.dataset.order = id
              field.style.left = left + 'px'
              for (const eventName of ['input', 'change']) field.addEventListener(eventName, () => {
                const entry = document.createElement('li')
                entry.textContent = id + '/' + eventName + '/' + field.value
                document.getElementById('events').append(entry)
              })
              field.addEventListener('${event}', () => {
                const value = field.type === 'file' ? field.files[0]?.name : field.value
                document.querySelector('output').append(' ' + id + '/' + value)
                if (id !== 101) return
                field.remove()
                order.textContent = '订单 202'
                order.style.background = '#edb'
                show(202, ${left})
              })
              document.body.append(field)
            }
            show(101, 300)
          </script>`);
        const field = session.page.locator('#noteB');
        expect(await field.count()).toBe(1);
        expect(await field.getAttribute('data-order')).toBe('101');
        expect(await field.inputValue()).toBe(initial);
        expect(await field.boundingBox()).toEqual({ x: 300, y: 50, width: 140, height: 40 });
        const original = await field.elementHandle();
        onTestFinished(() => original.dispose());
        const { run, scene } = await execute();
        const receipt = '待处理 101/' + result;
        await ledger(receipt);
        const events = session.page.locator('#events > li');
        if (type === 'select') expect(await events.allTextContents()).toEqual(['101/input/transit', '101/change/transit']);
        expect(run).toEqual({ ok: true, runId: run.runId, progress: { change: 'pass' } });
        if (type === 'selectFile') {
          const bytes = await original.evaluate(async el => {
            const files = (el as HTMLInputElement).files!;
            return Promise.all(Array.from(files, async file => Array.from(new Uint8Array(await file.arrayBuffer()))));
          });
          expect(bytes).toEqual([[...await readFile(join(fileRoot, result))]]);
        }
        expect(await call('script.export', { runId: run.runId, path })).toEqual({
          path, runId: run.runId, capturedStepIds: ['change'], missingStepIds: [], notRunStepIds: [], noTargetStepIds: [],
        });
        const shots = await readBack(path, script, ['change']);
        await ledger(receipt);
        if (type === 'select') expect(await events.allTextContents()).toEqual(['101/input/transit', '101/change/transit']);
        expect(await field.count()).toBe(1);
        expect(await field.getAttribute('data-order')).toBe('202');
        expect(await field.inputValue()).toBe(initial);
        expect(await field.boundingBox()).toEqual({ x: left, y: 50, width: 140, height: 40 });
        checkFrame(shots.change, 'noteB', scene);
      }, 30_000);
  }

  it('无图稿输入并提交一次，文件内两张图分别只框出 B 的备注和提交', async () => {
    const script = draft(note, submit);
    const { path, execute, ledger } = await open(script);
    const { run, scene } = await execute(77, 2);
    expect(run).toEqual({ ok: true, runId: run.runId, progress: { write: 'pass', submit: 'pass' } });
    const receipt = '待处理 noteB/true/甲 sendB/true/甲';
    await ledger(receipt);
    expect(await call('script.export', { runId: run.runId, path })).toEqual({
      path, runId: run.runId, capturedStepIds: ['write', 'submit'], missingStepIds: [], notRunStepIds: [], noTargetStepIds: [],
    });
    const shots = await readBack(path, script, ['write', 'submit']);
    checkFrame(shots.write, 'noteB', scene);
    checkFrame(shots.submit, 'sendB', scene);
    expect(await session.page.locator('#noteA').inputValue()).toBe('');
    await ledger(receipt);
  }, 30_000);

  it('失败运行保留成功点击，区分失败、未走分支、未走等待和纯等待，排除旧图及失败现场', async () => {
    const script = draft({
      id: 'route', type: 'assert', source: 'agent', control: { kind: 'if', condition: { kind: 'visible', locator: { css: '#sendB' } } },
      children: [submit, click('alternate', '#sendA')],
    }, pause('delay'), {
      id: 'verify', type: 'assert', source: 'agent', expect: { kind: 'textContains', locator: { css: 'output' }, value: '已结清' },
    }, pause('after'));
    const prior = await readFile(new URL('./fixtures/independent-png/red-2x1-stored.png', import.meta.url));
    const old = 'data:image/png;base64,' + prior.toString('base64');
    const { path, execute, ledger } = await open({
      ...script, shots: { submit: old, alternate: old, delay: old, verify: old, after: old },
    });
    const { run, scene } = await execute();
    expect(run).toMatchObject({ ok: false, failedStepId: 'verify', progress: { submit: 'pass', delay: 'pass', verify: 'fail' } });
    await ledger('待处理 sendB/true/');
    expect(await call('script.export', { runId: run.runId, path })).toEqual({
      path, runId: run.runId, capturedStepIds: ['submit'], missingStepIds: ['verify'],
      notRunStepIds: ['alternate', 'after'], noTargetStepIds: ['delay'],
    });
    const shots = await readBack(path, script, ['submit']);
    checkFrame(shots.submit, 'sendB', scene);
    await ledger('待处理 sendB/true/');
  }, 30_000);

  it('同稿重跑、混传手中稿、换稿及同名文件均不能冒用当前回执或覆盖文件', async () => {
    const { dir, path, execute, ledger } = await open(draft(submit));
    const { run: first } = await execute();
    expect(first).toMatchObject({ ok: true });
    await ledger('待处理 sendB/true/');
    const { run: second, scene } = await execute(116);
    expect(second).toMatchObject({ ok: true });
    await ledger('待处理 sendB/true/ sendB/true/');
    expect(second.runId).not.toBe(first.runId);
    const other = draft(click('submit', '#sendA'));
    const reject = async (runId: string, destination: string, script?: Draft) => {
      const reply = await session.client.callTool({ name: 'script.export', arguments: { path: destination, runId, script } });
      expect(reply.isError, replyText(reply)).toBe(true);
    };
    await reject(first.runId, path);
    await reject(second.runId, path, other);
    expect(await readdir(dir)).toEqual([]);
    await writeFile(path, '保留原文件', { flag: 'wx' });
    await reject(second.runId, path);
    expect(await readFile(path, 'utf8')).toBe('保留原文件');
    await exportSubmission(second.runId, join(dir, '重跑.json'), scene);
    const unused = join(dir, '换稿.json');
    expect(await call('script.open', { script: other })).toMatchObject({ opened: true });
    await reject(second.runId, unused);
    expect((await readdir(dir)).sort()).toEqual(['订单.json', '重跑.json']);
    await ledger('待处理 sendB/true/ sendB/true/');
  }, 30_000);

  it('保持连接时预览另一份同名步骤稿，原运行仍能导出相同脚本和配图', async () => {
    const { dir, path, execute, ledger } = await open(draft(submit));
    const { run, scene } = await execute();
    expect(run).toEqual({ ok: true, runId: run.runId, progress: { submit: 'pass' } });
    const before = await exportSubmission(run.runId, path, scene);
    await ledger('待处理 sendB/true/');
    const other = draft(click('submit', '#sendA'));
    const { url } = await call<{ url: string }>('script.preview', { script: other });
    const page = new URL(url);
    expect(page.protocol).toBe('http:');
    expect(['127.0.0.1', 'localhost', '[::1]']).toContain(page.hostname);
    expect(page.port).toBe(new URL(session.workbenchUrl).port);
    expect(page.hash).toMatch(/^#[a-zA-Z0-9_-]+$/);
    const response = await fetch(new URL('/preview/' + page.hash.slice(1), page), {
      redirect: 'error', signal: AbortSignal.timeout(5000),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toStrictEqual(other);
    expect(await exportSubmission(run.runId, join(dir, '预览后.json'), scene)).toBe(before);
    await ledger('待处理 sendB/true/');
  }, 30_000);
});
