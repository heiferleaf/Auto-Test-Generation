import { describe, expect, it, vi } from 'vitest';
import { PNG } from 'pngjs';
import WebSocket from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { SCRIPT_SCHEMA, type Locator, type Script } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const electron = process.env.ATG_RENDERED_TEXT_ELECTRON ?? process.env.INDEPENDENT_ORDER_ELECTRON;
const button = { testId: 'approve', role: 'button', name: '确认 B', textExact: true };
const note = { testId: 'note', role: 'textbox', name: '备注 B', textExact: true };
type Scope = '主页面' | '同源子页';
type Target = { title: string; type: string; id: string };

describe.runIf(!!electron || process.env.GENERIC_OBSERVATION_LIVE === '1')('公开 MCP 按组件标识和操作名称选择订单', () => {
  // The shared fixture captures its executable when registering its hooks.
  if (electron) vi.stubEnv('INDEPENDENT_ORDER_ELECTRON', electron);
  const session = useOrderSession();
  if (electron) vi.unstubAllEnvs();
  const { call } = session;

  let served: Promise<unknown> | undefined;
  let round = 0;
  const stepId = () => 'edit-order-' + round;
  const stamp = (scope: Scope) => [100 + round * 5, scope === '主页面' ? 60 : 140, 20];
  async function mount(scope: Scope = '主页面', competing = false) {
    round++;
    const { page } = session;
    served ??= page.route('http://orders.test/**', route => {
      const path = new URL(route.request().url()).pathname;
      const title = path === '/detail' ? '同源子页' : '主页面';
      const embed = path === '/host' ? '<iframe src="/detail" width="540" height="160" style="position:absolute;left:20px;top:175px"></iframe>' : '';
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <title>${title}</title>
        <style>
          #stamp {position:absolute; left:0; top:0; width:7px; height:7px; background:rgb(${stamp(title)})}
          button, #history {position:absolute; width:120px; height:40px; top:60px; left:${40 + round * 5}px}
          #${title === '主页面' ? 'live' : 'old'}, #history {left:${300 + round * 5}px}
          #cancel, #history {top:112px}
        </style>
        <span id="stamp"></span>
        <button id="old" data-testid="approve" aria-label="确认 A">订单 A</button>
        <button id="live" data-testid="approve" aria-label="确认 B">订单 B</button>
        <input id="first" data-testid="note" aria-label="备注 A" value="原文 A">
        <input id="second" data-testid="note" aria-label="备注 B" value="原文 B">
        <output></output>${embed}
        <script>
          for (const type of ['pointerdown', 'click', 'input']) document.addEventListener(type, event => {
            top.events.push([document.title, event.target.id, type, event.isTrusted])
            if (type === 'click') document.querySelector('output').append(event.target.textContent)
          }, true)
          if (top === window) window.events = []
        </script>` });
    });
    await served;
    await page.mouse.move(1, 1);
    await page.goto('http://orders.test/' + (scope === '主页面' ? 'main' : 'host'));
    if (competing) {
      const root = scope === '主页面' ? page : page.frameLocator('iframe');
      await root.locator('body').evaluate(body => body.insertAdjacentHTML('afterbegin', `
        <button id="cancel" data-testid="cancel" aria-label="确认 B">取消</button>
        <a id="history" role="link" data-testid="approve" aria-label="确认 B">历史</a>`));
    }
    const targets = (await call<Target[]>('app.list_targets')).filter(t => t.title === scope);
    expect(targets).toHaveLength(1);
    expect(targets[0].type).toBe(scope === '主页面' ? 'page' : 'webview');
    return targets[0].id;
  }

  const events = () => session.page.evaluate('window.events');
  async function replay(target: string, locator: Locator, type: 'click' | 'fill' = 'click') {
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '订单' }, steps: [
      { id: stepId(), source: 'agent', target, type, locator, ...(type === 'fill' && { params: { value: '新备注' } }) },
    ] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    expect(await events()).toEqual([]);
    return call('actions.execute_steps', { script, includeProgress: true });
  }

  // Sample the left edges of both rows. The child swaps A and B, and each run moves the controls.
  function outlinedOrders(base64: string, scope: Scope) {
    const png = PNG.sync.read(Buffer.from(base64, 'base64'));
    function pixel(x: number, y: number) {
      const offset = (y * png.width + x) * 4;
      return [...png.data.subarray(offset, offset + 3)];
    }
    const buttons = scope === '主页面' ? ['old', 'live'] : ['live', 'old'];
    const marked = [...buttons, 'cancel', 'history'].filter((_, i) => {
      const [r, g, b] = pixel((i % 2 ? 300 : 40) + round * 5, i < 2 ? 80 : 132);
      return b > r + 50 && b > g + 40;
    });
    expect.soft(pixel(5, 3)).toEqual(stamp(scope));
    if (marked.length) expect.soft(pixel(1, 3)).toEqual(stamp(scope));
    return marked;
  }

  // Inspect the image stored on this step, independently of page.screenshot.
  async function picturedOrders(scope: Scope = '主页面') {
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    try {
      const { script } = await rpc.call<{ script: Script }>('session.state');
      const shot = script.shots?.[stepId()];
      return shot ? outlinedOrders(shot.split(',')[1], scope) : [];
    } finally { rpc.close(); }
  }

  async function checkClick(scope: Scope, allowed: boolean) {
    expect.soft(await events()).toEqual(allowed ? [[scope, 'live', 'pointerdown', true], [scope, 'live', 'click', true]] : []);
    expect.soft(await session.page.locator('output').textContent()).toBe(allowed && scope === '主页面' ? '订单 B' : '');
    if (scope === '同源子页') {
      expect.soft(await session.page.frameLocator('iframe').locator('output').textContent()).toBe(allowed ? '订单 B' : '');
    }
  }

  it.each(['主页面', '同源子页'] as const)('%s 的预览、步骤图和唯一一次点击均为 B', async scope => {
    const target = await mount(scope, true);
    const { pngBase64 } = await call<{ pngBase64: string }>('page.screenshot', { targetId: target, highlight: button });
    expect.soft(outlinedOrders(pngBase64, scope)).toEqual(['live']);
    const result = await replay(target, button);
    await checkClick(scope, true);
    expect.soft(await picturedOrders(scope)).toEqual(['live']);
    expect(result).toMatchObject({ ok: true, progress: { [stepId()]: 'pass' } });
  }, 20_000);

  it('直接点击同时约束角色、名称和组件标识', async () => {
    const targetId = await mount('主页面', true);
    const result = await call('page.click', { targetId, locator: button });
    await checkClick('主页面', true);
    expect(result).toMatchObject({ ok: true });
  }, 20_000);

  it('省略角色仍按名称区分同一标识的按钮', async () => {
    const target = await mount();
    const result = await replay(target, { testId: button.testId, name: button.name });
    await checkClick('主页面', true);
    expect.soft(await picturedOrders()).toEqual(['live']);
    expect(result).toMatchObject({ ok: true });
  }, 20_000);

  it.each(['仅标识', '同名', '已改名', '已改标识', '已隐藏', '悬停后改名'] as const)('%s 时在按下前报告失败步骤', async mode => {
    const target = await mount();
    const { page } = session;
    await page.evaluate(reason => {
      const a = document.querySelector('#old')!;
      const b = document.querySelector<HTMLButtonElement>('#live')!;
      if (reason === '同名') a.setAttribute('aria-label', '确认 B');
      if (reason === '已隐藏') b.hidden = true;
      if (reason === '已改标识') b.setAttribute('data-testid', 'cancel');
      const rename = () => b.setAttribute('aria-label', '删除 B');
      if (reason === '已改名') rename();
      if (reason === '悬停后改名') {
        a.removeAttribute('data-testid');
        b.addEventListener('pointerenter', () => {
          rename();
          document.getElementById('stamp')!.style.borderLeft = '3px solid black';
        }, { once: true });
      }
    }, mode);
    const result = await replay(target, mode === '仅标识' ? { testId: button.testId } : button);
    if (mode === '悬停后改名') expect(await page.locator('#live').getAttribute('aria-label')).toBe('删除 B');
    await checkClick('主页面', false);
    // A valid pre-hover picture of B may remain. A post-rename highlight fails the stamp check.
    const marked = await picturedOrders();
    expect.soft(marked).toEqual(mode === '悬停后改名' && marked.length ? ['live'] : []);
    expect(result).toMatchObject({ ok: false, failedStepId: stepId(), progress: { [stepId()]: 'fail' }, error: expect.stringMatching(/\S/) });
  }, 20_000);

  it.each(['label', 'span', 'button'] as const)('标签代理点击 %s 悬停改绑后仅允许独立按钮', async kind => {
    const target = await mount();
    const { page } = session;
    await page.evaluate(kind => {
      document.body.innerHTML = `
        <input type="checkbox" id="a"><label for="a" id="la" data-testid="approve" aria-label="Confirm A">Confirm A</label>
        <input type="checkbox" id="b"><label for="b" id="lb" data-testid="approve" aria-label="Confirm B">Confirm B</label>
        <output></output>`;
      const label = document.querySelector<HTMLLabelElement>('#lb')!;
      if (kind !== 'label') {
        label.innerHTML = `<${kind} style="position:static" id="command" data-testid="toggle" aria-label="Toggle">Check B</${kind}>`;
      }
      label.addEventListener('pointerenter', () => { label.htmlFor = 'a'; }, { once: true });
      document.addEventListener('change', () => document.querySelector('output')!.append('change'));
    }, kind);
    const linked = () => page.evaluate(() => document.querySelector<HTMLLabelElement>('#lb')!.control?.id);
    expect(await linked()).toBe('b');
    const independent = kind === 'button';
    const result = await replay(target, kind === 'label' ? { testId: 'approve', name: 'Confirm B' } : { testId: 'toggle', name: 'Toggle' });
    expect.soft(await linked()).toBe('a');
    expect.soft(await events()).toEqual(independent ? [['主页面', 'command', 'pointerdown', true], ['主页面', 'command', 'click', true]] : []);
    expect.soft(await page.locator('output').textContent()).toBe(independent ? 'Check B' : '');
    expect.soft(await page.evaluate(() => [...document.querySelectorAll('input')].map(el => el.checked))).toEqual([false, false]);
    expect(result).toMatchObject(independent ? { ok: true, progress: { [stepId()]: 'pass' } } :
      { ok: false, failedStepId: stepId(), progress: { [stepId()]: 'fail' }, error: expect.stringMatching(/\S/) });
  }, 20_000);

  const notes = () => session.page.evaluate(() => [...document.querySelectorAll('input')].map(node => node.value));

  it('重复标识的输入框只更新 B 并触发一次编辑', async () => {
    const target = await mount();
    const result = await replay(target, note, 'fill');
    expect.soft(await notes()).toEqual(['原文 A', '新备注']);
    expect.soft(await events()).toEqual([['主页面', 'second', 'input', true]]);
    expect(result).toMatchObject({ ok: true, progress: { [stepId()]: 'pass' } });
  }, 20_000);

  it.each(['名称无匹配', '名称属于另一标识'] as const)('仅 A 的标识仍匹配但%s 时两格均不写入', async mode => {
    const target = await mount();
    await session.page.locator('#second').evaluate((field, reason) => {
      field.setAttribute('data-testid', 'private-note');
      if (reason === '名称无匹配') field.setAttribute('aria-label', '内部备注');
    }, mode);
    const result = await replay(target, note, 'fill');
    expect.soft(await notes()).toEqual(['原文 A', '原文 B']);
    expect.soft(await events()).toEqual([]);
    expect(result).toMatchObject({ ok: false, failedStepId: stepId(), progress: { [stepId()]: 'fail' }, error: expect.stringMatching(/\S/) });
  }, 20_000);

  it.each(['唯一目标透明', '透明副本与可见目标同名', '同名两格均可见', '聚焦后改名', '聚焦后标识转移'] as const)('输入身份核验：%s', async mode => {
    const target = await mount();
    const { page } = session;
    await page.evaluate(reason => {
      const first = document.querySelector<HTMLInputElement>('#first')!;
      const second = document.querySelector<HTMLInputElement>('#second')!;
      if (reason === '透明副本与可见目标同名' || reason === '同名两格均可见') {
        first.setAttribute('aria-label', '备注 B');
        if (reason === '透明副本与可见目标同名') first.style.opacity = '0';
      } else {
        first.setAttribute('data-testid', 'private-note');
        if (reason === '唯一目标透明') second.style.opacity = '0';
        if (reason === '聚焦后改名') second.addEventListener('focus', () => second.setAttribute('aria-label', '备注 A'), { once: true });
        if (reason === '聚焦后标识转移') {
          first.setAttribute('aria-label', '备注 B');
          second.addEventListener('focus', () => {
            first.dataset.testid = 'note';
            second.dataset.testid = 'private-note';
          }, { once: true });
        }
      }
    }, mode);
    const result = await replay(target, note, 'fill');
    if (mode === '聚焦后改名') expect(await page.locator('#second').getAttribute('aria-label')).toBe('备注 A');
    if (mode === '聚焦后标识转移') {
      expect(await page.evaluate(() => [...document.querySelectorAll('input')].map(el => [el.dataset.testid, el.ariaLabel])))
        .toEqual([['note', '备注 B'], ['private-note', '备注 B']]);
    }
    await checkEdit(result, mode === '透明副本与可见目标同名');
  }, 20_000);

  it.each(['关联不变', '聚焦后改指 A', '聚焦后 B 透明'] as const)('标签代理输入 %s', async mode => {
    const target = await mount();
    const { page } = session;
    const label = { testId: 'delivery-label', name: '送货备注' };
    await page.evaluate(({ mode, label }) => {
      const second = document.querySelector<HTMLInputElement>('#second')!;
      second.removeAttribute('aria-label');
      const caption = document.createElement('label');
      caption.dataset.testid = label.testId;
      caption.setAttribute('aria-label', label.name);
      caption.textContent = label.name;
      caption.htmlFor = second.id;
      second.before(caption);
      second.addEventListener('focus', () => {
        if (mode === '聚焦后改指 A') caption.htmlFor = 'first';
        if (mode === '聚焦后 B 透明') second.style.opacity = '0';
      }, { once: true });
    }, { mode, label });
    const observe = () => page.evaluate(() => ({
      control: document.querySelector('label')!.control?.id,
      opacity: getComputedStyle(document.getElementById('second')!).opacity,
    }));
    expect(await observe()).toEqual({ control: 'second', opacity: '1' });
    const result = await replay(target, label, 'fill');
    expect.soft(await observe()).toEqual({
      control: mode === '聚焦后改指 A' ? 'first' : 'second',
      opacity: mode === '聚焦后 B 透明' ? '0' : '1',
    });
    await checkEdit(result, mode === '关联不变');
  }, 20_000);

  it.each([false, true])('可编辑区域归属在聚焦后改变 %s', async moved => {
    const target = await mount();
    const { page } = session;
    await page.evaluate(changeOwner => {
      document.body.innerHTML = '<div id="old" contenteditable="true">draft <span id="marker" data-testid="note" aria-label="B">B</span></div><output></output>';
      const old = document.getElementById('old')!;
      const marker = document.getElementById('marker')!;
      old.addEventListener('focus', () => {
        if (changeOwner) {
          old.insertAdjacentHTML('beforeend', '<span contenteditable="false"><span contenteditable="true" id="inner"></span></span>');
          document.getElementById('inner')!.append(marker);
        }
        // Record the ownership transition outside the draft, even if a subsequent edit erases its children.
        if (document.activeElement === old && old.contains(marker)) {
          document.body.dataset.owner = marker.closest('[contenteditable="true"]')?.id;
        }
      }, { once: true });
    }, moved);
    const result = await replay(target, { testId: 'note', name: 'B' }, 'fill');
    expect.soft(await page.locator('body').getAttribute('data-owner')).toBe(moved ? 'inner' : 'old');
    expect.soft(await page.locator('#old').textContent()).toBe(moved ? 'draft B' : '新备注');
    expect.soft(await page.locator('#inner > #marker').allTextContents()).toEqual(moved ? ['B'] : []);
    await checkWrites(result, moved ? null : 'old');
  }, 20_000);

  async function checkEdit(result: unknown, allowed: boolean) {
    expect.soft(await notes()).toEqual(['原文 A', allowed ? '新备注' : '原文 B']);
    await checkWrites(result, allowed ? 'second' : null);
  }

  async function checkWrites(result: unknown, recipient: string | null) {
    // A click to focus the field is not an edit.
    const writes = await session.page.evaluate("window.events.filter(([, , type]) => type === 'input')");
    expect.soft(writes).toEqual(recipient ? [['主页面', recipient, 'input', true]] : []);
    expect(result, JSON.stringify(result)).toMatchObject(recipient ? { ok: true, progress: { [stepId()]: 'pass' } } :
      { ok: false, failedStepId: stepId(), progress: { [stepId()]: 'fail' }, error: expect.stringMatching(/\S/) });
  }
});
