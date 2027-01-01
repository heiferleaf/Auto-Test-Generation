import { chromium } from 'playwright';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { fillOnPage } from '../src/cdp/targets';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { useOrderSession } from './helpers/independent-order-session';
import { cancelled, capacity, dispatched, expectUnconfirmed, fault, hasUnconfirmedWarning, targetChanged } from './helpers/textarea-outcome';

const locator = { css: '#note', name: '备注' };
const multiline = '  第一行\r\n\r\n<原文>& \\n ${金额}\r尾行🙂\t  ';
const normalized = '  第一行\n\n<原文>& \\n ${金额}\n尾行🙂\t  ';
type Guard = 'cancel' | 'textInput' | 'redirect' | 'reassign' | 'changeId' | 'replace' | 'rename' | 'limit' | 'shrink' | 'rollback' | 'syncRollback' | 'remove';
type Stop = 'stopImmediatePropagation' | 'stopPropagation' | 'windowCapture';
type Receipt = { ok: boolean; error?: string; failedStepId?: string; progress?: Record<string, string> };
type Ledger = {
  values: string[];
  attempts: string[];
  previews: [string, string, string][];
  guard: string[];
  saved: string[];
  events: string[][];
};

it.each([
  { reason: '结果未确认，不会自动重发，建议重复提交', accepted: false },
  { reason: '结果未确认，禁止重发，可能已写入成功', accepted: true },
  { reason: '无法确认写入成功，请勿重发', accepted: true },
  { reason: '结果不符，未重试', accepted: false },
])('写后提示仅按 FILL 原因判断 $reason', ({ reason, accepted }) => {
  const message = 'step write failed: WEBVIEW_EVAL: Error: FILL: ' + reason + '\n    at listener (建议重复提交)';
  expect(hasUnconfirmedWarning(message)).toBe(accepted);
});

