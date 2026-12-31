import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { selectFileOnPage } from '../src/cdp/native-file';
import { fillOnPage } from '../src/cdp/targets';
import { useOrderSession } from './helpers/independent-order-session';

const live = process.env.GENERIC_OBSERVATION_LIVE === '1' && !!process.env.INDEPENDENT_CHROME_EXE;
const files = new URL('./fixtures/independent-png/', import.meta.url);
const locator = { css: '#field' };
const blocked = /遮挡|遮住|遮盖|挡住|拦截|阻挡|被覆盖|无法命中|未命中|不可见|(?:控件|目标|对象|元素|宿主|编辑区|输入框|下拉框).{0,16}(?:不可用|不可操作|不可交互|无法操作|不可写)|occluded|obstructed|\bcovered\b|blocked by|intercepts? pointer|not visible|(?:target|field|element|control|editor|host).{0,16}(?:unavailable|blocked|not actionable)/i;
const changed = /(?:焦点|身份|目标|对象|宿主|编辑区).{0,16}(?:失效|已变|变化|改变|变更|丢失|转移|替换|不匹配|不再)|(?:失去|丢失)焦点|(?:identity|target|focus|editor).{0,16}(?:changed|lost|replaced|mismatch)|lost focus/i;
const fault = /超时|断开|断连|(?:通信|连接|通道|传输)(?:异常|失败|中断|关闭)|参数(?:错误|无效|非法|校验失败)|timeout|timed out|disconnected|connection (?:closed|lost|refused)|protocol error|invalid (?:params|parameters|arguments)|(?:type|reference|syntax)error/i;
const delivered = /(?:已经?|可能|部分)(?:发出|发送|派发|写入|提交|触发)|(?:结果|回执)(?:未确认|未知|不确定|丢失)|\bdispatched\b|(?:outcome|result|receipt).{0,16}(?:unconfirmed|uncertain|unknown|lost)/i;

