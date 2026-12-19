import { beforeEach, describe, expect, it } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';
import { expectReadFailure } from './helpers/read-text-failure';

type Target = { id: string; type: string; title: string };
type Locator = Record<string, string | boolean | undefined>;
type Run = { ok: boolean; failedStepId?: string; error?: string; progress: Record<string, string> };
const receipt = '订单 A17 已受理';
const panel = { css: '#panel' };
const condition = (value: string, locator?: Locator) => ({ kind: 'textContains', value, locator });
const timeout = /超时|timed?\s*out/i;
const mismatch = /不包含|未包含|未出现|未找到|不匹配|没有|未匹配|not (?:found|contain)|missing/i;
const conflict = /冲突|矛盾|不一致|不同|conflict/i;
const unreadable = /不可见|不可读|隐藏|透明|未显示|无法读取|not visible|hidden|invisible|unreadable/i;

// Set RECEIPT_CONDITIONS_LIVE=1 and INDEPENDENT_CHROME_EXE to run the stdio → workbench → CDP path.
describe.runIf(process.env.RECEIPT_CONDITIONS_LIVE === '1')('公开 MCP 按实际回执放行登记', () => {
  const session = useOrderSession();
  const { call } = session;
  const events: string[] = [];
  let host: string;
  let child: string;

  let serving: Promise<void> | undefined;
  async function serve() {
    // Count submissions outside the renderer, even if a later action reloads the page.
    session.page.on('console', message => {
      if (message.text().startsWith('order:')) events.push(message.text());
    });
    await session.page.route('https://orders.test/**', route => {
      const main = route.request().url().endsWith('/home');
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <title>${main ? '订单首页' : '订单明细'}</title>
        ${main ? '<button id="submit">提交</button><button id="record">登记</button><button id="fallback">标待办</button><span id="ledger">未登记</span>' : ''}
        <section id="panel">待处理</section>
        ${main ? '<iframe name="detail" src="/detail" width="500" height="180"></iframe>' : ''}
        <script>
          function destination() {
            return document.body.dataset.detail === 'yes' ? document.querySelector('iframe').contentDocument : document
          }
          if (window === top) {
            document.getElementById('submit').onclick = event => {
              const doc = destination()
              console.log('order:submit:' + doc.title + ':' + event.isTrusted)
              if (doc.querySelector('[data-withhold-receipt]')) return
              setTimeout(() => {
                const result = doc.createElement('div')
                result.id = 'receipt'
                result.textContent = '${receipt}'
                doc.getElementById('panel').append(result)
                console.log('order:shown:' + doc.title)
              }, 650)
            }
            document.getElementById('fallback').onclick = event => {
              document.getElementById('ledger').textContent = '待办'
              console.log('order:fallback:' + event.isTrusted)
            }
            document.getElementById('record').onclick = event => {
              const doc = destination()
              const text = doc.getElementById('receipt')?.innerText || '过早登记'
              document.getElementById('ledger').textContent = text
              console.log('order:record:' + doc.title + ':' + text + ':' + event.isTrusted)
            }
          }
        </script>` });
    });
  }

  beforeEach(async () => {
    serving ??= serve();
    await serving;
    await session.page.goto('https://orders.test/home');
    const targets = await call<Target[]>('app.list_targets');
    host = targets.find(t => t.type === 'page' && t.title === '订单首页')!.id;
    child = targets.find(t => t.type === 'webview' && t.title === '订单明细')!.id;
    expect(child).not.toBe(host);
    events.length = 0;
  });

  async function mount(targetId: string, html: string) {
    const { page } = session;
    await page.locator('body').evaluate((body, detail) => { body.dataset.detail = detail; }, targetId === child ? 'yes' : 'no');
    const frame = targetId === child ? page.frame({ name: 'detail' })! : page.mainFrame();
    await frame.locator('#panel').evaluate((el, value) => { el.innerHTML = value; }, html);
  }

  const read = (targetId: string, locator?: Locator) => call('page.read_text', { targetId, locator });
  const wait = (targetId: string, value: string, locator?: Locator) =>
    call('page.waitUntil', { targetId, ...condition(value, locator), timeoutMs: 0 });

  async function rejectWait(targetId: string, value: string, locator?: Locator,
    { legacy = false, reason = timeout }: { legacy?: boolean; reason?: RegExp } = {}) {
    const name = legacy ? 'page.wait' : 'page.waitUntil';
    const args = legacy ? { targetId, text: value, durationMs: 0 } : { targetId, ...condition(value, locator), timeoutMs: 0 };
    const reply = await session.client.callTool({ name, arguments: args });
    const text = (reply.content as { text: string }[])[0].text;
    const context = JSON.stringify({ name, value, locator, text });
    expect.soft(reply.isError, context).toBe(true);
    expect.soft(text, context).not.toContain('不能泄露');
    expect.soft(text, context).toMatch(reason);
  }

  const click = (id: string) => ({ id, type: 'click', source: 'agent', target: host, locator: { css: '#' + id } });
  async function execute(steps: Record<string, unknown>[]) {
    const json = JSON.stringify({ schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps });
    const script = await call('script.import', { json });
    await call('script.open', { script });
    expect(events).toEqual([]);
    return call<Run>('actions.execute_steps', { script, includeProgress: true });
  }

  function run(target: string, gate: Record<string, unknown>, submit = false) {
    return execute([
      ...(submit ? [click('submit')] : []),
      { id: 'check', source: 'agent', target, ...gate },
      click('record'),
    ]);
  }

  function branch(target: string, locator?: Locator) {
    return execute([{
      id: 'check', type: 'assert', source: 'agent', target,
      control: { kind: 'if', condition: condition(receipt, locator) },
      children: [click('record'), click('fallback')],
    }]);
  }

  async function blocked(result: Run, expectedEvents: string[] = []) {
    expect.soft(events).toEqual(expectedEvents);
    expect.soft(await session.page.locator('#ledger').innerText()).toBe('未登记');
    expect(result).toMatchObject({ ok: false, failedStepId: 'check', progress: { check: 'fail' } });
    expect(result.progress).not.toHaveProperty('record');
    expect(result.progress).not.toHaveProperty('fallback');
    expect(result.error).not.toContain('不能泄露');
  }

  describe.each(['订单首页', '订单明细'])('%s', title => {
    const target = () => title === '订单明细' ? child : host;

    it('整页和容器等待排除输入值、选项、草稿、隐藏副本与辅助名称', async () => {
      const id = target();
      await mount(id, `<div aria-label="名称成功">待核对</div>
        <input value="单行成功不能泄露"><textarea>多行成功不能泄露</textarea>
        <select><option>选中成功不能泄露</option><option>备选成功不能泄露</option></select>
        <div id="editor" contenteditable="true"><b>编辑成功不能泄露</b><span contenteditable="false">附件成功不能泄露</span></div>
        <div style="opacity:0">透明成功不能泄露</div><div hidden>隐藏成功不能泄露</div>`);
      expect(await read(id, panel)).toEqual({ text: '待核对', truncated: false });
      for (const value of ['单行成功', '多行成功', '选中成功', '备选成功', '编辑成功', '附件成功', '透明成功', '隐藏成功', '名称成功']) {
        await rejectWait(id, value, undefined, { legacy: true });
        await rejectWait(id, value);
        await rejectWait(id, value, panel);
      }
      for (const [css, value] of [['input', '单行成功'], ['textarea', '多行成功'], ['select', '选中成功'],
        ['#editor b', '编辑成功'], ['#editor span', '附件成功']]) await rejectWait(id, value, { css });
      expect(events).toEqual([]);
    }, 30_000);

    it('仅显式定位唯一的富文本编辑宿主可核对局部输入，正文读取仍为空', async () => {
      const id = target();
      const editor = { css: '#editor' };
      await mount(id, '<div id="editor" contenteditable="true"><b>待发送 A17</b><span hidden>隐藏副本</span></div>');
      expect(await read(id, editor)).toEqual({ text: '', truncated: false });
      expect(await wait(id, '待发送 A17', editor)).toMatchObject({ ok: true });
      await rejectWait(id, '隐藏副本', editor);
      await rejectWait(id, '待发送 A17', { css: '#editor b' });
      await rejectWait(id, '待发送 A17', panel);
      await rejectWait(id, '待发送 A17');
    });

    it.each(['不可编辑的中间节点', '开放 Shadow DOM'])('嵌套独立编辑宿主只可核对各自输入，隔着%s也不借用另一宿主的草稿', async boundary => {
      const id = target();
      const outer = { css: '#a' };
      const inner = { css: '#b' };
      const editor = '<span id="b" contenteditable="true">B</span>';
      if (boundary === '开放 Shadow DOM') {
        await mount(id, '<div id="a" contenteditable="true">A<span id="component"></span></div>');
        const frame = id === child ? session.page.frame({ name: 'detail' })! : session.page.mainFrame();
        await frame.locator('#component').evaluate((host, html) => {
          host.attachShadow({ mode: 'open' }).innerHTML = html;
        }, editor);
      } else {
        await mount(id, '<div id="a" contenteditable="true">A<span contenteditable="false">' + editor + '</span></div>');
      }
      for (const locator of [outer, inner]) expect(await read(id, locator)).toEqual({ text: '', truncated: false });
      expect(await wait(id, 'A', outer)).toMatchObject({ ok: true });
      await rejectWait(id, 'B', outer);
      expect(await wait(id, 'B', inner)).toMatchObject({ ok: true });
      await rejectWait(id, 'A', inner);
      expect(events).toEqual([]);
    });

    it.each([{ ...panel, xpath: '' }, { ...panel, testID: 'wrong' }])(
      '定位含无效附加字段 %j 不得静默退回 CSS', async locator => {
        const targetId = target();
        await mount(targetId, receipt);
        expect(await read(targetId, panel)).toEqual({ text: receipt, truncated: false });
        expect(await wait(targetId, receipt, panel)).toMatchObject({ ok: true });
        expectReadFailure(await session.client.callTool({ name: 'page.read_text', arguments: { targetId, locator } }), [receipt]);
        const reason = /无效|非法|未知|不支持|不允许|空白|为空|非空|invalid|unknown|unsupported|blank|non.?empty/i;
        await rejectWait(targetId, receipt, locator, { reason });
        expect(events).toEqual([]);
      });

    it('屏外正文末尾在读数上限之外，整页和容器仍可核对准确的换行与空格', async () => {
      const id = target();
      const prefix = '甲'.repeat(4000);
      const value = '发票 A12\n收件人  李雷';
      await mount(id, prefix + '<p>发票   <b>A</b>12<br><span style="white-space:pre">收件人  李雷</span></p>');
      expect(await read(id, panel)).toEqual({ text: prefix, truncated: true });
      expect(await call('page.wait', { targetId: id, text: value, durationMs: 0 })).toMatchObject({ ok: true });
      for (const locator of [undefined, panel]) {
        expect(await wait(id, value, locator)).toMatchObject({ ok: true });
        await rejectWait(id, value.replace('  ', ' '), locator);
      }
      expect(events).toEqual([]);
    });

    it('按定位线索交集核对唯一可见项，歧义、冲突、无效或缺失时不得借相邻回执成功', async () => {
      const id = target();
      const row = (key: string, text: string) =>
        `<div id="${key}" role="status" aria-label="${key}" data-testid="row">${text}</div>`;
      await mount(id, '<div style="opacity:0">' + row('旧', '已作废') + '</div>' +
        row('甲', receipt) + row('乙', '待处理') + '<button aria-label="甲">查看</button>');
      const first = { testId: 'row', role: 'status', name: '甲', textExact: true };
      expect(await wait(id, receipt, first)).toMatchObject({ ok: true });
      expect(await wait(id, '待处理', { ...first, name: '乙' })).toMatchObject({ ok: true });
      expect(await wait(id, receipt, { css: '#甲', xpath: '//*[@id="甲"]' })).toMatchObject({ ok: true });
      await rejectWait(id, receipt, { testId: 'row' }, { reason: /歧义|不唯一|多(?:个|项|处|条)|ambiguous|multiple|not unique/i });
      await rejectWait(id, receipt, { css: '#乙' });
      await rejectWait(id, receipt, { css: '#missing' });
      await rejectWait(id, receipt, { ...first, css: '[' }, { reason: /无效|非法|语法|错误|invalid|syntax|not a valid/i });
      for (const locator of [
        { css: '#甲', xpath: '//*[@id="乙"]' }, { ...first, css: '#乙' },
        { ...first, xpath: '//*[@id="乙"]' }, { ...first, text: '待处理' }, { ...first, role: 'button' },
      ]) await rejectWait(id, receipt, locator, { reason: conflict });
      await mount(id, '<div style="opacity:0">' + row('旧', '已作废') + '</div>' + row('甲', receipt));
      expect(await wait(id, receipt, { testId: 'row' })).toMatchObject({ ok: true });
    });

    const gates = ['旧稿整页', '条件整页', '条件容器', '稍后出现的结果区'];
    function gate(kind: string, timeoutMs: number) {
      if (kind === '旧稿整页') return { type: 'wait', params: { key: receipt, durationMs: timeoutMs } };
      const locator = kind === '条件整页' ? undefined : kind === '条件容器' ? panel : { css: '#receipt' };
      return { type: 'waitUntil', params: { assertion: condition(receipt, locator), timeoutMs } };
    }
    const initial = `<div>待提交</div><div contenteditable="true">不能泄露${receipt}</div><div hidden>${receipt}</div>`;
    it.each(gates)('%s 在真实回执出现后只登记一次', async kind => {
      const id = target();
      await mount(id, initial);
      expect(await read(id, panel)).toEqual({ text: '待提交', truncated: false });
      const result = await run(id, gate(kind, 4000), true);
      expect(result).toMatchObject({ ok: true, progress: { submit: 'pass', check: 'pass', record: 'pass' } });
      expect(events).toEqual(['order:submit:' + title + ':true', 'order:shown:' + title, 'order:record:' + title + ':' + receipt + ':true']);
      expect(await read(id, panel)).toEqual({ text: '待提交\n' + receipt, truncated: false });
      expect(await session.page.locator('#ledger').innerText()).toBe(receipt);
    }, 30_000);

    // A slow renderer could already have the receipt at the first poll in the success case.
    // Keep the same submit step here but never publish a receipt, regardless of elapsed time.
    it.each(gates)('%s 已提交却没有回执时不能重发或登记', async kind => {
      const id = target();
      await mount(id, '<div data-withhold-receipt>' + initial + '</div>');
      const result = await run(id, gate(kind, 350), true);
      await blocked(result, ['order:submit:' + title + ':true']);
      expect(result.progress.submit).toBe('pass');
      expect(result.error).toMatch(timeout);
      expect(await read(id, panel)).toEqual({ text: '待提交', truncated: false });
    }, 30_000);

    it.each([...gates, '断言容器'])('%s 删除提交步骤后不能登记，保留具体失败原因', async kind => {
      const id = target();
      await mount(id, initial);
      const result = await run(id, kind === '断言容器' ? { type: 'assert', expect: condition(receipt, panel) } : gate(kind, 350));
      await blocked(result);
      if (kind !== '断言容器') expect(result.error).toMatch(timeout);
      if (kind !== '稍后出现的结果区') expect(result.error).toMatch(mismatch);
      else expect(result.error).toMatch(/找不到|取不到|未找到|不存在|无匹配|not found|missing/i);
    }, 30_000);
  });

  it.each([
    { state: '测试标识与 CSS 冲突', locator: { testId: 'new', css: '#other' } },
    { state: '测试标识与 CSS 冲突且角色缺失', locator: { testId: 'new', css: '#other', role: 'status' } },
    { state: 'CSS 与 XPath 冲突', locator: { css: '#receipt', xpath: '//*[@id="other"]' } },
    { state: '未出现', locator: { css: '#absent' } },
  ])('结果区定位 $state，只有正常未满足时才执行 Else', async ({ state, locator }) => {
    await mount(host, `<div id="receipt" data-testid="new">${receipt}</div><div id="other">待处理</div>`);
    const result = await branch(host, locator);
    if (state !== '未出现') {
      await blocked(result);
      expect(result.error).toMatch(conflict);
    } else {
      expect(result).toMatchObject({ ok: true, progress: { check: 'pass', fallback: 'pass' } });
      expect(result.progress).not.toHaveProperty('record');
      expect(events).toEqual(['order:fallback:true']);
      expect(await session.page.locator('#ledger').innerText()).toBe('待办');
    }
  }, 30_000);

  it.each(['整页', '容器'])('宿主透明时子页%s不能放行登记，恢复显示后可核对', async scope => {
    const locator = scope === '整页' ? undefined : panel;
    await mount(child, receipt);
    const iframe = session.page.locator('iframe');
    await iframe.evaluate(el => { el.style.opacity = '0'; });
    await rejectWait(child, receipt, locator, { reason: unreadable });
    if (!locator) await rejectWait(child, receipt, undefined, { legacy: true, reason: unreadable });
    const result = await run(child, { type: 'waitUntil', params: { assertion: condition(receipt, locator), timeoutMs: 200 } });
    await blocked(result);
    await iframe.evaluate(el => { el.style.opacity = '1'; });
    expect(await wait(child, receipt, locator)).toMatchObject({ ok: true });
  }, 30_000);

  it.each(['整页', '容器'])('子页%s不可读时两个分支都停止，恢复后只登记一次', async scope => {
    const locator = scope === '整页' ? undefined : panel;
    await mount(child, `<div id="receipt">${receipt}</div>`);
    const iframe = session.page.locator('iframe');
    await iframe.evaluate(el => { el.style.opacity = '0'; });
    const result = await branch(child, locator);
    await blocked(result);
    expect(result.error).toMatch(unreadable);
    await iframe.evaluate(el => { el.style.opacity = '1'; });
    const restored = await branch(child, locator);
    expect(restored).toMatchObject({ ok: true, progress: { check: 'pass', record: 'pass' } });
    expect(restored.progress).not.toHaveProperty('fallback');
    expect(events).toEqual(['order:record:订单明细:' + receipt + ':true']);
    expect(await session.page.locator('#ledger').innerText()).toBe(receipt);
  }, 30_000);
});
