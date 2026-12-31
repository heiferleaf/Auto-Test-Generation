import { lstat, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { KernelSession } from '../src/session/kernel-session';
import { SCRIPT_SCHEMA, type Script, type Step } from '../src/types/step';

// GENERIC_OBSERVATION_LIVE=1, INDEPENDENT_CHROME_EXE 指向本机 Chrome，默认使用 Playwright Chromium。
const save = { x: 40, y: 65, width: 140, height: 48 };
const receipt = { x: 310, y: 190, width: 220, height: 56 };
const disabled = /禁用|未(?:能)?启用|尚未开启|disabled|not enabled/i;
const changes = [
  '保持', 'CSS 范围内精确文字', '同位置同名替换', '截图后移动', '隐藏', '新增同名',
  '异名按钮完全遮挡', '可见原按钮不接收指针', '可穿透的异名按钮完全遮挡',
] as const;
const submitted = ['original:pointerdown:true', 'original:click:true', 'original:submit:true'];
const markup = `<!doctype html><title>订单确认</title>
  <style>
    body {margin:0}
    button,output {position:absolute;box-sizing:border-box;border:0}
    button {left:40px;top:65px;width:140px;height:48px;background:#fed780}
    output {left:310px;top:190px;width:220px;height:56px;background:#d0edd3}
  </style>
  <form><button type="submit" disabled>保存</button></form><output>待提交</output>`;

async function mount(page: Page) {
  await page.mouse.move(1, 1);
  await page.setContent(markup);
  return page.evaluateHandle(() => {
    const button = document.querySelector('button')!;
    const copy = button.cloneNode(true) as HTMLButtonElement;
    const result = document.querySelector('output')!;
    const events: string[] = [];
    for (const type of ['pointerdown', 'click', 'submit']) document.addEventListener(type, event => {
      const receiver = event instanceof SubmitEvent ? event.submitter : event.target;
      events.push([receiver === button ? 'original' : 'other', type, event.isTrusted].join(':'));
      if (event instanceof SubmitEvent) {
        event.preventDefault();
        result.textContent = '提交成功';
      }
    }, true);
    return {
      button, copy,
      read: () => ({ events, text: result.textContent, original: button.isConnected, replacement: copy.isConnected }),
    };
  });
}

function checkPlainScene(actual: PNG, reference: Buffer) {
  const expected = PNG.sync.read(reference);
  expect([actual.width, actual.height]).toEqual([expected.width, expected.height]);
  expect(actual.data.equals(expected.data), '失败图应完整保留当时的页面，不能残留预拍框或新画的框').toBe(true);
}

async function within<T>(pending: Promise<T>, ms: number) {
  const deadline = new AbortController();
  try { return await Promise.race([pending, delay(ms, undefined, { signal: deadline.signal })]); }
  finally { deadline.abort(); }
}

// 只暂停本页回调。驱动仍能读取状态，超时后也能还原页面并释放挂起的读取。
async function stalledPage(page: Page) {
  return page.evaluateHandle(() => {
    const Native = window.IntersectionObserver;
    const { setTimeout, clearTimeout, setInterval, requestAnimationFrame } = window;
    const timers = new Map<number, () => void>();
    const active = new Map<IntersectionObserver, Set<Element>>();
    let serial = 0, frozen = false, ticked = false;
    const cover = document.createElement('div');
    cover.style.cssText = 'position:fixed;inset:0;background:#432345;pointer-events:none;z-index:10';
    return {
      freeze() {
        frozen = true;
        window.IntersectionObserver = class extends Native {
          constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
            super((entries, observer) => { if (!frozen) callback(entries, observer); }, options);
          }
          observe(node: Element) {
            super.observe(node);
            const nodes = active.get(this) ?? new Set<Element>();
            nodes.add(node);
            active.set(this, nodes);
          }
          unobserve(node: Element) {
            super.unobserve(node);
            const nodes = active.get(this);
            nodes?.delete(node);
            if (!nodes?.size) active.delete(this);
          }
          disconnect() { super.disconnect(); active.delete(this); }
        };
        Reflect.set(window, 'setTimeout', (callback: () => void) => {
          timers.set(--serial, callback);
          return serial;
        });
        Reflect.set(window, 'clearTimeout', (id: number) => { if (!timers.delete(id)) clearTimeout(id); });
        Reflect.set(window, 'setInterval', () => -1);
        Reflect.set(window, 'requestAnimationFrame', () => -1);
        window.setTimeout(() => { ticked = true; }, 0);
        // 截图后原按钮仍在同一位置、指针仍能命中，肉眼已看不见它。
        document.body.append(cover);
      },
      read: () => ({ frozen, ticked, active: active.size, covered: cover.isConnected }),
      restore() {
        if (!frozen) return;
        frozen = false;
        Object.assign(window, { IntersectionObserver: Native, setTimeout, clearTimeout, setInterval, requestAnimationFrame });
        cover.remove();
        for (const observer of active.keys()) observer.disconnect();
        for (const callback of timers.values()) setTimeout(callback, 0);
        timers.clear();
      },
    };
  });
}

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('A18 禁用按钮的失败现场', () => {
  const adapter = new PlaywrightCdpAdapter();
  let context: BrowserContext | undefined;
  let page: Page;
  let target: string;
  let kernel: KernelSession;
  let profile: string;
  let identity: { dev: bigint; ino: bigint };

  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'disabled-scene-'));
    identity = await lstat(profile, { bigint: true });
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true,
      viewport: { width: 640, height: 360 }, deviceScaleFactor: 1, args: ['--remote-debugging-port=0'],
    });
    page = context.pages()[0];
    await page.setContent(markup);
    const port = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    await adapter.connect({ port });
    const pages = adapter.listTargets().filter(t => t.type === 'page');
    expect(pages).toHaveLength(1);
    target = pages[0].id;
    kernel = new KernelSession(adapter, () => undefined);
  }, 30_000);

  afterAll(async () => {
    try { kernel?.dispose(); }
    finally {
      try { await adapter.disconnect(); }
      finally {
        try { await context?.close(); }
        finally {
          if (identity) {
            const current = await lstat(profile, { bigint: true });
            if (!current.isDirectory() || current.dev !== identity.dev || current.ino !== identity.ino)
              throw new Error('临时目录已替换，保留现场 ' + profile);
            await rm(profile, { recursive: true, force: true, maxRetries: 3 });
          }
        }
      }
    }
  }, 30_000);

  function script(condition: Step['expect'] = { kind: 'textContains', locator: { css: 'output' }, value: '提交成功' }): Script {
    return { schema: SCRIPT_SCHEMA, app: { name: '订单' }, steps: [
      { id: 'save', source: 'agent', type: 'click', target, locator: { role: 'button', name: '保存' }, expect: condition },
    ] };
  }

  function failureScene(rect?: typeof save) {
    const run = kernel.state.run;
    expect(run?.status).toBe('failed');
    expect(run?.steps.save).toBe('fail');
    const failure = run?.failure;
    expect(failure?.stepId).toBe('save');
    expect(failure?.target).toBe(target);
    if (rect) expect.soft(failure?.rect).toMatchObject({ ...rect, visible: true, inViewport: true });
    else expect.soft(failure?.rect).toBeUndefined();
    expect(failure?.pngBase64, failure?.error ?? run?.error).toBeTruthy();
    const image = PNG.sync.read(Buffer.from(failure!.pngBase64!, 'base64'));
    expect([image.width, image.height]).toEqual([640, 360]);
    return image;
  }

  it.each(changes)('%s，等待失败后零提交且只标可靠位置', async change => {
    const probe = await mount(page);
    const exact = change === 'CSS 范围内精确文字';
    const noPointer = change === '可见原按钮不接收指针';
    const through = change === '可穿透的异名按钮完全遮挡';
    const covered = change === '异名按钮完全遮挡' || through;
    const reliable = change === '保持' || exact || noPointer;
    const read = () => probe.evaluate(p => p.read());
    const initial = { events: [], text: '待提交', original: true, replacement: false };
    const capture = adapter.captureRunScene.bind(adapter);
    const stamp = [226, 240, 245 + changes.indexOf(change)];
    let pictured: Buffer | undefined;
    // 在实际失败截图的请求与回执边界改变页面，预拍图没有此背景色。
    // 移动发生在 Chromium 已返回真实像素、调用方尚未收到截图的间隙。
    const observer = vi.spyOn(adapter, 'captureRunScene').mockImplementation(async (...args) => {
      if (args[0]?.highlight || pictured) return capture(...args);
      await probe.evaluate(({ button, copy }, { mode, color, noPointer, covered, through }) => {
        document.body.style.background = 'rgb(' + color + ')';
        if (noPointer) button.style.pointerEvents = 'none';
        if (mode === '同位置同名替换') button.replaceWith(copy);
        if (mode === '隐藏') button.hidden = true;
        if (mode === '新增同名') { copy.style.left = '320px'; button.after(copy); }
        if (covered) {
          const cover = document.createElement('button');
          cover.textContent = '删除';
          cover.style.cssText = 'z-index:10;background:#8657ad;border-radius:0';
          if (through) cover.style.pointerEvents = 'none';
          button.after(cover);
        }
      }, { mode: change, color: stamp, noPointer, covered, through });
      pictured = await page.screenshot();
      const png = await capture(...args);
      if (change === '截图后移动') await probe.evaluate(({ button }) => { button.style.left = '320px'; });
      return png;
    });
    try {
      const draft = script();
      expect(await read()).toEqual(initial);
      expect(await page.locator('button').boundingBox()).toEqual(save);
      expect(await page.locator('button').isDisabled()).toBe(true);
      if (exact) {
        draft.steps[0].locator = { css: 'form button', text: '保存', textExact: true };
        // 两个可用按钮分别只满足文字或范围。漏掉任何一个条件都可能提交到错误对象。
        await probe.evaluate(({ button }) => {
          button.closest('form')!.insertAdjacentHTML('beforebegin', '<button style="left:210px">保存</button>');
          button.insertAdjacentHTML('beforebegin', '<button style="left:380px">保存草稿</button>');
        });
        expect(await page.locator('button:enabled').allTextContents()).toEqual(['保存', '保存草稿']);
        expect(await page.locator('form button').allTextContents()).toEqual(['保存草稿', '保存']);
      }
      const result = await kernel.playback(draft);
      expect(result).toMatchObject({ ok: false, failedStepId: 'save' });
      expect.soft(result.error).toMatch(disabled);
      expect.soft(kernel.state.run?.error).toMatch(disabled);
      expect(pictured, '必须实际进入本次失败取证').toBeDefined();
      expect(await read()).toEqual({ ...initial, original: change !== '同位置同名替换',
        replacement: change === '同位置同名替换' || change === '新增同名' });
      const buttons = page.locator('form').getByRole('button', { name: '保存', exact: true });
      expect(await buttons.count()).toBe(change === '隐藏' ? 0 : change === '新增同名' ? 2 : 1);
      if (change !== '隐藏') expect(await buttons.first().boundingBox()).toEqual(
        change === '截图后移动' ? { ...save, x: 320 } : save);
      if (reliable || covered) expect(await buttons.isDisabled()).toBe(true);
      const image = failureScene(reliable ? save : undefined);
      expect([...image.data.subarray(0, 4)]).toEqual([...stamp, 255]);
      // 取原按钮内、远离文字和边框的底色。
      const offset = ((save.y + 12) * image.width + save.x + 15) * 4;
      if (noPointer) {
        expect(await probe.evaluate(({ button }) => {
          const { x, y, width, height } = button.getBoundingClientRect();
          return getComputedStyle(button).pointerEvents === 'none' &&
            document.elementFromPoint(x + width / 2, y + height / 2) !== button;
        })).toBe(true);
      }
      if (covered) {
        const cover = page.getByRole('button', { name: '删除', exact: true });
        expect(await cover.boundingBox()).toEqual(save);
        expect(await cover.evaluate(node => getComputedStyle(node).pointerEvents)).toBe(through ? 'none' : 'auto');
        // 两种遮挡的截图都只能看见“删除”，允许穿透时九个采样点却都命中原“保存”。
        expect(await probe.evaluate(({ button }, through) => {
          const receiver = through ? button : button.nextElementSibling;
          const { left, right, top, bottom } = button.getBoundingClientRect();
          const inset = through ? 5 : 1;
          return [left + inset, (left + right) / 2, right - inset].every(x =>
            [top + inset, (top + bottom) / 2, bottom - inset].every(y => document.elementFromPoint(x, y) === receiver));
        }, through)).toBe(true);
        expect([...image.data.subarray(offset, offset + 4)]).toEqual([134, 87, 173, 255]);
      }
      // 失败现场的框通过 rect 单独交付，可靠位置的 PNG 也应是完整无框的原图。
      checkPlainScene(image, pictured!);
      if (reliable) {
        const [r, g, b] = image.data.subarray(offset, offset + 3);
        expect(r > g && g > b + 30).toBe(true);
        await probe.evaluate(({ button }) => {
          button.style.removeProperty('pointer-events');
          button.disabled = false;
        });
        expect(await kernel.playback(draft)).toMatchObject({ ok: true });
        expect(kernel.state.run?.steps.save).toBe('pass');
        expect(kernel.state.run?.failure).toBeUndefined();
        expect(await read()).toEqual({ ...initial, events: submitted, text: '提交成功' });
      }
    } finally {
      observer.mockRestore();
      await probe.dispose();
    }
  }, 30_000);

  it.each(['结果区', '整页'])('启用后提交一次，后置校验失败位置属于%s', async subject => {
    const probe = await mount(page);
    try {
      await probe.evaluate(({ button }, color) => {
        button.disabled = false;
        document.body.style.background = color;
      }, subject === '结果区' ? '#f4ece1' : '#e4edef');
      const output = page.locator('output');
      expect(await output.innerText()).toBe('待提交');
      const result = await kernel.playback(script(subject === '结果区'
        ? { kind: 'textContains', locator: { css: 'output' }, value: '已经发货' }
        : { kind: 'titleIs', value: '已发货订单' }));
      expect(result).toMatchObject({ ok: false, failedStepId: 'save' });
      const mismatch = subject === '结果区'
        ? /(?:断言失败|断言未通过|后置条件未满足|assertion failed).{0,60}(?:textContains|已经发货)|(?:文案|文本|文字).{0,24}(?:不匹配|未匹配|未包含|不包含)/i
        : /(?:断言失败|断言未通过|后置条件未满足|assertion failed).{0,60}(?:titleIs|已发货订单)|标题.{0,24}(?:不匹配|未匹配|不符|不一致)/i;
      expect.soft(result.error).toMatch(mismatch);
      expect.soft(kernel.state.run?.error).toMatch(mismatch);
      expect(await probe.evaluate(p => p.read())).toEqual({
        original: true, replacement: false, events: submitted, text: '提交成功',
      });
      expect(await output.isVisible()).toBe(true);
      expect(await output.innerText()).toBe('提交成功');
      expect(await page.title()).toBe('订单确认');
      const image = failureScene(subject === '结果区' ? receipt : undefined);
      checkPlainScene(image, await page.screenshot());
    } finally { await probe.dispose(); }
  }, 30_000);

  it('真实失败图已取得后页面停绘，保留原失败并释放可见性观察', async () => {
    const probe = await mount(page);
    const clock = await stalledPage(page).catch(async error => { await probe.dispose(); throw error; });
    const draft = script();
    let armed = true;
    const capture = adapter.captureRunScene.bind(adapter);
    let frozen!: (png: Buffer) => void;
    const ready = new Promise<Buffer>(resolve => { frozen = resolve; });
    let reference: Buffer | undefined;
    const spy = vi.spyOn(adapter, 'captureRunScene').mockImplementation(async (...args) => {
      if (!armed || args[0]?.highlight || reference) return capture(...args);
      await page.evaluate(() => { document.body.style.background = '#a8e4d0'; });
      reference = await page.screenshot();
      const png = await capture(...args);
      if (!png) throw new Error('本次失败现场未返回 PNG');
      if (!armed) return png;
      await clock.evaluate(c => c.freeze());
      frozen(png);
      return png;
    });
    const read = () => probe.evaluate(p => p.read());
    const initial = { events: [], text: '待提交', original: true, replacement: false };
    const pending = Promise.resolve().then(() => kernel.playback(draft));
    try {
      try {
        const png = await within(Promise.race([ready, pending.then(() => undefined)]), 14_000);
        expect(png, '需先实际取得本次失败截图并冻结页面').toBeDefined();
        // 使用驱动时钟。按钮等待启用的时间不占用取证的 4 秒和本地传输余量。
        const result = await within(pending, 5_500);
        expect.soft(await clock.evaluate(c => c.read())).toEqual({ frozen: true, ticked: false, active: 0, covered: true });
        expect(await read()).toEqual(initial);
        expect(result, '失败图之后的复核不能阻塞回放').toMatchObject({
          ok: false, failedStepId: 'save', error: expect.stringMatching(disabled),
        });
        expect(kernel.state.run?.error).toMatch(disabled);
        const image = failureScene();
        checkPlainScene(image, png!);
        checkPlainScene(image, reference!);
      } finally {
        armed = false;
        spy.mockRestore();
        try { await clock.evaluate(c => c.restore()); }
        finally { await within(pending.catch(() => undefined), 500); }
      }
      expect(await read()).toEqual(initial);
      checkPlainScene(PNG.sync.read(await page.screenshot()), reference!);
      await probe.evaluate(({ button }) => { button.disabled = false; });
      expect(await kernel.playback(draft)).toMatchObject({ ok: true });
      expect(kernel.state.run?.failure).toBeUndefined();
      expect(await read()).toEqual({ ...initial, events: submitted, text: '提交成功' });
    } finally {
      try { await clock.dispose(); }
      finally { await probe.dispose(); }
    }
  }, 30_000);
});
