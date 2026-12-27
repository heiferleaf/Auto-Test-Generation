import { fileURLToPath } from 'node:url';
import type { ConsoleMessage, Route } from 'playwright';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const layouts = ['开放 Shadow DOM', '无名可聚焦 span'] as const;
const cases = [
  ...layouts.flatMap(layout => ['改变原命令', '出现独立按钮'].map(change => ({ layout, change }))),
  { layout: '重叠文案', change: '只交换透明度' },
];
type Control = { testId?: string; visible: boolean; enabled: boolean };

describe.runIf(!!executablePath && process.env.GENERIC_OBSERVATION_LIVE === '1')('实际按下前的命令与可用性', () => {
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call } = session;
  const events: string[] = [];
  const cleanup: Array<() => void | Promise<void>> = [];
  beforeEach(() => {
    const { page } = session;
    page.setDefaultTimeout(5000);
    // 一个收尾断言失败也要释放本例的全部句柄、路由和监听器，再向 Vitest 报告原始失败。
    onTestFinished(async () => {
      const failures: unknown[] = [];
      for (const release of cleanup.splice(0).reverse()) {
        try { await release(); }
        catch (error) { failures.push(error); }
      }
      if (failures.length === 1) throw failures[0];
      if (failures.length) throw new AggregateError(failures, '命令身份测试收尾失败');
    });
    const log = (message: ConsoleMessage) => {
      if (message.text().startsWith('command:')) events.push(message.text().slice(8));
    };
    page.on('console', log);
    cleanup.push(() => { page.off('console', log); });
  });

  async function mount(mode: typeof cases[number] | '上级组件' | '操作卡片' | '禁用字段组' | 'inert 区域') {
    const { page } = session;
    await page.mouse.move(610, 330);
    const start = events.length;
    await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(
      '<!doctype html><title>维修队列</title><main></main><output>尚未处理</output>',
    ));
    const point = await page.evaluate(mode => {
      const main = document.querySelector('main')!;
      const status = document.querySelector('output')!;
      let command = '打开';
      if (typeof mode === 'object') {
        main.innerHTML = `<div data-testid="order" tabindex="0" role="button" title="工单 A17" aria-label="工单 A17"
          style="position:relative;width:310px;height:60px;line-height:60px;border:1px solid"> </div>`;
        const card = main.querySelector('div')!;
        const root = mode.layout === '开放 Shadow DOM' ? card.attachShadow({ mode: 'open' }) : card;
        const caption = document.createElement('span');
        if (mode.layout === '无名可聚焦 span') caption.tabIndex = 0;
        caption.textContent = '打开 A17';
        root.append(caption);
        const alternative = document.createElement('span');
        if (mode.change === '只交换透明度') {
          // 同一处两条文案一直存在，鼠标命中区域和 DOM 文本不变。
          caption.style.cssText = 'position:absolute;left:8px;top:0;pointer-events:none;opacity:1';
          alternative.style.cssText = caption.style.cssText;
          alternative.style.opacity = '0';
          alternative.textContent = '删除 A17';
          root.append(alternative);
        }
        card.addEventListener('pointerenter', event => {
          console.info('command:hover ' + event.isTrusted);
          if (mode.change === '只交换透明度') {
            command = '删除';
            caption.style.opacity = '0';
            alternative.style.opacity = '1';
          } else if (mode.change === '改变原命令') {
            command = '删除';
            caption.textContent = '删除 A17';
          } else {
            const remove = document.createElement('button');
            remove.textContent = '删除 A17';
            remove.style.cssText = 'position:absolute;right:6px;top:8px;width:96px;height:44px';
            root.append(remove);
          }
        }, { once: true });
      } else {
        main.innerHTML = `<order-panel><fieldset><legend><button data-testid="help">查看说明</button></legend>
          <section><fieldset><button data-testid="order">打开 A17</button></fieldset></section>
        </fieldset></order-panel>`;
        if (mode === '禁用字段组') main.querySelector('fieldset')!.disabled = true;
        if (mode === 'inert 区域') main.querySelector('section')!.inert = true;
        if (mode === '上级组件' || mode === '操作卡片') {
          if (mode === '操作卡片') {
            const card = document.createElement('order-card');
            card.tabIndex = 0;
            card.setAttribute('aria-label', '打开 A17');
            card.setAttribute('data-testid', 'order');
            card.textContent = '打开 A17';
            main.querySelector('[data-testid="order"]')!.replaceWith(card);
          }
          class Panel extends HTMLElement {}
          Object.defineProperty(Panel.prototype, 'hasAttribute', {
            get() { console.info('command:读取应用访问器'); throw new Error('组件尚未就绪'); },
          });
          customElements.define(mode === '操作卡片' ? 'order-card' : 'order-panel', Panel);
        }
      }
      const item = main.querySelector<HTMLElement>('[data-testid="order"]')!;
      for (const type of ['pointerdown', 'click']) {
        document.addEventListener(type, event => {
          const path = event.composedPath();
          const button = path.find(entry => entry instanceof HTMLButtonElement);
          const action = button && button !== item ? button.textContent : path.includes(item) ? command + ' A17' : null;
          if (!action) return;
          console.info('command:' + type + ' ' + action + ' ' + event.isTrusted);
          if (type === 'click') status.value = '已' + action;
        }, true);
      }
      const rect = item.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }, mode);
    return {
      press: () => page.mouse.click(point.x, point.y),
      history: () => events.slice(start),
      status: () => page.evaluate(() => document.querySelector('output')!.innerText),
    };
  }

  async function queueTarget() {
    const targets = await call<{ id: string; title: string }[]>('app.list_targets');
    const pages = targets.filter(t => t.title === '维修队列');
    expect(pages).toHaveLength(1);
    return pages[0].id;
  }

  async function observe() {
    const target = await queueTarget();
    const snapshot = () => call<Control[]>('page.snapshot', { targetId: target });
    const controls = await snapshot();
    const matches = controls.filter(n => n.visible && n.testId === 'order');
    expect(matches, JSON.stringify(controls)).toHaveLength(1);
    const script: Script = {
      schema: 'electron-auto-test/step/v2', app: { name: '维修队列' },
      steps: [{ id: 'open', type: 'click', source: 'agent', target, locator: { testId: matches[0].testId } }],
    };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const execute = () => call<{ error?: string }>('actions.execute_steps', { script, includeProgress: true });
    const read = () => call<{ text: string }>('page.read_text', { targetId: target });
    return { controls, item: matches[0], snapshot, execute, read };
  }

  const opened = ['pointerdown 打开 A17 true', 'click 打开 A17 true'];
  async function checkEffectsAroundRead(
    view: Awaited<ReturnType<typeof mount>>, agent: Awaited<ReturnType<typeof observe>>,
    expected: string, history: string[],
  ) {
    const check = async () => {
      expect(await view.status()).toBe(expected);
      expect(view.history()).toEqual(history);
    };
    await check();
    expect((await agent.read()).text).toContain(expected);
    await check();
  }
  const rejected = { ok: false, failedStepId: 'open', progress: { open: 'fail' }, error: expect.stringMatching(/\S/) };
  const commandChanged = /(?:定位|元素|对象|按钮|控件|文字|文案|命令|指令|操作|动作|含义|身份|名称|语义|目标|接收方).{0,24}(?:变化|改变|变更|已变|更改|改名|被替换|不再匹配|不匹配|不一致|冲突)|(?:locator|target|element|command|action|identity|label).{0,24}(?:changed|replaced|mismatch)/i;
  const internalFailure = /超时|内部(?:错误|异常)|timeout|timed? out|(?:Type|Syntax|Reference|Range|Eval|Internal)Error|not a function|is not defined|cannot read properties/i;
  function checkFormFailure(reason: string) {
    const negated = /(?:并?未|没有|并无|无|不曾)(?:发生|出现|任何|明显|实际|被){0,3}(?:变化|改变|变更|更改|切换|替换)|\b(?:unchanged|not changed|did not change)\b/i;
    const positive = reason.split(/[，,。；;\n]/).filter(clause => !negated.test(clause)).join('\n');
    const formChanged = /(?:表单|提交|校验|验证|编码).{0,20}(?:变化|改变|变更|不一致)|表单(?:身份|归属|关联)?(?:已|被|发生)?(?:切换|替换|不匹配|冲突)|(?:改投|切换到|切换至)(?:另一(?:个|张)?|其他)表单|(?:form(?:[ _-](?:owner|identity))?|submitter)(?: (?:has|was))?[ _-](?:changed|switched|replaced|mismatch)/i;
    const submissionChanged = /(?:提交(?:地址|路径|URL|类型|窗口)|接收窗口|关联控件类型)(?:已变|已更改|已切换|发生切换|不一致|改变|变化)/i;
    expect.soft(commandChanged.test(positive) || formChanged.test(positive) || submissionChanged.test(positive), reason).toBe(true);
    expect.soft(reason).not.toMatch(internalFailure);
  }
  it.each(cases)('$layout 悬停后$change，按主体实际命令决定是否按下', async sample => {
    const { page } = session;
    const changed = sample.change !== '出现独立按钮';
    // 在无持久化的样例里先验证点击到底会执行什么。两条路径的目标、标题和位置完全相同。
    const direct = await mount(sample);
    await direct.press();
    expect(await direct.status()).toBe(changed ? '已删除 A17' : '已打开 A17');
    expect(direct.history()).toEqual(['hover true', ...(changed ? ['pointerdown 删除 A17 true', 'click 删除 A17 true'] : opened)]);

    const view = await mount(sample);
    const card = page.getByTestId('order');
    const captions = card.locator('span');
    // Playwright 的 isVisible() 不排除 opacity:0，单独核对实际绘制的那一行。
    async function checkCaption(expected: string) {
      const labels = await captions.evaluateAll(nodes => nodes.map(node => ({
        text: node.textContent, opacity: getComputedStyle(node).opacity,
        painted: node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }),
      })));
      if (sample.change === '只交换透明度') {
        expect(labels.map(label => label.text)).toEqual(['打开 A17', '删除 A17']);
        expect(labels.map(label => label.opacity)).toEqual(expected === '打开 A17' ? ['1', '0'] : ['0', '1']);
      } else expect(labels).toHaveLength(1);
      expect(labels.filter(label => label.painted).map(label => label.text)).toEqual([expected]);
    }
    const box = await card.boundingBox();
    expect(box).not.toBeNull();
    await checkCaption('打开 A17');
    const agent = await observe();
    expect(agent.item.enabled).toBe(true);
    expect((await agent.read()).text).toContain('尚未处理');
    expect(view.history()).toEqual([]);
    const result = await agent.execute();
    expect.soft(result, JSON.stringify(result)).toMatchObject(changed ? rejected : { ok: true, progress: { open: 'pass' } });
    if (changed) {
      expect.soft(result.error ?? '').toMatch(commandChanged);
      expect.soft(result.error ?? '').not.toMatch(internalFailure);
    }
    expect(await card.getAttribute('title')).toBe('工单 A17');
    expect(await card.boundingBox()).toEqual(box);
    await checkCaption(changed ? '删除 A17' : '打开 A17');
    expect(await card.locator('button:visible').allInnerTexts()).toEqual(changed ? [] : ['删除 A17']);
    const expected = changed ? '尚未处理' : '已打开 A17';
    await checkEffectsAroundRead(view, agent, expected, changed ? ['hover true'] : ['hover true', ...opened]);
  }, 30_000);

  async function routeForm(scenario: string, html: string, trackReceiver = false) {
    const { page } = session;
    const url = 'https://orders.test/';
    const edit = url + 'edit?case=' + encodeURIComponent(scenario);
    const directUrl = edit + '&source=user';
    const agentUrl = edit + '&source=mcp';
    const requests: { source: string; method: string; url: string; mime: string; fields: unknown; receiver?: string }[] = [];
    let opening: string | undefined;
    // 只豁免本轮主动打开的页面和帧后确认。错误方法、路径乃至跨站误投也全部截获，绝不外发。
    const respond = async (route: Route) => {
      const request = route.request();
      if (request.method() === 'GET' && request.resourceType() === 'fetch' && request.url() === url + 'after-frame') {
        return route.fulfill({ status: 204 });
      }
      if (request.method() !== 'GET' || !request.isNavigationRequest() || request.url() !== opening) {
        const type = request.headers()['content-type'] ?? '';
        const body = request.postData() ?? '';
        const entry: typeof requests[number] = {
          source: request.headers().referer, method: request.method(), url: request.url(),
          mime: type.split(';')[0], fields: body,
            ...(trackReceiver && { receiver: request.frame().name() }),
        };
        requests.push(entry);
        try {
          const fields = await new Response(body, { headers: { 'content-type': type } }).formData();
          entry.fields = Array.from(fields.entries());
        } catch { /* 非法正文保留原文，不能与期望的有序字段对相等。 */ }
        return route.fulfill({ status: 204 });
      }
      opening = undefined;
      return route.fulfill({ contentType: 'text/html;charset=utf-8', body: html });
    };
    await page.route('**/*', respond);
    let finalHistory: typeof requests | undefined;
    cleanup.push(() => page.unroute('**/*', respond));
    cleanup.push(() => { if (finalHistory) expect(requests).toEqual(finalHistory); });

    // 本夹具同步提交。观察有界，越过下一帧及其回调并收到同一路由确认，再核对状态、事件和请求。
    async function afterSubmitFrame() {
      await page.evaluate(async () => {
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
        const response = await fetch('/after-frame', { cache: 'no-store', signal: AbortSignal.timeout(3000) });
        if (response.status !== 204) throw new Error('未收到测试路由的帧后确认');
      });
    }

    async function openPage(source: string) {
      await page.mouse.move(610, 330);
      const start = events.length;
      opening = source;
      await page.goto(source);
      return start;
    }
    const verifyOnClose = (expected: typeof requests) => { finalHistory = expected; };
    return { url, directUrl, agentUrl, requests, openPage, afterSubmitFrame, verifyOnClose };
  }

  const formCases = [
    ...['保持原样', 'button.formNoValidate', 'form.noValidate', 'button.formEnctype', 'form.enctype']
      .map(change => ({ change, hit: '直接按钮' })),
    ...['保持原样', 'button.form', 'button.formNoValidate', 'button.formEnctype']
      .map(change => ({ change, hit: '外置按钮内的 onclick 文案' })),
  ];
  it.each(formCases)(
    '提交配置悬停后$change，$hit 按有效表单、校验及编码决定能否按下', async ({ change, hit }) => {
      const { page } = session;
      const changed = change !== '保持原样';
      const external = hit !== '直接按钮';
      const switchForm = change === 'button.form';
      const skip = /novalidate/i.test(change);
      const missing = skip || (!external && !changed);
      const encoding = /enctype/i.test(change);
      // 两张表单使用同一地址和方法。仅改变 form 归属就会发送另一张工单。
      const submit = external
        ? `</form><button type="submit" form="f"><span data-testid="order" style="display:block;padding:8px"
            onclick="document.querySelector('aside').append('核对 A17|')">提交 A17</span></button>
            <form id="g" method="post" action="/save"><input type="hidden" name="order" value="B88"></form>`
        : '<button type="submit" data-testid="order">提交 A17</button></form>';
      const html =
        '<!doctype html><title>维修队列</title><link rel="icon" href="data:,"><form id="f" method="post" action="/save">' +
        '<label>处理意见<input name="note" required></label><input type="hidden" name="order" value="A17">' +
        submit + '<output>尚未处理</output><aside></aside>';
      const { url, directUrl, agentUrl, requests, openPage, afterSubmitFrame, verifyOnClose } = await routeForm(hit + change, html);

      async function formView(source: string) {
        const start = await openPage(source);
        await page.evaluate(({ change, missing }) => {
          const form = document.forms[0];
          const button = document.querySelector('button')!;
          const item = document.querySelector('[data-testid="order"]')!;
          const note = form.querySelector('input')!;
          const status = document.querySelector('output')!;
          if (!missing) note.value = '现场复核';
          button.addEventListener('pointerenter', event => {
            if (change === 'button.form') button.setAttribute('form', 'g');
            if (change === 'button.formNoValidate') button.formNoValidate = true;
            if (change === 'form.noValidate') form.noValidate = true;
            if (change === 'button.formEnctype') button.formEnctype = 'multipart/form-data';
            if (change === 'form.enctype') form.enctype = 'multipart/form-data';
            console.info('command:hover ' + event.isTrusted);
          }, { once: true });
          for (const type of ['pointerdown', 'click']) document.addEventListener(type, event => {
            console.info('command:' + type + ' ' + (event.target === item ? '提交 A17' : '其他控件') + ' ' + event.isTrusted);
          }, true);
          note.addEventListener('invalid', event => {
            event.preventDefault(); // 不弹出系统提示，保留浏览器阻止提交的行为。
            status.value = '请填写处理意见';
            console.info('command:invalid');
          });
          document.addEventListener('submit', event => {
            status.value = '已发起提交';
            console.info('command:' + (event.submitter === button ? 'submit ' + (event.target as HTMLFormElement).id : '其他提交'));
          });
        }, { change, missing });
        const item = page.getByTestId('order');
        const box = await item.boundingBox();
        if (!box) throw new Error('提交按钮不可见');
        const config = () => page.evaluate(() => {
          const button = document.querySelector('button')!;
          const form = button.form!;
          return {
            owner: form.id,
            skipValidation: form.noValidate || button.formNoValidate,
            mime: button.hasAttribute('formenctype') ? button.formEnctype : form.enctype,
            missing: form.querySelector('input')!.validity.valueMissing,
          };
        });
        expect(await config()).toEqual({ owner: 'f', skipValidation: false, mime: 'application/x-www-form-urlencoded', missing });
        expect(await page.locator('aside').textContent()).toBe('');
        return {
          item, box, config, history: () => events.slice(start),
          press: () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2),
          status: () => page.locator('output').innerText(),
          checks: () => page.locator('aside').textContent(),
        };
      }

      const clicked = ['hover true', 'pointerdown 提交 A17 true', 'click 提交 A17 true'];
      const owner = switchForm ? 'g' : 'f';
      const submits = !missing || skip;
      const mime = encoding ? 'multipart/form-data' : 'application/x-www-form-urlencoded';
      const expectedStatus = submits ? '已发起提交' : '请填写处理意见';
      const expectedEvents = [...clicked, submits ? 'submit ' + owner : 'invalid'];
      const expectedPosts = (source: string) => submits ? [{
        source, method: 'POST', url: url + 'save', mime,
        fields: switchForm ? [['order', 'B88']] : [['note', missing ? '' : '现场复核'], ['order', 'A17']],
      }] : [];
      const directHistory = expectedPosts(directUrl);
      const direct = await formView(directUrl);
      await direct.press();
      await afterSubmitFrame();
      expect(await direct.status()).toBe(expectedStatus);
      expect(await direct.checks()).toBe(external ? '核对 A17|' : '');
      expect(direct.history()).toEqual(expectedEvents);
      await vi.waitFor(() => expect(requests).toEqual(directHistory));

      const view = await formView(agentUrl);
      const agent = await observe();
      expect(agent.item.enabled).toBe(true);
      expect((await agent.read()).text).toContain('尚未处理');
      expect(view.history()).toEqual([]);
      expect(requests).toEqual(directHistory);
      const result = await agent.execute();
      await afterSubmitFrame();
      expect.soft(result, JSON.stringify(result)).toMatchObject(changed ? rejected : { ok: true, progress: { open: 'pass' } });
      if (changed) checkFormFailure(result.error ?? '');
      const expected = changed ? '尚未处理' : expectedStatus;
      const finalHistory = [...directHistory, ...(changed ? [] : expectedPosts(agentUrl))];
      verifyOnClose(finalHistory);
      const checkEffects = async () => {
        expect(await view.item.innerText()).toBe('提交 A17');
        expect(await view.item.boundingBox()).toEqual(view.box);
        expect(await view.config()).toEqual({ owner, skipValidation: skip, mime, missing });
        expect.soft(await view.status()).toBe(expected);
        expect.soft(await view.checks()).toBe(external && !changed ? '核对 A17|' : '');
        expect.soft(view.history()).toEqual(changed ? ['hover true'] : expectedEvents);
        expect(requests).toEqual(finalHistory);
      };
      // 执行本身必须产生预期效果。读取回执既不能补做操作，也不能重复提交。
      if (!changed && submits) await vi.waitFor(() => expect(requests).toEqual(finalHistory));
      await checkEffects();
      expect.soft((await agent.read()).text).toContain(expected);
      await checkEffects();
    }, 30_000,
  );

  // label 的默认激活会再派发一个 click 给提交控件；只有直接命中的元素收到 pointerdown。
  async function submitFixture(mode: 'label' | 'button' | 'span' | 'formaction' | 'image' | 'base-target', changed: boolean, count = 1) {
    const { page } = session;
    const windows = mode === 'base-target';
    const hit = mode === 'image' ? 'label' : mode === 'formaction' || windows ? 'button' : mode;
    const type = mode === 'image' && !changed ? 'image' : 'submit';
    const formTarget = windows && !changed ? 'inbox-a' : null;
    // 覆盖时都从 /A/ 切到 /B/。一例只有按钮请求地址变，另一例只有未生效的表单地址变。
    const override = mode === 'formaction' ? (changed ? 'dispatch' : '../dispatch') : null;
    const action = override && changed ? '/fallback' : 'save';
    const label = hit === 'span'
      ? `<label for="send"><span data-testid="order" style="display:inline-block;padding:10px"
          onclick="document.querySelector('aside').append('核对 A17|')">提交工单</span></label>`
      : '<label for="send" data-testid="order" style="display:inline-block;padding:10px">提交工单</label>';
    const control = hit === 'button'
      ? '<button id="send" type="submit" form="a" name="task" value="提交工单" data-testid="order"' +
        (override ? ' formaction="' + override + '"' : '') + '>提交工单</button>'
      : label + '<input id="send" type="' + type + '" form="a" name="task" value="提交工单"' +
        (mode === 'image' ? ' alt="提交工单" style="width:100px;height:30px;vertical-align:top"' : '') + '>';
    // 已有的同源命名子页接收原生导航，不创建独立窗口。两边返回的都是本地 204。
    const receivers = windows ? '<iframe hidden name="inbox-a" srcdoc="A"></iframe><iframe hidden name="inbox-b" srcdoc="B"></iframe>' : '';
    const traffic = await routeForm(mode + changed + count, `<!doctype html><title>维修队列</title>
      <link rel="icon" href="data:,"><base href="/A/start"${windows ? ' target="inbox-a"' : ''}>
      <form id="a" method="post" action="${action}"${formTarget ? ' target="inbox-a"' : ''}><input type="hidden" name="order" value="A17"></form>
      <form id="b" method="post" action="save"><input type="hidden" name="order" value="B88"></form>
      ${control}<aside></aside><output>尚未处理</output>${receivers}`, windows);
    const owner = mode === 'label' && changed ? 'b' : 'a';
    const order = owner === 'b' ? 'B88' : 'A17';
    const directory = hit === 'button' && !windows && (changed || override) ? 'B' : 'A';
    const formUrl = (dir: string) => traffic.url + (action === '/fallback' ? 'fallback' : dir + '/save');
    const target = override ? traffic.url + (changed ? 'B/dispatch' : 'dispatch') : formUrl(directory);
    const post = (source: string) => ({
      source, method: 'POST', url: target, mime: 'application/x-www-form-urlencoded',
      ...(windows && { receiver: changed ? 'inbox-b' : 'inbox-a' }),
      fields: mode === 'image'
        ? [['order', order], ['task.x', expect.stringMatching(/^-?\d+$/)], ['task.y', expect.stringMatching(/^-?\d+$/)]]
        : [['order', order], ['task', '提交工单']],
    });

    async function open(source: string) {
      const start = await traffic.openPage(source);
      if (windows) expect(page.frames().map(frame => frame.name())).toEqual(expect.arrayContaining(['inbox-a', 'inbox-b']));
      const nodes = await page.evaluateHandle(({ mode, hit, changed, directory }) => {
        const item = document.querySelector<HTMLElement>('[data-testid="order"]')!;
        const submitter = document.querySelector<HTMLInputElement | HTMLButtonElement>('#send')!;
        const base = document.querySelector('base')!;
        if (hit !== 'span') item.addEventListener('pointerenter', event => {
          if (mode === 'label' && changed) submitter.setAttribute('form', 'b');
          if (mode === 'image' && changed) submitter.setAttribute('type', 'image');
          if (mode === 'base-target') base.target = 'inbox-b';
          if (mode === 'button' || mode === 'formaction') base.href = '/' + directory + '/next';
          console.info('command:hover ' + event.isTrusted);
        }, { once: true });
        for (const type of ['pointerdown', 'click']) document.addEventListener(type, event => {
          const target = event.target === item ? hit : event.target === submitter ? 'forwarded' : 'other';
          console.info('command:' + type + ' ' + target + ' ' + event.isTrusted);
        }, true);
        document.addEventListener('submit', event => {
          if (hit === 'span') event.preventDefault();
          const form = event.target as HTMLFormElement;
          const data = new FormData(form, event.submitter ?? undefined);
          const output = document.querySelector('output')!;
          if (output.value === '尚未处理') output.value = '';
          output.value += '已提交 ' + data.get('order') + '|';
          console.info('command:submit ' + (event.submitter === submitter ? form.id : 'other') + ' ' + event.isTrusted);
        });
        return { item, submitter, base };
      }, { mode, hit, changed, directory });
      cleanup.push(() => nodes.dispose());
      const identity = () => nodes.evaluate(({ item, submitter, base }) => ({
        same: item.isConnected && submitter.isConnected && (item === submitter || item.closest('label')?.control === submitter),
        caption: item.innerText, value: submitter.value, owner: submitter.form?.id,
        type: submitter.type, baseTarget: base.getAttribute('target'), formTarget: submitter.form?.getAttribute('target'),
        buttonTarget: submitter.getAttribute('formtarget'),
        raw: submitter.form?.getAttribute('action'), formUrl: submitter.form?.action, base: base.getAttribute('href'),
        override: submitter.getAttribute('formaction'),
        destination: submitter.hasAttribute('formaction') ? submitter.formAction : submitter.form?.action,
      }));
      const initial = {
        same: true, caption: '提交工单', value: '提交工单', owner: 'a',
        type, baseTarget: windows ? 'inbox-a' : null, formTarget, buttonTarget: null,
        raw: action, formUrl: formUrl('A'), override, base: '/A/start',
        destination: override ? traffic.url + (changed ? 'A/dispatch' : 'dispatch') : formUrl('A'),
      };
      expect(await identity()).toEqual(initial);
      const item = page.getByTestId('order');
      const box = await item.boundingBox();
      if (!box) throw new Error('未找到提交工单入口');
      const press = () => page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      async function check(times: number, hovered = false) {
        expect(await identity()).toEqual(hovered ? {
          ...initial, owner, formUrl: formUrl(directory), destination: target,
          type: mode === 'image' ? 'image' : type, baseTarget: windows ? 'inbox-b' : null,
          base: hit === 'button' && !windows ? '/' + directory + '/next' : initial.base,
        } : initial);
        expect(await item.boundingBox()).toEqual(box);
        const one = ['pointerdown ' + hit + ' true', 'click ' + hit + ' true',
          ...(hit === 'button' ? [] : ['click forwarded true']), 'submit ' + owner + ' true'];
        const status = times ? ('已提交 ' + order + '|').repeat(times) : '尚未处理';
        expect.soft(await page.locator('output').innerText()).toBe(status);
        expect.soft(await page.locator('aside').textContent()).toBe(hit === 'span' ? '核对 A17|'.repeat(times) : '');
        expect.soft(events.slice(start)).toEqual([...(hovered ? ['hover true'] : []), ...Array(times).fill(one).flat()]);
        return status;
      }
      await check(0);
      return { press, check };
    }
    return { ...traffic, open, post };
  }

  it.each([
    { hit: 'label', change: '同一 input.form 改绑', changed: true },
    { hit: 'label', change: '同一 input.form 未改绑', changed: false },
    { hit: 'button', change: 'base.href 改变相对提交目标', changed: true },
    { hit: 'button', change: 'base.href 变化但相对提交目标相同', changed: false },
    { hit: 'formaction', change: '表单地址固定但按钮覆盖后的提交地址已变', changed: true },
    { hit: 'formaction', change: '表单地址变化但按钮覆盖后的提交地址相同', changed: false },
    { hit: 'image', change: '同一标签关联的 submit 变为 image', changed: true },
    { hit: 'image', change: '同一标签仍提交 image 坐标', changed: false },
    { hit: 'base-target', change: '默认接收窗口随 base.target 切换', changed: true },
    { hit: 'base-target', change: '表单显式 target 保持原接收窗口', changed: false },
  ] as const)('原生提交归属 $hit 悬停后$change，核对实际请求', async ({ hit, change, changed }) => {
    const fixture = await submitFixture(hit, changed);
    const direct = await fixture.open(fixture.directUrl);
    await direct.press();
    await fixture.afterSubmitFrame();
    await direct.check(1, true);
    const history: typeof fixture.requests = [fixture.post(fixture.directUrl)];
    await vi.waitFor(() => expect(fixture.requests).toEqual(history));
    const agentPost: typeof fixture.requests[number] = fixture.post(fixture.agentUrl);
    if (hit === 'image') {
      // 用户对照先核对字段名和整数格式，再固定实际 task.x、task.y，防止回放落点偏移。
      history[0].fields = structuredClone(fixture.requests[0].fields);
      agentPost.fields = history[0].fields;
    }

    const view = await fixture.open(fixture.agentUrl);
    const agent = await observe();
    expect(agent.item.enabled).toBe(true);
    expect((await agent.read()).text).toContain('尚未处理');
    await view.check(0);
    expect(fixture.requests).toEqual(history);
    const result = await agent.execute();
    await fixture.afterSubmitFrame();
    expect.soft(result, change + JSON.stringify(result)).toMatchObject(changed ? rejected : { ok: true, progress: { open: 'pass' } });
    if (changed) checkFormFailure(result.error ?? '');
    const all = changed ? history : [...history, agentPost];
    fixture.verifyOnClose(all);
    if (!changed) await vi.waitFor(() => expect(fixture.requests).toEqual(all));
    const check = async () => {
      const status = await view.check(changed ? 0 : 1, true);
      expect(fixture.requests).toEqual(all);
      return status;
    };
    const status = await check();
    expect.soft((await agent.read()).text).toContain(status);
    await check();
  }, 30_000);

  it.each([1, 2].flatMap(count => ['公开快照成稿', '录制原稿'].map(path => ({ count, path }))))(
    '标签转发提交 $path，实际点击 span $count 次，核对与提交各按用户次数发生', async ({ count, path }) => {
      const fixture = await submitFixture('span', false, count);
      // 这里由应用接收 submit 并取消原生跳转，整个场景都不应再发出表单请求。
      fixture.verifyOnClose([]);
      const direct = await fixture.open(fixture.directUrl);
      const target = await queueTarget();
      const recording = path === '录制原稿';
      let stopped: { events: Pick<Step, 'type' | 'target' | 'locator'>[] } | undefined;
      if (recording) await call('record.start');
      try {
        for (let n = 0; n < count; n++) await direct.press();
      } finally {
        if (recording) stopped = await call('record.stop');
      }
      await fixture.afterSubmitFrame();
      await direct.check(count);
      expect(fixture.requests).toEqual([]);
      const view = await fixture.open(recording ? fixture.directUrl : fixture.agentUrl);
      expect(await queueTarget()).toBe(target);
      const read = async () => (await call<{ text: string }>('page.read_text', { targetId: target })).text;
      expect(await read()).toContain('尚未处理');
      await view.check(0);
      if (recording) {
        if (!stopped) throw new Error('未收到本次录制的停录回执');
        const { steps } = await call<{ steps: Step[] }>('record.get_steps');
        for (const actions of [stopped.events, steps]) {
          expect.soft(actions.map(a => [a.type, a.target ?? target])).toEqual(Array.from({ length: count }, () => ['click', target]));
        }
        expect.soft(steps.map(s => s.source)).toEqual(Array(count).fill('recorded'));
        expect.soft(new Set(steps.map(s => s.id)).size).toBe(count);
        expect.soft(steps.map(s => s.locator)).toEqual(stopped.events.map(e => e.locator));
        const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: '维修队列' }, steps };
        expect(await call('script.open', { script })).toMatchObject({ opened: true });
        await view.check(0);
        expect.soft(await call('actions.execute_steps', { script, includeProgress: true })).toMatchObject({
          ok: true, progress: Object.fromEntries(steps.map(s => [s.id, 'pass'])),
        });
      } else {
        const agent = await observe();
        expect(agent.item.enabled).toBe(true);
        await view.check(0);
        for (let n = 1; n <= count; n++) {
          expect(await agent.execute()).toMatchObject({ ok: true, progress: { open: 'pass' } });
          await view.check(n);
        }
      }
      await fixture.afterSubmitFrame();
      const status = await view.check(count);
      expect(fixture.requests).toEqual([]);
      expect.soft(await read()).toContain(status);
      await view.check(count);
      expect(fixture.requests).toEqual([]);
    }, 30_000,
  );

  it.each(['上级组件', '操作卡片'] as const)('%s 覆盖 hasAttribute 时能发现并打开工单，且不读取应用访问器', async mode => {
    const direct = await mount(mode);
    await direct.press();
    expect(await direct.status()).toBe('已打开 A17');
    expect(direct.history()).toEqual(opened);
    const view = await mount(mode);
    const agent = await observe();
    expect(agent.item.enabled).toBe(true);
    expect((await agent.read()).text).toContain('尚未处理');
    expect(view.history()).toEqual([]);
    expect(await agent.execute()).toMatchObject({ ok: true });
    await checkEffectsAroundRead(view, agent, '已打开 A17', opened);
  }, 30_000);

  it.each(['禁用字段组', 'inert 区域'] as const)('%s 内的操作可见但不可用，解锁后原稿只打开一次', async mode => {
    const direct = await mount(mode);
    await direct.press();
    expect(await direct.status()).toBe('尚未处理');
    const view = await mount(mode);
    const agent = await observe();
    // 原生字段组的第一个 legend 里的帮助入口可用，不能把整个界面一律报为禁用。
    expect(agent.controls.filter(n => n.testId === 'help')).toMatchObject([{ visible: true, enabled: true }]);
    expect.soft(agent.item.enabled).toBe(false);
    expect.soft(await agent.execute()).toMatchObject(rejected);
    expect(await view.status()).toBe('尚未处理');
    expect(view.history()).toEqual([]);
    await session.page.evaluate(() => {
      document.querySelector('fieldset')!.disabled = false;
      document.querySelector('section')!.inert = false;
    });
    expect((await agent.snapshot()).filter(n => n.testId === 'order')).toMatchObject([{ visible: true, enabled: true }]);
    expect(await agent.execute()).toMatchObject({ ok: true });
    await checkEffectsAroundRead(view, agent, '已打开 A17', opened);
  }, 30_000);
});