function checkReason(message = '', callback = false) {
  expect(message).not.toMatch(fault);
  expect(message.replace(/\b(?:not|never|wasn't)\s+(?:yet |been )*dispatched\b/gi, '')).not.toMatch(delivered);
  if (!callback || !changed.test(message)) expect(message).toMatch(blocked);
}

const fields = {
  input: '<input id="field" value="old">',
  clear: '<textarea id="field">old</textarea>',
  rich: '<div id="field" contenteditable="true"><span>old</span></div>',
  select: '<select id="field"><option>old</option><option>new</option></select>',
  file: '<input id="field" type="file">',
  context: '<div id="field" role="textbox" tabindex="0">old</div>',
  proxy: '<div role="code"><div id="field" role="textbox" tabindex="0">old</div></div>',
};
type Kind = keyof typeof fields;
type Phase = 'covered' | 'open' | 'focus' | 'beforeinput' | 'selectAll';
type Receipt = { ok: boolean; error?: string; progress?: Record<string, string> };
type State = { value: string; text: string; files: [string, number[]][]; events: string[]; front: string; sent: string[]; covered: boolean };

describe.runIf(live)('自绘面板下的写入与恢复', () => {
  // Empty Electron paths select the helper's owned headless Chrome and pass the file root to stdio.
  const session = useOrderSession({ executablePath: '', fixture: '', fileRoot: fileURLToPath(files) });
  const { call } = session;

  async function mount(kind: Kind, child = false, phase: Phase = 'covered') {
    const { page } = session;
    await page.goto('about:blank');
    const form = `<style>
      main {position:absolute;left:${child ? 16 : 96}px;top:${child ? 16 : 88}px}
      #field, [role=code] {width:240px;height:36px;box-sizing:border-box}
      [role=code] #field {width:0;height:20px;white-space:nowrap}
      #field span {display:block;width:100%;height:100%}
    </style><main>${fields[kind]}</main>`;
    await page.setContent(`<!doctype html><title>订单</title>
      ${child ? '<iframe name="detail" style="position:absolute;left:80px;top:72px;width:300px;height:90px;border:0" srcdoc=""></iframe>' : form}
      <aside hidden style="position:fixed;left:76px;top:68px;width:310px;height:104px;background:white;z-index:3">
        <input id="front" aria-label="备注" value="front" style="margin:60px 0 0 15px">
      </aside>
      <button id="save" style="position:fixed;left:450px;top:82px">提交</button>`);
    const frame = child ? page.frame({ name: 'detail' })! : page.mainFrame();
    if (child) await frame.setContent('<!doctype html><title>详情</title>' + form);
    const targets = await call<{ id: string; title: string; type: string }[]>('app.list_targets');
    const matches = targets.filter(t => t.title === (child ? '详情' : '订单'));
    expect(matches.map(t => t.type)).toEqual([child ? 'webview' : 'page']);
    const target = matches[0].id;
    await frame.evaluate(`(() => {
      const host = top.document, cover = host.querySelector('aside'), front = host.querySelector('#front');
      const field = document.querySelector('#field'), events = [], sent = [];
      field.ariaLabel = '备注';
      const record = type => {
        events.push(type);
        if (type === '${phase}') cover.hidden = false;
      };
      for (const type of ['focus', 'beforeinput', 'input', 'change', 'click']) {
        field.addEventListener(type, e => { record(type); if (type === 'click' && field.files) e.preventDefault(); });
        front.addEventListener(type, () => events.push('front:' + type));
      }
      if (field.role === 'textbox') {
        const ec = field.editContext = new EditContext({ text:'old', selectionStart:3, selectionEnd:3 });
        field.onkeydown = e => {
          if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
            e.preventDefault();
            ec.updateSelection(0, ec.text.length);
            record('selectAll');
          }
        };
        ec.addEventListener('textupdate', () => { field.textContent = ec.text; record('textupdate'); });
      }
      const value = () => field.files ? field.files[0]?.name ?? '' : field.editContext?.text ?? field.value ?? field.textContent;
      host.querySelector('#save').onclick = () => sent.push(value());
      // Check pointer interception at the field itself, including its offset in the host document.
      const covered = () => {
        const box = (field.closest('[role=code]') ?? field).getBoundingClientRect();
        const offset = window.frameElement?.getBoundingClientRect();
        const x = box.left + (offset?.left ?? 0), y = box.top + (offset?.top ?? 0);
        return box.width > 0 && box.height > 0 && [[.5,.5],[.05,.05],[.05,.95],[.95,.05],[.95,.95]].every(
          ([u,v]) => cover.contains(host.elementFromPoint(x + u * box.width, y + v * box.height)));
      };
      cover.hidden = ${phase !== 'covered'};
      window.readForm = async () => ({
        value: value(), text: field.textContent, events, sent, front: front.value, covered: covered(),
        files: await Promise.all(Array.from(field.files ?? [], async f => [f.name, Array.from(new Uint8Array(await f.arrayBuffer()))])),
      });
    })()`);
    const read = () => frame.evaluate<State>('readForm()');
    const initial = await read();
    expect(initial).toMatchObject({ value: kind === 'file' ? '' : 'old', files: [], events: [], front: 'front', sent: [], covered: phase === 'covered' });
    const value = kind === 'clear' ? '' : 'new';
    const type = kind === 'file' ? 'selectFile' : kind === 'select' ? 'select' : 'fill';
    const script = { schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps: [
      { id: 'write', source: 'agent', type, target, locator, params: kind === 'file' ? { files: ['README.md'] } : { value } },
      { id: 'save', source: 'agent', type: 'click', target: targets.find(t => t.title === '订单')!.id, locator: { css: '#save' } },
    ] };
    const run = () => call<Receipt>('actions.execute_steps', { script, includeProgress: true });
    async function success() {
      const receipt = await run();
      const after = await read();
      const expected = kind === 'file' ? 'README.md' : value;
      expect.soft(after).toMatchObject({
        value: expected, front: 'front', sent: [expected], covered: false,
        files: kind === 'file' ? [[expected, Array.from(await readFile(new URL(expected, files)))]] : [],
      });
      const editor = kind === 'context' || kind === 'proxy';
      if (editor || kind === 'rich') expect.soft(after.text).toBe(expected);
      const commits = kind === 'file' || kind === 'select' ? ['input', 'change'] : [editor ? 'textupdate' : 'input'];
      expect.soft(after.events.filter(e => commits.includes(e) || e.startsWith('front:'))).toEqual(commits);
      for (const event of ['input', 'change']) expect.soft(after.events.filter(e => e === event).length).toBeLessThanOrEqual(1);
      expect(receipt, receipt.error).toMatchObject({ ok: true, progress: { write: 'pass', save: 'pass' } });
    }
    return { read, initial, run, success, target };
  }

  function rejected(receipt: Receipt, callback = false) {
    expect(receipt).toMatchObject({ ok: false, failedStepId: 'write' });
    expect(receipt.progress).toEqual({ write: 'fail' });
    checkReason(receipt.error, callback);
  }

  for (const child of [false, true]) for (const kind of Object.keys(fields) as Kind[]) {
    it(`${child ? '同源承载页' : '当前页面'}遮住 ${kind} 时拒绝聚焦和提交，面板撤去后原稿成功一次`, async ({ skip }) => {
      const { page } = session;
      if ((kind === 'context' || kind === 'proxy') && !await page.evaluate("typeof EditContext === 'function'")) return skip();
      const form = await mount(kind, child);
      const receipt = await form.run();
      expect.soft(await form.read()).toEqual(form.initial);
      rejected(receipt);
      await page.locator('aside').evaluate(el => el.setAttribute('hidden', ''));
      await form.success();
    }, 30_000);
  }

  for (const [kind, phase, child = false] of [
    ['input', 'focus'], ['input', 'focus', true], ['clear', 'focus'], ['rich', 'focus'], ['input', 'beforeinput'],
    ['clear', 'beforeinput'], ['rich', 'beforeinput'], ['context', 'focus'], ['proxy', 'selectAll'],
  ] as const) {
    it(`${child ? '同源子页' : '当前页'} ${kind} 在 ${phase} 回调才出现阻挡时中止`, async ({ skip }) => {
      if ((kind === 'context' || kind === 'proxy') && !await session.page.evaluate("typeof EditContext === 'function'")) return skip();
      const form = await mount(kind, child, phase);
      const receipt = await form.run();
      const events = phase === 'focus' ? ['focus'] : ['focus', phase];
      const after = await form.read();
      expect.soft({ ...after, events: after.events.filter(e => e !== 'click') }).toEqual({ ...form.initial, covered: true, events });
      rejected(receipt, true);
    }, 30_000);
  }

  it('单步与无配图输入都拒绝背景，前景的同名输入框可写', async () => {
    const form = await mount('input');
    const fill = (css: string) => call<Receipt>('page.fill', { targetId: form.target, locator: { css }, value: 'new' });
    const result = await fill('#field').catch((e: Error) => ({ ok: false, error: e.message }));
    expect.soft(await form.read()).toEqual(form.initial);
    expect(result.ok).toBe(false);
    checkReason(result.error);
    const failure = await fillOnPage(session.page, locator, 'new').then(() => '', (e: Error) => e.message);
    checkReason(failure);
    expect(await form.read()).toEqual(form.initial);
    expect(await fill('#front')).toMatchObject({ ok: true });
    const after = await form.read();
    expect(after).toMatchObject({ ...form.initial, front: 'new', events: expect.any(Array) });
    expect(after.events.filter(e => !e.startsWith('front:') || e === 'front:input')).toEqual(['front:input']);
    await session.page.locator('aside').evaluate(el => el.setAttribute('hidden', ''));
    await fillOnPage(session.page, locator, 'restored');
    const restored = await form.read();
    expect(restored).toMatchObject({ covered: false, value: 'restored', front: 'new', sent: [] });
    expect(restored.events.filter(e => e === 'front:input' || e === 'input')).toEqual(['front:input', 'input']);
    for (const event of ['front:change', 'change']) expect(restored.events.filter(e => e === event).length).toBeLessThanOrEqual(1);
  }, 30_000);

  for (const kind of ['input', 'rich'] as const) {
    it(`${kind} 中心被面板挡住但两侧仍可命中时只写入并提交一次`, async () => {
      const form = await mount(kind, false, 'open');
      const hits = await session.page.evaluate(() => {
        const cover = document.querySelector('aside')!;
        Object.assign(cover.style, { left: '166px', width: '100px', overflow: 'hidden' });
        cover.hidden = false;
        return [110, 216, 322].map(x => {
          const hit = document.elementFromPoint(x, 106);
          return hit === cover ? 'panel' : hit?.closest('#field')?.id;
        });
      });
      expect(hits).toEqual(['field', 'panel', 'field']);
      await form.success();
      expect(await session.page.evaluate(() => document.elementFromPoint(216, 106)?.tagName)).toBe('ASIDE');
    }, 30_000);
  }

  it('可滚动至视口的普通输入仍能填写', async () => {
    const form = await mount('input', false, 'open');
    await session.page.locator('main').evaluate(el => { el.style.top = '180vh'; });
    expect(await session.page.locator('#field').evaluate(el => el.getBoundingClientRect().top > innerHeight)).toBe(true);
    await form.success();
  }, 30_000);

  it.each([
    { layout: '同源子页整体位于屏外', top: '180vh', exposed: 0 },
    { layout: '同源子页只露出 8px 且输入框仍在屏外', top: 'calc(100vh - 8px)', exposed: 8 },
  ])('$layout 时能滚动至原输入框并填写一次', async ({ top, exposed }) => {
    const form = await mount('input', true, 'open');
    const view = session.page.locator('iframe');
    expect(await view.evaluate((el: HTMLIFrameElement, top) => {
      el.style.top = top;
      const frameTop = el.getBoundingClientRect().top;
      const fieldTop = el.contentDocument!.querySelector('#field')!.getBoundingClientRect().top;
      return { exposed: Math.max(0, innerHeight - frameTop), fieldOutside: frameTop + fieldTop >= innerHeight };
    }, top)).toEqual({ exposed, fieldOutside: true });
    await form.success();
    expect(await view.evaluate((el: HTMLIFrameElement) => {
      const box = el.getBoundingClientRect();
      return scrollY > 0 && document.elementFromPoint(box.left + 136, box.top + 34) === el &&
        el.contentDocument?.elementFromPoint(136, 34)?.id === 'field';
    })).toBe(true);
  }, 30_000);

  async function clipField(margin: number) {
    await session.page.evaluate(top => {
      Object.assign(document.querySelector('main')!.style, { width: '300px', height: '64px', overflow: 'auto' });
      Object.assign(document.querySelector<HTMLInputElement>('#field')!.style, { display: 'block', marginTop: top + 'px' });
    }, margin);
  }

  it('输入框坐标在屏内但被内层滚动区完全裁掉时仍能滚动并填写一次', async () => {
    const form = await mount('input', false, 'open');
    await clipField(114);
    const position = () => session.page.locator('#field').evaluate(el => {
      const box = el.getBoundingClientRect(), port = el.parentElement!;
      return { inScreen: box.top > 0 && box.bottom < innerHeight, clipped: box.top >= port.getBoundingClientRect().bottom,
        scrolled: port.scrollTop > 0, hit: document.elementFromPoint(box.left + 120, box.top + 18) === el };
    });
    expect(await position()).toEqual({ inScreen: true, clipped: true, scrolled: false, hit: false });
    await form.success();
    expect(await position()).toEqual({ inScreen: true, clipped: false, scrolled: true, hit: true });
  }, 30_000);

  it('滚动容器外的固定定位输入框仍上屏，前景遮住时不能聚焦或写入', async () => {
    const form = await mount('input', false, 'open');
    const layout = await session.page.evaluate(() => {
      const port = document.querySelector('main')!, field = document.querySelector<HTMLInputElement>('#field')!;
      Object.assign(port.style, { width: '300px', height: '64px', overflow: 'auto' });
      port.appendChild(document.createElement('div')).style.height = '400px';
      Object.assign(field.style, { position: 'fixed', left: '96px', top: '204px' });
      port.scrollTop = 32;
      const hit = document.elementFromPoint(216, 222);
      const panel = document.querySelector('aside')!;
      Object.assign(panel.style, { left: '0', top: '0', width: '100vw', height: '100vh' });
      panel.hidden = false;
      const stack = document.elementsFromPoint(216, 222);
      return { scroll: port.scrollTop, outside: field.getBoundingClientRect().top > port.getBoundingClientRect().bottom,
        exposed: hit === field, blocked: stack[0] === panel && stack.includes(field) };
    });
    expect(layout).toEqual({ scroll: 32, outside: true, exposed: true, blocked: true });
    const receipt = await form.run();
    expect.soft(await form.read()).toEqual({ ...form.initial, covered: true });
    rejected(receipt);
    await session.page.locator('aside').evaluate(el => el.setAttribute('hidden', ''));
    await form.success();
  }, 30_000);

  it.each(['内层', '视口'])('%s 只露出输入框的上沿且被面板拦住时，不能借裁掉的部分绕过', async scope => {
    const form = await mount('input', false, 'open');
    if (scope === '内层') await clipField(56);
    else await session.page.locator('main').evaluate(el => { el.style.top = 'calc(100vh - 8px)'; });
    await session.page.locator('aside').evaluate(el => {
      const top = document.querySelector('#field')!.getBoundingClientRect().top;
      Object.assign(el.style, { top: top - 4 + 'px', height: '12px', overflow: 'hidden' });
      el.removeAttribute('hidden');
    });
    const exposure = () => session.page.evaluate(() => {
      const top = document.querySelector('#field')!.getBoundingClientRect().top;
      const bottom = Math.min(innerHeight, document.querySelector('main')!.getBoundingClientRect().bottom);
      return { visibleHeight: bottom - top, hit: document.elementFromPoint(216, top + 4)?.tagName };
    });
    expect(await exposure()).toEqual({ visibleHeight: 8, hit: 'ASIDE' });
    const receipt = await form.run();
    expect.soft(await form.read()).toEqual(form.initial);
    expect.soft(await exposure()).toEqual({ visibleHeight: 8, hit: 'ASIDE' });
    rejected(receipt);
    await session.page.locator('aside').evaluate(el => el.setAttribute('hidden', ''));
    await form.success();
  }, 30_000);

  for (const [kind, role] of [
    ['rich', 'dialog'], ['rich', 'button'], ['rich', 'input'], ['rich', 'data-action'], ['proxy', 'button'],
  ] as const) {
    it(`${kind === 'proxy' ? '零宽 EditContext 的编辑区' : '富文本'}之内铺满独立 ${role} 时，不写入也不删除原控件`, async ({ skip }) => {
      if (kind === 'proxy' && !await session.page.evaluate("typeof EditContext === 'function'")) return skip();
      const form = await mount(kind, false, 'open');
      const owner = kind === 'proxy' ? '[role=code]' : '#field';
      const panel = await session.page.locator(owner).evaluateHandle((field, role) => {
        const tag = role === 'input' ? 'input' : field.matches('[role=code]') ? 'button' : 'div';
        const overlay = field.appendChild(document.createElement(tag));
        if (overlay instanceof HTMLInputElement) overlay.value = '确认权限';
        else if (role === 'data-action') {
          overlay.dataset.action = 'ack';
          overlay.setAttribute('onclick', "this.dataset.acknowledged = 'yes'");
          overlay.textContent = '确认权限';
        } else {
          overlay.contentEditable = 'false';
          overlay.setAttribute('role', role);
          overlay.textContent = '确认权限';
        }
        if (role !== 'data-action') overlay.tabIndex = 0;
        overlay.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;box-sizing:border-box;border-radius:0;z-index:1;background:white';
        for (const type of ['focus', 'click', 'input']) overlay.addEventListener(type, () => { overlay.dataset.touched = type; });
        return overlay;
      }, role);
      try {
        const intact = () => panel.evaluate((el, { owner, role }) => el.isConnected && el.parentElement?.matches(owner) && !el.dataset.touched &&
          (role !== 'data-action' || (el.matches('div[data-action="ack"][onclick]:not([role]):not([contenteditable])') &&
            el.isContentEditable && !el.dataset.acknowledged)) &&
          (!(el instanceof HTMLInputElement) || el.value === '确认权限') &&
          [[97, 89], [216, 106], [335, 123]].every(([x, y]) => document.elementFromPoint(x, y) === el), { owner, role });
        const initial = await form.read();
        expect(initial.value).toBe(kind === 'proxy' || role === 'input' ? 'old' : 'old确认权限');
        expect(await intact()).toBe(true);
        const receipt = await form.run();
        expect.soft(await form.read()).toEqual(initial);
        expect.soft(await intact()).toBe(true);
        rejected(receipt);
        await panel.evaluate(el => el.remove());
        await form.success();
      } finally { await panel.dispose(); }
    }, 30_000);
  }

  it('原生颜色框接受大写十六进制，浏览器规范为小写且只写入一次', async () => {
    const form = await mount('input', false, 'open');
    await session.page.locator('#field').evaluate((el: HTMLInputElement) => {
      el.type = 'color';
      el.value = '#123456';
    });
    expect((await form.read()).value).toBe('#123456');
    const receipt = await call<Receipt>('page.fill', { targetId: form.target, locator, value: '#ABCDEF' });
    const after = await form.read();
    expect.soft(after).toMatchObject({ value: '#abcdef', front: 'front', sent: [] });
    expect.soft(after.events.filter(e => e === 'input' || e === 'change')).toEqual(['input', 'change']);
    expect(receipt, receipt.error).toMatchObject({ ok: true });
  }, 30_000);

  it('日期框聚焦后在微任务中出现面板时保留原日期，恢复后允许 change 将焦点移至下一项', async () => {
    const { page } = session;
    const form = await mount('input', false, 'open');
    await page.locator('#field').evaluate((el: HTMLInputElement) => {
      el.type = 'date';
      el.value = '2026-11-21';
      el.addEventListener('focus', () => queueMicrotask(() => { document.querySelector('aside')!.hidden = false; }), { once: true });
    });
    const initial = await form.read();
    expect(initial.value).toBe('2026-11-21');
    const fill = () => fillOnPage(page, locator, '2026-12-31');
    const failure = await fill().then(() => '', (e: Error) => e.message);
    expect.soft(await form.read()).toEqual({ ...initial, covered: true, events: ['focus'] });
    checkReason(failure, true);
    await page.locator('aside').evaluate(el => el.setAttribute('hidden', ''));
    await page.locator('#field').evaluate(el => {
      const next = document.createElement('input');
      next.id = 'next';
      next.value = '下一项原值';
      next.style.cssText = 'position:fixed;left:96px;top:160px';
      el.after(next);
      el.addEventListener('change', () => next.focus());
      for (const type of ['focus', 'input', 'change']) next.addEventListener(type, () => {
        next.dataset.events = (next.dataset.events ?? '') + type;
      });
    });
    await fill();
    const after = await form.read();
    expect(after.value).toBe('2026-12-31');
    expect(after.events.filter(e => e === 'input' || e === 'change')).toEqual(['input', 'change']);
    expect(await page.locator('#next').evaluate((el: HTMLInputElement) => ({
      value: el.value, active: el === document.activeElement, events: el.dataset.events,
    }))).toEqual({ value: '下一项原值', active: true, events: 'focus' });
  }, 30_000);

  it('交件前异步确认期间才出现面板时，附件和事件都保持为空', async () => {
    const { page } = session;
    const form = await mount('file', false, 'open');
    const path = fileURLToPath(new URL('README.md', files));
    const panel = page.locator('aside');
    const failure = await selectFileOnPage(page, locator, [path], async () => {
      await panel.evaluate(el => el.removeAttribute('hidden'));
    }).then(() => '', (e: Error) => e.message);
    expect.soft(await form.read()).toEqual({ ...form.initial, covered: true });
    checkReason(failure);
    await panel.evaluate(el => el.setAttribute('hidden', ''));
    await selectFileOnPage(page, locator, [path]);
    const after = await form.read();
    expect(after.files).toEqual([['README.md', Array.from(await readFile(path))]]);
    expect(after.events.filter(e => e === 'input' || e === 'change')).toEqual(['input', 'change']);
  }, 30_000);

  it('自绘入口配套的唯一隐藏文件控件仍能收到正确附件', async () => {
    const form = await mount('file', false, 'open');
    await session.page.locator('#field').evaluate(el => {
      el.setAttribute('hidden', '');
      el.insertAdjacentHTML('afterend', '<label for="field" role="button">附加文件</label>');
    });
    await form.success();
  }, 30_000);
});