// NATIVE_TEXTAREA_LIVE=1, optionally set INDEPENDENT_CHROME_EXE to an installed Chromium.
describe.runIf(process.env.NATIVE_TEXTAREA_LIVE === '1')('UC-03 标准文本框的一次写入', () => {
  const session = useOrderSession({ executablePath: '', fixture: '' });

  async function mount({ child = false, single = false, empty = false, guard, stop }: {
    child?: boolean; single?: boolean; empty?: boolean; guard?: Guard; stop?: Stop;
  } = {}) {
    const { page, call } = session;
    await page.goto('about:blank');
    const fields = (single
      ? '<input id="note" aria-label="备注" value="原稿">'
      : '<textarea id="note" aria-label="备注">原稿</textarea>') +
      '<textarea id="other" aria-label="备注">邻稿</textarea>';
    await page.setContent(`<!doctype html><title>订单中心</title>
      ${child ? '<textarea id="note" aria-label="备注">主稿</textarea><iframe name="detail" width="420" height="140"></iframe>' : fields}
      <button>确认订单</button>`);
    const frame = child ? page.frame({ name: 'detail' })! : page.mainFrame();
    if (child) await frame.setContent('<!doctype html><title>订单详情</title><p>订单 A17</p>' + fields);
    await frame.evaluate(({ mode, stop, empty }) => {
      const host = window.top!.document;
      const note = document.querySelector<HTMLTextAreaElement | HTMLInputElement>('#note')!;
      const other = document.querySelector<HTMLTextAreaElement>('#other')!;
      const controls = [note, other];
      if (host !== document) controls.push(host.querySelector<HTMLTextAreaElement>('#note')!);
      const attempts: string[] = [], guard: string[] = [], events: string[][] = [];
      const previews: [string, string, string][] = [];
      let saved = ['A17', '原稿'];
      if (empty) note.value = ''; // The visible field was reset without notifying the order cache.
      // Keep the original references even if the application reassigns a locator during input.
      const watch = (field: HTMLInputElement | HTMLTextAreaElement, name: string, owner: string) => {
        // Register first at the window so an application capture handler cannot hide a retry.
        for (const type of ['beforeinput', 'textInput']) {
          field.ownerDocument.defaultView!.addEventListener(type, event => {
            if (event.target !== field) return;
            previews.push([type, name, field.value]);
            if (type === 'beforeinput') attempts.push(name);
          }, true);
        }
        field.addEventListener('input', () => {
          saved = [owner, field.value];
          events.push(['save', ...saved]);
        });
      };
      watch(note, '原对象', 'A17');
      watch(other, '邻近对象', 'B18');
      if (host !== document) watch(controls[2], '主页面', 'C19');
      host.querySelector('button')!.onclick = () => events.push(['submit', ...saved, note.value]);
      if (mode === 'limit') note.maxLength = 4;
      else if (mode === 'textInput') {
        note.addEventListener('textInput', event => {
          event.preventDefault();
          guard.push(mode, note.value);
        });
      } else if (mode === 'rollback' || mode === 'syncRollback' || mode === 'remove') {
        note.addEventListener('input', () => {
          if (mode === 'rollback') queueMicrotask(() => queueMicrotask(() => { note.value = '原稿'; guard.push(mode); }));
          else if (mode === 'syncRollback') { note.value = '原稿'; guard.push(mode); }
          else { note.remove(); guard.push(mode); }
        }, { once: true });
      } else if (mode || stop) {
        const listener: EventTarget = stop === 'windowCapture' ? window : stop === 'stopPropagation' ? document : note;
        listener.addEventListener('beforeinput', event => {
          if (stop === 'windowCapture') event.stopImmediatePropagation();
          else if (stop) event[stop]();
          if (stop) guard.push(stop);
          if (mode) guard.push(mode);
          guard.push(note.value);
          if (mode === 'cancel') event.preventDefault();
          if (mode === 'redirect') other.focus();
          if (mode === 'changeId') note.id = 'archived';
          if (mode === 'reassign') { note.id = 'archived'; other.id = 'note'; }
          if (mode === 'rename') note.setAttribute('aria-label', '保密字段');
          if (mode === 'replace') {
            const replacement = note.cloneNode(true) as HTMLTextAreaElement;
            replacement.value = '替换稿';
            controls.push(replacement);
            watch(replacement, '替换对象', 'D20');
            note.replaceWith(replacement);
            replacement.focus();
          }
          if (mode === 'shrink') note.maxLength = 4;
        }, { capture: listener !== note, once: true });
      }
      Object.assign(window, { readOrder: () => ({
        values: controls.map(field => field.value), attempts, guard, events, saved, previews,
      }) });
    }, { mode: guard, stop, empty });
    let previewCount = 0;
    const read = async () => {
      const { previews, ...state } = await frame.evaluate<Ledger>('readOrder()');
      // One read per request. Compatibility textInput is optional and must not be dispatched twice.
      const current = previews.slice(previewCount);
      previewCount = previews.length;
      expect(current.filter(([type]) => type === 'textInput').length).toBeLessThanOrEqual(1);
      // Each action here targets an untouched or previously rejected draft.
      const originals: Record<string, string> = { 原对象: empty ? '' : '原稿', 邻近对象: '邻稿', 主页面: '主稿', 替换对象: '替换稿' };
      for (const [type, name, value] of current) expect(value, type + ' ' + name).toBe(originals[name]);
      return state;
    };
    const initial = {
      values: [empty ? '' : '原稿', '邻稿', ...(child ? ['主稿'] : [])], saved: ['A17', '原稿'],
      attempts: [], guard: [], events: [],
    };
    expect(await read()).toEqual(initial);
    const targets = await call<{ id: string; title: string }[]>('app.list_targets');
    const host = targets.filter(t => t.title === '订单中心');
    expect(host).toHaveLength(1);
    const targetId = host[0].id;
    const fill = (value: string, css = '#note') => call<Receipt>('page.fill', { targetId, locator: { ...locator, css }, value });
    const run = (source: string, value: string) => call<Receipt>('actions.execute_steps', {
      includeProgress: true, script: { schema: 'electron-auto-test/step/v2', app: { name: '订单中心' }, steps: [
        { id: 'write', type: 'fill', source, locator, params: { value },
          target: child ? { frameText: '订单 A17' } : targetId },
        { id: 'submit', type: 'click', source, target: targetId, locator: { role: 'button', name: '确认订单' } },
      ] },
    });
    return { fill, run, read, initial };
  }

  for (const source of ['manual', 'recorded', 'agent']) {
    it(`${source} 在同源详情页仅自动保存一次完整备注，再按同一内容提交`, async () => {
      const form = await mount({ child: true });
      const receipt = await form.run(source, multiline);
      const after = await form.read();
      expect.soft(after).toEqual({
        values: [normalized, '邻稿', '主稿'], attempts: ['原对象'], guard: [],
        saved: ['A17', normalized], events: [['save', 'A17', normalized], ['submit', 'A17', normalized, normalized]],
      });
      expect(receipt, receipt.error).toMatchObject({ ok: true, progress: { write: 'pass', submit: 'pass' } });
    }, 30_000);
  }

  for (const [label, single, value, expected] of [
    ['混合换行与字面字符', false, multiline, normalized],
    ['标签与实体原文', false, '<b>文字</b>&\n', '<b>文字</b>&\n'],
    ['转义符与占位符原文', false, '&lt;b&gt;\n$&\\1', '&lt;b&gt;\n$&\\1'],
    ['首尾换行与空行', false, '\n首行\n\n末行\n', '\n首行\n\n末行\n'],
    ['显式清空', false, '', ''],
    ['单行输入框', true, '  A & B  ', '  A & B  '],
  ] as const) {
    it(`page.fill 在主页面只保存一次并保留${label}`, async () => {
      const form = await mount({ single });
      const receipt = await form.fill(value);
      const after = await form.read();
      expect.soft(after.attempts).toEqual(['原对象']);
      expect.soft(after).toMatchObject({
        values: [expected, '邻稿'], saved: ['A17', expected], events: [['save', 'A17', expected]],
      });
      expect(receipt, receipt.error).toMatchObject({ ok: true });
    }, 30_000);
  }

  // Chromium 回归：beforeinput 中阻断传播不等于取消编辑。guard 和 attempts 核对回调已到达，
  // saved、events 和控件值独立核对最终业务结果。
  for (const stop of ['stopImmediatePropagation', 'stopPropagation'] as const) {
    it.each(['allow', 'shrink', 'reassign', 'cancel', 'replace', 'rename'] as const)(
      stop + ' 下核对 %s 的保存与提交结果', async mode => {
      const child = stop === 'stopPropagation';
      const form = await mount({ child, stop, guard: mode === 'allow' ? undefined : mode });
      const result = await form.run('agent', multiline);
      const after = await form.read();
      if (mode === 'allow') {
        expect.soft(after).toEqual({
          values: [normalized, ...form.initial.values.slice(1)], attempts: ['原对象'], guard: [stop, '原稿'],
          saved: ['A17', normalized], events: [['save', 'A17', normalized], ['submit', 'A17', normalized, normalized]],
        });
        expect(result, result.error).toMatchObject({ ok: true, progress: { write: 'pass', submit: 'pass' } });
      } else {
        const values = mode === 'replace' ? [...form.initial.values, '替换稿'] : form.initial.values;
        expect(after).toEqual({ ...form.initial, values, attempts: ['原对象'], guard: [stop, mode, '原稿'] });
        expect(result).toMatchObject({ ok: false, failedStepId: 'write' });
        expect(result.progress).toEqual({ write: 'fail' });
        expect(result.error).not.toMatch(fault);
        expect(result.error).not.toMatch(dispatched);
        expect(result.error).toMatch(mode === 'shrink' ? capacity : mode === 'cancel' ? cancelled : targetChanged);
      }
    }, 30_000);
  }

  it.each(['allow', 'shrink', 'changeId', 'clear'] as const)(
    'window 捕获阶段 stopImmediatePropagation，核对 %s 的写入与提交', async mode => {
      const guard = mode === 'clear' ? 'changeId' : mode === 'allow' ? undefined : mode;
      const form = await mount({ guard, stop: 'windowCapture' });
      const value = mode === 'clear' ? '' : '甲\n乙\n丙';
      const result = await form.run('manual', value);
      if (guard) {
        expect(await form.read()).toEqual({ ...form.initial, attempts: ['原对象'], guard: ['windowCapture', guard, '原稿'] });
        expect(result).toMatchObject({ ok: false, failedStepId: 'write' });
        expect(result.progress).toEqual({ write: 'fail' });
        expect(result.error).not.toMatch(fault);
        expect(result.error).not.toMatch(dispatched);
        expect(result.error).toMatch(guard === 'shrink' ? capacity : targetChanged);
      } else {
        expect(await form.read()).toEqual({
          values: [value, '邻稿'], attempts: ['原对象'], guard: ['windowCapture', '原稿'], saved: ['A17', value],
          events: [['save', 'A17', value], ['submit', 'A17', value, value]],
        });
        expect(result).toMatchObject({ ok: true, progress: { write: 'pass', submit: 'pass' } });
      }
    }, 30_000);

  // 兼容旧式编辑器只在 textInput 中取消的路径，不能因 beforeinput 已通过就提交。
  it('主页面在 textInput 中取消后保留原稿，不自动保存或提交', async () => {
    const form = await mount({ guard: 'textInput' });
    const result = await form.run('manual', '甲\n乙\n丙');
    expect(await form.read()).toEqual({ ...form.initial, attempts: ['原对象'], guard: ['textInput', '原稿'] });
    expect(result).toMatchObject({ ok: false, failedStepId: 'write' });
    expect(result.progress).toEqual({ write: 'fail' });
    expect(result.error).toMatch(cancelled);
    expect(result.error).not.toMatch(fault);
    expect(result.error).not.toMatch(dispatched);
  }, 30_000);

  it.each([false, true])('整稿显式清空，控件预先为空 %s，写一次空值覆盖旧缓存后提交', async empty => {
    const form = await mount({ empty });
    const result = await form.run('manual', '');
    expect(await form.read()).toEqual({
      values: ['', '邻稿'], attempts: ['原对象'], guard: [], saved: ['A17', ''],
      events: [['save', 'A17', ''], ['submit', 'A17', '', '']],
    });
    expect(result, result.error).toMatchObject({ ok: true, progress: { write: 'pass', submit: 'pass' } });
  }, 30_000);

  it('应用在 beforeinput 中取消整稿清空，原稿保持不变且不提交', async () => {
    const form = await mount({ guard: 'cancel' });
    const result = await form.run('manual', '');
    expect(await form.read()).toEqual({ ...form.initial, attempts: ['原对象'], guard: ['cancel', '原稿'] });
    expect(result).toMatchObject({ ok: false, failedStepId: 'write' });
    expect(result.progress).toEqual({ write: 'fail' });
    expect(result.error).toMatch(cancelled);
    expect(result.error).not.toMatch(fault);
    expect(result.error).not.toMatch(dispatched);
  }, 30_000);

  it('整稿清空触发一次空值保存，应用同步恢复原稿后不再清空或提交', async () => {
    const form = await mount({ guard: 'syncRollback' });
    const result = await form.run('manual', '');
    expect(await form.read()).toEqual({
      values: ['原稿', '邻稿'], attempts: ['原对象'], guard: ['syncRollback'],
      saved: ['A17', ''], events: [['save', 'A17', '']],
    });
    expect(result).toMatchObject({ ok: false, failedStepId: 'write' });
    expect(result.progress).toEqual({ write: 'fail' });
    expectUnconfirmed(result.error);
  }, 30_000);

  it.each([
    ['manual', 'rollback'], ['manual', 'syncRollback'], ['manual', 'remove'], ['page.fill', 'rollback'],
  ] as [string, 'rollback' | 'syncRollback' | 'remove'][])('%s input 后 %s 要报告未确认且不重发', async (entry, guard) => {
    const form = await mount({ guard });
    const result: Receipt = entry === 'page.fill'
      ? await form.fill(normalized).catch((error: Error) => ({ ok: false, error: error.message }))
      : await form.run(entry, normalized);
    expect.soft(await form.read()).toEqual({
      values: [guard === 'remove' ? normalized : '原稿', '邻稿'], attempts: ['原对象'], guard: [guard],
      saved: ['A17', normalized], events: [['save', 'A17', normalized]],
    });
    expect(result.ok).toBe(false);
    if (entry !== 'page.fill') {
      expect(result.failedStepId).toBe('write');
      expect(result.progress).toEqual({ write: 'fail' });
    }
    expectUnconfirmed(result.error);
  }, 30_000);

  for (const entry of ['page.fill', '主页面', '同源子页']) {
    it.each(['cancel', 'redirect', 'reassign', 'limit', 'shrink'] as const)(
      entry + ' %s 首次请求不写入、不重试、不提交', async guard => {
      const form = await mount({ guard, child: entry === '同源子页' });
      const value = '甲\n🙂乙';
      const receipt: Receipt = entry === 'page.fill'
        ? await form.fill(value).catch((error: Error) => ({ ok: false, error: error.message }))
        : await form.run(entry === '主页面' ? 'manual' : 'recorded', value);
      const after = await form.read();
      expect(after).toEqual({
        ...form.initial,
        guard: guard === 'limit' ? [] : [guard, '原稿'],
        attempts: guard === 'limit' ? expect.any(Array) : ['原对象'],
      });
      if (guard === 'limit') expect([[], ['原对象']]).toContainEqual(after.attempts);
      if (entry !== 'page.fill') {
        expect(receipt.failedStepId).toBe('write');
        expect(receipt.progress).toEqual({ write: 'fail' });
      }
      expect(receipt.ok).toBe(false);
      expect(receipt.error ?? '').not.toMatch(fault);
      expect(receipt.error ?? '').not.toMatch(dispatched);
      expect(receipt.error ?? '').toMatch(guard === 'limit' || guard === 'shrink' ? capacity : guard === 'cancel' ? cancelled : targetChanged);
      if (entry === 'page.fill' && guard === 'limit') {
        // CRLF normalizes to one code unit, the emoji still takes two.
        expect(await form.fill('甲\r\n🙂')).toMatchObject({ ok: true });
        expect(await form.read()).toEqual({
          values: ['甲\n🙂', '邻稿'], attempts: [...after.attempts, '原对象'], guard: [],
          saved: ['A17', '甲\n🙂'], events: [['save', 'A17', '甲\n🙂']],
        });
      }
      if (entry === 'page.fill' && guard === 'cancel') {
        expect(await form.fill('邻\n新', '#other')).toMatchObject({ ok: true });
        expect(await form.read()).toEqual({
          values: ['原稿', '邻\n新'], attempts: ['原对象', '邻近对象'], guard: ['cancel', '原稿'],
          saved: ['B18', '邻\n新'], events: [['save', 'B18', '邻\n新']],
        });
        expect(await form.fill(value)).toMatchObject({ ok: true });
        expect(await form.read()).toEqual({
          values: [value, '邻\n新'], attempts: ['原对象', '邻近对象', '原对象'], guard: ['cancel', '原稿'],
          saved: ['A17', value], events: [['save', 'B18', '邻\n新'], ['save', 'A17', value]],
        });
      }
    }, 30_000);
  }

  it.each([
    ['中断清空，邻栏按 Delete 只删除一个字', '', '稿'],
    ['中断填写，邻栏仍可输入完全相同的文字', '现场补记', '现场补记邻稿'],
  ])('原栏聚焦后、写入前断开编辑连接：%s', async (_label, value, expected) => {
    const form = await mount();
    const { page } = session;
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), {
      createSocket: url => new WebSocket(url) as unknown as RpcSocket,
    });
    const { connectedPort } = await rpc.call<{ connectedPort: number }>('session.state').finally(() => rpc.close());
    expect(connectedPort).toBeGreaterThan(0);
    // The observer owns the live document. Only the separate editing connection is interrupted.
    const client = await chromium.connectOverCDP('http://127.0.0.1:' + connectedPort);
    try {
      const pages = client.contexts().flatMap(context => context.pages());
      expect(pages).toHaveLength(1);
      expect(await pages[0].title()).toBe('订单中心');
      let interrupted = false;
      const verifyTarget = async () => {
        if (interrupted || !await page.evaluate(() => document.activeElement?.id === 'note')) return;
        expect(await form.read()).toEqual(form.initial);
        await client.close();
        interrupted = true;
      };
      const failure = await fillOnPage(pages[0], locator, value, verifyTarget)
        .then(() => '', (error: Error) => error.message);
      expect(interrupted, '未到达原栏已聚焦且未发生输入的断连点').toBe(true);
      expect(client.isConnected()).toBe(false);
      expect(failure).toMatch(/断开|断连|关闭|连接中断|失联|closed|disconnected|connection lost/i);
      expect(await form.read()).toEqual(form.initial);
      const focused = await page.locator('#other').evaluate((field: HTMLTextAreaElement) => {
        field.focus();
        field.setSelectionRange(0, 0);
        return document.activeElement === field;
      });
      expect(focused).toBe(true);
      if (value === '') await page.keyboard.press('Delete');
      else await page.keyboard.insertText(value);
      expect(await form.read()).toEqual({
        values: ['原稿', expected], attempts: ['邻近对象'], guard: [],
        saved: ['B18', expected], events: [['save', 'B18', expected]],
      });
    } finally { if (client.isConnected()) await client.close(); }
  }, 30_000);
});
