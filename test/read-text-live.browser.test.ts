import { beforeEach, describe, expect, it } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';
import { expectReadFailure, replyText } from './helpers/read-text-failure';

type Target = { type: string; id: string; title: string };
type Reading = { text: string; truncated: boolean };
const status = { css: '#receipt' };
const complete = (text: string): Reading => ({ text, truncated: false });

describe.runIf(process.env.READ_TEXT_LIVE === '1')('公开 MCP 只读正文与本次回执', () => {
  const session = useOrderSession();
  const { call } = session;
  const events: string[] = [];
  let host: string;
  let child: string;

  let serving: Promise<void> | undefined;
  async function serve() {
    // Keep the audit trail outside the documents so a reload cannot erase a duplicate submission.
    session.page.on('console', message => {
      if (message.text().startsWith('order:')) events.push(message.text());
    });
    await session.page.route('https://orders.test/**', route => {
      const main = route.request().url().endsWith('/home');
      const title = main ? '主订单' : '子订单';
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <title>${title}</title><header>${title}</header><button data-testid="${title}">提交</button>
        <div id="receipt">${title}待提交</div>
        ${main ? '<iframe src="/detail" name="detail" width="480" height="210"></iframe>' : ''}
        <script>
          for (const type of ['pointerdown', 'click', 'focusin', 'focusout', 'input', 'change', 'scroll']) {
            document.addEventListener(type, event => console.log(['order', document.title, type, event.isTrusted].join(':')), true)
          }
          document.querySelector('button').onclick = () => {
            document.querySelector('#receipt').textContent = document.title + '已受理 ' + crypto.randomUUID()
          }
        </script>` });
    });
  }

  beforeEach(async () => {
    serving ??= serve();
    await serving;
    await session.page.goto('https://orders.test/home');
    expect(await session.page.locator('iframe').evaluate(el => (el as HTMLIFrameElement).contentDocument?.title)).toBe('子订单');
    const targets = await call<Target[]>('app.list_targets');
    expect(targets).toContainEqual(expect.objectContaining({ type: 'page', title: '主订单' }));
    expect(targets).toContainEqual(expect.objectContaining({ type: 'webview', title: '子订单' }));
    host = targets.find(t => t.type === 'page')!.id;
    child = targets.find(t => t.type === 'webview')!.id;
    expect(child).not.toBe(host);
    events.length = 0;
  });

  async function read(targetId: string, locator?: Record<string, unknown>): Promise<Reading> {
    const reply = await session.client.callTool({ name: 'page.read_text', arguments: { targetId, locator } });
    const text = replyText(reply);
    expect(reply.isError, text).not.toBe(true);
    return JSON.parse(text);
  }

  async function refuse(args: Record<string, unknown>, excluded: string[] = []) {
    expectReadFailure(await session.client.callTool({ name: 'page.read_text', arguments: args }), excluded);
  }

  async function expectAmbiguous(locator: Record<string, unknown>, excluded: string[] = []) {
    const reply = await session.client.callTool({ name: 'page.read_text', arguments: { targetId: host, locator } });
    const reason = expectReadFailure(reply, excluded);
    expect(reason).toMatch(/歧义|不唯一|多(?:个|项|处|条)|[2两二]\s*(?:个|项|处|条)|ambiguous|multiple|more than one|not unique|2 matches/i);
  }

  it.each(['主订单', '子订单'])('%s 仅提交一次，重复读取当次未知回执，再按已知文字核对', async title => {
    const { page } = session;
    const main = title === '主订单';
    const [targetId, other] = main ? [host, child] : [child, host];
    const frame = main ? page.mainFrame() : page.frame({ name: 'detail' })!;
    const untouched = main ? '子订单待提交' : '主订单待提交';
    const snapshot = () => call('page.snapshot', { targetId });
    const button = expect.objectContaining({ role: 'button', name: '提交', testId: title, visible: true });
    expect(await snapshot()).toContainEqual(button);
    expect(await read(targetId, status)).toEqual(complete(title + '待提交'));
    expect(events).toEqual([]);
    expect(await call('page.click', { targetId, locator: { role: 'button', name: '提交' } })).toMatchObject({ ok: true });
    const receipt = await frame.locator('#receipt').innerText();
    expect(receipt).toMatch(new RegExp('^' + title + '已受理 [0-9a-f-]{36}$'));
    const afterClick = [...events];
    expect(afterClick.filter(event => /:(pointerdown|click):/.test(event))).toEqual([
      'order:' + title + ':pointerdown:true', 'order:' + title + ':click:true',
    ]);
    for (let pass = 0; pass < 2; pass++) {
      expect(await read(targetId, status)).toEqual(complete(receipt));
      expect(await read(targetId)).toEqual(complete([title, '提交', receipt].join('\n')));
      expect(await read(other, status)).toEqual(complete(untouched));
    }
    expect(await snapshot()).toContainEqual(button);
    const known = { targetId, kind: 'textContains', locator: status, value: receipt, timeoutMs: 0 };
    expect(await call('page.waitUntil', known)).toMatchObject({ ok: true });
    await expect(call('page.waitUntil', { ...known, targetId: other })).rejects.toThrow(/^page\.waitUntil: /);
    expect(await frame.locator('#receipt').innerText()).toBe(receipt);
    expect(events).toEqual(afterClick);
  }, 30_000);

  async function mountPanel() {
    const frame = session.page.frame({ name: 'detail' })!;
    await frame.locator('body').evaluate(body => {
      body.innerHTML = `<section id="panel">
        <div hidden>${'隐'.repeat(4500)}</div>
        <div>发票 <b>A</b>12   <em>已</em>发送<br>收件人    李雷</div>
        <div style="white-space:pre-wrap">行  三\n行  四</div>
        <div hidden>秘密隐藏</div><div style="display:none">秘密副本</div>
        <div style="visibility:hidden">秘密区域</div><div style="opacity:0"><div id="old">秘密旧稿</div></div>
        <script>/* 秘密脚本 */</script><input value="秘密输入"><textarea>秘密多行</textarea>
        <select><option>秘密选中</option><option>秘密备选</option></select>
        <div contenteditable="true"><b id="draft">秘密草稿</b><span contenteditable="false">秘密附件</span></div>
        <ul><li>送达</li><li>已归档</li></ul>
        <dialog open><div role="status">签收完成</div><button disabled>查看</button></dialog>
      </section><div id="empty" style="height:20px"></div>`;
    });
  }

  it.each(['input', 'textarea', 'select', '#draft', '[contenteditable=false]'])(
    '直接定位可见编辑区或其后代 %s 也不能读出草稿', async css => {
      await mountPanel();
      expect(await read(child, { css })).toEqual(complete(''));
      expect(events).toEqual([]);
    });

  it('支持 EditContext 时，编辑宿主的后代、祖先与整页都不能读到草稿', async ({ skip }) => {
    const frame = session.page.frame({ name: 'detail' })!;
    if (!await frame.evaluate("typeof EditContext === 'function'")) skip();
    await frame.locator('body').evaluate(body => {
      body.innerHTML = '<section>已提交<div id="editor"><span>秘密编辑</span></div></section>';
    });
    await frame.evaluate("document.getElementById('editor').editContext = new EditContext(); void 0");
    expect(await read(child, { css: '#editor span' })).toEqual(complete(''));
    expect(await read(child, { css: 'section' })).toEqual(complete('已提交'));
    expect(await read(child)).toEqual(complete('已提交'));
    expect(events).toEqual([]);
  });

  it('子页保留行内顺序、换行与空格，整页和容器都排除隐藏内容、输入及编辑子树', async () => {
    await mountPanel();
    const expected = complete('发票 A12 已发送\n收件人 李雷\n行  三\n行  四\n送达\n已归档\n签收完成\n查看');
    expect(await read(child)).toEqual(expected);
    expect(await read(child, { css: '#panel' })).toEqual(expected);
    expect(await read(child, { css: '#empty' })).toEqual(complete(''));
    await refuse({ targetId: child, locator: { css: '#old' } }, ['秘密']);
    expect(events).toEqual([]);
  });

  it.each(['整页', '结果区'])('宿主 iframe 完全透明时拒绝读取子页%s，重新显示后返回最新回执', async scope => {
    const { page } = session;
    const locator = scope === '结果区' ? status : undefined;
    const prefix = locator ? '' : '子订单\n提交\n';
    const iframe = page.locator('iframe');
    expect(await read(child, locator)).toEqual(complete(prefix + '子订单待提交'));
    await iframe.evaluate(el => { el.style.opacity = '0'; });
    await page.frameLocator('iframe').locator('#receipt').evaluate(el => { el.textContent = '秘密新回执'; });
    await refuse({ targetId: child, locator }, ['秘密新回执', '子订单待提交', '主订单待提交']);
    await iframe.evaluate(el => { el.style.opacity = '1'; });
    expect(await read(child, locator)).toEqual(complete(prefix + '秘密新回执'));
    expect(events).toEqual([]);
  });

  it('content-visibility:hidden 保留尺寸的旧回执不能读取，也不干扰定位唯一可见回执', async () => {
    await session.page.locator('body').evaluate(body => {
      body.innerHTML = `<div id="old" class="ack" style="content-visibility:hidden;height:40px"><span>旧回执</span></div>
        <div class="ack">本轮回执</div>`;
    });
    await refuse({ targetId: host, locator: { css: '#old' } }, ['旧回执']);
    await refuse({ targetId: host, locator: { css: '#old span' } }, ['旧回执']);
    expect(await read(host, { css: '.ack' })).toEqual(complete('本轮回执'));
    expect(await read(host)).toEqual(complete('本轮回执'));
    expect(events).toEqual([]);
  });

  it('折叠的 details 只显示摘要，固定高度的旧回执不能读取或干扰同类定位', async () => {
    await session.page.locator('body').evaluate(body => {
      body.innerHTML = `<details><summary>历史</summary><div class="ack" id="old" style="height:40px">旧回执</div></details>
        <div class="ack">本轮回执</div>`;
    });
    await refuse({ targetId: host, locator: { css: '#old' } }, ['旧回执']);
    expect(await read(host, { css: '.ack' })).toEqual(complete('本轮回执'));
    expect(await read(host)).toEqual(complete('历史\n本轮回执'));
    expect(events).toEqual([]);
  });

  it('visibility:visible 的子项可以覆盖父级隐藏状态', async () => {
    await session.page.locator('body').evaluate(body => {
      body.innerHTML = '<div style="visibility:hidden">旧回执<span id="now" style="visibility:visible">本轮回执</span></div>';
    });
    expect(await read(host)).toEqual(complete('本轮回执'));
    expect(await read(host, { css: '#now' })).toEqual(complete('本轮回执'));
    expect(events).toEqual([]);
  });

  it('表单内名为 hidden 的控件不能隐藏整个表单的正文', async () => {
    await session.page.locator('body').evaluate(body => {
      body.innerHTML = '<form><p>Current</p><input type="hidden" name="hidden" value="secret"></form>';
    });
    expect(await read(host)).toEqual(complete('Current'));
    expect(await read(host, { css: 'form' })).toEqual(complete('Current'));
    expect(events).toEqual([]);
  });

  it.each(['hidden', 'isContentEditable', 'innerText', 'checkVisibility'])('观察不触发自定义组件的 %s 业务 getter', async property => {
    const { page } = session;
    await page.evaluate(key => {
      class Receipt extends HTMLElement {}
      Object.defineProperty(Receipt.prototype, key, { get() {
        document.body.dataset.submissions = String(Number(document.body.dataset.submissions) + 1);
        console.log('order:submit:' + key);
        if (key === 'checkVisibility') return () => true;
        if (key === 'innerText') return '待审核';
        return false;
      } });
      customElements.define('order-receipt', Receipt);
      document.body.dataset.submissions = '0';
      document.body.innerHTML = '<order-receipt role="status">待审核</order-receipt>';
    }, property);
    const submissions = () => page.evaluate(() => document.body.dataset.submissions);
    expect(await submissions()).toBe('0');
    expect(events).toEqual([]);
    expect(await read(host)).toEqual(complete('待审核'));
    expect(await read(host, { css: 'order-receipt' })).toEqual(complete('待审核'));
    expect(await read(host, { role: 'status', name: '待审核', textExact: true })).toEqual(complete('待审核'));
    expect(await submissions()).toBe('0');
    expect(events).toEqual([]);
  });

  it.each([
    { testId: 'ack' }, { role: 'status', name: '处理结果', textExact: true },
    { css: '[data-testid="ack"]' }, { xpath: '//*[@data-testid="ack"]' },
  ])('原生模态框打开时 %j 按全部可见回执判断歧义，唯一的背景回执仍可读', async locator => {
    const { page } = session;
    const row = (text: string) => '<div role="status" aria-label="处理结果" data-testid="ack">' + text + '</div>';
    await page.evaluate(rows => {
      document.body.innerHTML = rows + '<dialog><button id="close">关闭</button></dialog>';
      document.querySelector('dialog')!.showModal();
    }, row('已退回') + row('已受理'));
    const active = () => page.evaluate(() => document.querySelector('dialog:modal')?.contains(document.activeElement));
    expect(await active()).toBe(true);
    events.length = 0;
    const receipts = ['已退回', '已受理', '待确认'];
    await expectAmbiguous(locator, receipts);
    await page.evaluate(() => document.querySelector('[role="status"]')!.remove());
    expect(await read(host, locator)).toEqual(complete('已受理'));
    await page.locator('dialog').evaluate((dialog, html) => dialog.insertAdjacentHTML('beforeend', html), row('待确认'));
    await expectAmbiguous(locator, receipts);
    expect(await active()).toBe(true);
    expect(events).toEqual([]);
  });

  it('多层嵌套正文按当次显示精确匹配，祖先同文时拒绝歧义，草稿不参与匹配', async () => {
    const { page } = session;
    await page.locator('body').evaluate(body => {
      body.innerHTML = '<main></main>';
      let container = body.querySelector('main')!;
      for (let depth = 0; depth < 120; depth++) container = container.appendChild(document.createElement('div'));
      container.innerHTML = `<div id="label">订单 17</div><div id="receipt">物流<span>已发出</span></div>
        <div contenteditable><b>物流已签收</b></div>`;
    });
    const sent = { text: '物流已发出', textExact: true };
    const received = { text: '物流已签收', textExact: true };
    expect(await read(host, sent)).toEqual(complete(sent.text));
    expect(await read(host, { css: 'main' })).toEqual(complete('订单 17\n物流已发出'));
    await refuse({ targetId: host, locator: received });
    await refuse({ targetId: host, locator: { text: '未入库', textExact: true } });

    await page.locator('#label').evaluate(el => { el.style.display = 'none'; });
    await expectAmbiguous(sent);
    expect(await read(host, { ...status, ...sent })).toEqual(complete(sent.text));

    await page.evaluate(() => {
      document.getElementById('label')!.style.display = 'block';
      document.querySelector('#receipt span')!.textContent = '已签收';
    });
    expect(await read(host, received)).toEqual(complete(received.text));
    await refuse({ targetId: host, locator: sent });
    expect(await read(host)).toEqual(complete('订单 17\n物流已签收'));
    expect(events).toEqual([]);
  });

  it('嵌套开放 Shadow DOM 依插槽顺序读取，同类副本仅有一个可见时定位该项', async () => {
    await session.page.locator('body').evaluate(body => {
      body.innerHTML = `<main id="inbox">
        <div slot="old" id="old" class="ack">旧回执</div>
        <div slot="live" class="ack">本轮回执</div>
        <div slot="unused">未分配内容</div>
        <div slot="pending" id="pending">编辑草稿</div>
      </main>`;
      const root = document.getElementById('inbox')!.attachShadow({ mode: 'open' });
      root.innerHTML = `<div style="opacity:0"><slot name="old"></slot></div>
        <section><div slot="after">记录 2</div><div slot="before">记录 1</div></section>
        <slot name="live">无回执</slot><div contenteditable><slot name="pending"></slot></div>`;
      const nested = root.querySelector('section')!.attachShadow({ mode: 'open' });
      nested.innerHTML = '<div>已受理</div><slot name="before"></slot><slot name="after"></slot>';
    });
    const expected = complete('已受理\n记录 1\n记录 2\n本轮回执');
    expect(await read(host, { css: '.ack' })).toEqual(complete('本轮回执'));
    expect(await read(host)).toEqual(expected);
    expect(await read(host, { css: '#inbox' })).toEqual(expected);
    expect(await read(host, { css: '#pending' })).toEqual(complete(''));
    await refuse({ targetId: host, locator: { css: '#old' } }, ['旧回执', '编辑草稿']);
    expect(events).toEqual([]);
  });

  it('定位线索须共同约束唯一可见项，错误输入不得回退，也不改变默认观察界面', async () => {
    await session.page.frame({ name: 'detail' })!.locator('body').evaluate(body => body.insertAdjacentHTML('beforeend', `
      <div hidden><button data-testid="row" aria-label="查 B">旧 B</button></div>
      <button id="a" data-testid="row" aria-label="查 A">记录 A</button>
      <button id="b" data-testid="row" aria-label="查 B">记录 B</button>`));
    const current = () => call('page.snapshot');
    const main = expect.objectContaining({ role: 'button', testId: '主订单' });
    expect(await current()).toContainEqual(main);
    const both = { testId: 'row', role: 'button', name: '查 B', textExact: true };
    expect(await read(child, both)).toEqual(complete('记录 B'));
    expect(await current()).toContainEqual(main);
    expect(await read(child, { xpath: '//*[@id="a"]' })).toEqual(complete('记录 A'));
    expect(await read(child, { text: '记录 B', textExact: true })).toEqual(complete('记录 B'));
    for (const locator of [
      {}, null, 7, { css: ' ' }, { css: 1 }, { textExact: true }, { unsupported: 'b' }, { ...both, extra: true },
      { css: '[' }, { css: '#missing' }, { testId: 'row' }, { xpath: '//button[@data-testid="row"]' },
      { ...both, css: '#a' }, { ...both, xpath: '//*[@id="a"]' }, { ...both, text: '记录 A' },
      { ...both, text: '记录' }, { ...both, textExact: 'true' }, { ...both, role: 'link' },
    ]) await refuse({ targetId: child, locator });
    for (const targetId of [undefined, null, 1, '', '  ', 'missing']) await refuse({ targetId });
    await refuse({ targetId: child, unknown: 'a' });
    expect(await current()).toContainEqual(main);
    expect(await read(child, both)).toEqual(complete('记录 B'));
    expect(events).toEqual([]);
  }, 30_000);

  it.each(['📦', 'e'])('第 4000 码点为 %s，读取屏外区域不改焦点、选区、滚动或草稿', async last => {
    const { page } = session;
    const prefix = '甲'.repeat(3999) + last;
    await page.locator('body').evaluate((body, content) => {
      body.innerHTML = '<div contenteditable="true" id="draft">原始草稿</div><div style="height:1000px"></div><div id="long"></div>';
      document.getElementById('long')!.textContent = content;
      const draft = document.getElementById('draft')!;
      draft.focus();
      getSelection()!.setBaseAndExtent(draft.firstChild!, 1, draft.firstChild!, 3);
    }, prefix);
    const state = () => page.evaluate(() => ({
      active: document.activeElement?.id, selection: getSelection()?.toString(), y: scrollY,
      draft: document.getElementById('draft')?.textContent,
    }));
    const before = await state();
    expect(before).toEqual({ active: 'draft', selection: '始草', y: 0, draft: '原始草稿' });
    events.length = 0;
    const locator = { css: '#long' };
    expect(await read(host, locator)).toEqual(complete(prefix));
    await page.locator('#long').evaluate(el => el.append('\u0301'));
    expect(await read(host, locator)).toEqual({ text: prefix, truncated: true });
    expect(await read(host)).toEqual({ text: prefix, truncated: true });
    expect(await state()).toEqual(before);
    expect(events).toEqual([]);
  });

  it('子页同名同址重建后，旧标识不能再读，新标识只读当前记录', async () => {
    const { page } = session;
    expect(await read(child, status)).toEqual(complete('子订单待提交'));
    await page.locator('iframe').evaluate(el => el.replaceWith(el.cloneNode(true)));
    await page.frameLocator('iframe').locator('#receipt').evaluate(el => { el.textContent = '重建订单'; });
    await refuse({ targetId: child, locator: status });
    const replacement = (await call<Target[]>('app.list_targets')).find(t => t.type === 'webview')!.id;
    expect(replacement).not.toBe(child);
    expect(await read(replacement, status)).toEqual(complete('重建订单'));
    await refuse({ targetId: child });
    expect(events).toEqual([]);
  });
});
