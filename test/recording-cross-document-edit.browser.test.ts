import { existsSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { SCRIPT_SCHEMA, type Script, type Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const home = 'http://orders.test/edit';
const editor = `<input aria-label="订单备注" oninput="top.document.querySelector('ol').append('输入[' + this.value + ']')">`;
const saved = '输入[A]保存[A]输入[AB]';
function form(embedded: boolean) {
  return `<!doctype html><title>编辑订单</title>
    <div role="toolbar"><button>保存</button></div>
    ${embedded ? '<iframe title="订单明细" src="/detail"></iframe>' : editor}
    <ol></ol>
    <script>
      const save = document.querySelector('button')
      save.onmousedown = event => event.preventDefault()
      save.onclick = () => {
        const scope = document.querySelector('iframe')?.contentDocument ?? document
        document.querySelector('ol').append('保存[' + scope.querySelector('input').value + ']')
      }
    </script>`;
}

type Target = { id: string; type: string; isMain?: boolean };
type Action = Pick<Step, 'type' | 'target' | 'params' | 'locator'>;

describe.runIf(process.env.RECORD_STOP_LIVE === '1')('公开 MCP 录制时工具栏保存隔开两次输入', () => {
  beforeAll(() => {
    const chrome = [process.env.ATG_CHROME_PATH, process.env.INDEPENDENT_CHROME_EXE,
      'C:/Program Files/Google/Chrome/Application/chrome.exe'].find(path => path && existsSync(path));
    if (chrome) vi.stubEnv('INDEPENDENT_CHROME_EXE', chrome);
  });
  afterAll(() => { vi.unstubAllEnvs(); });
  vi.stubEnv('INDEPENDENT_ORDER_ELECTRON', '');
  const session = useOrderSession();
  vi.unstubAllEnvs();
  const { call } = session;

  async function openOrder(body: string) {
    const { page } = session;
    page.setDefaultTimeout(5000);
    const served = await page.route('http://orders.test/**', route => route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: route.request().url() === home ? body : '<title>订单明细</title>' + editor,
    }));
    onTestFinished(() => served.dispose());
    await page.goto(home);
    return page;
  }

  async function newOrder(embedded: boolean) {
    const page = await openOrder(form(embedded));
    const field = (embedded ? page.frameLocator('iframe') : page).getByLabel('订单备注');
    const receipt = page.locator('ol');
    expect(await field.inputValue()).toBe('');
    expect(await receipt.textContent()).toBe('');
    const targets = await call<Target[]>('app.list_targets');
    expect(targets).toHaveLength(embedded ? 2 : 1);
    const main = targets.find(t => t.isMain)!.id;
    const edit = embedded ? targets.find(t => t.type === 'webview')!.id : main;
    if (embedded) expect(edit).not.toBe(main);
    return { page, field, receipt, main, edit };
  }

  async function execute(steps: Step[]) {
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '编辑订单' }, steps };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const result = await call('actions.execute_steps', { script, includeProgress: true });
    expect.soft(result).toMatchObject({ ok: true, progress: Object.fromEntries(steps.map(step => [step.id, 'pass'])) });
  }

  it.each([1, 2])('外置提交按钮的 onclick 子元素实际点击 %i 次，原稿重放按原次数核对并保存', async count => {
    const page = await openOrder(`<!doctype html><title>编辑订单</title>
      <form id="f"><input type="hidden" name="order" value="A17"></form>
      <button type="submit" form="f" name="action" value="save">
        <span style="display:block;padding:10px" onclick="document.querySelector('output').append('核对 A17|')">保存订单</span>
      </button><output></output>
      <script>
        const log = document.querySelector('output')
        document.addEventListener('click', event => log.append('点击/' + event.target.localName + '/' + event.isTrusted + '|'), true)
        document.addEventListener('submit', event => {
          event.preventDefault()
          const data = new FormData(event.target, event.submitter)
          log.append('提交/' + event.target.id + '/' + data.get('order') + '/' + data.get('action') + '|')
        })
      </script>`);
    const targets = await call<Target[]>('app.list_targets');
    expect(targets).toHaveLength(1);
    const main = targets.find(t => t.isMain)!.id;
    const receipt = page.locator('output');
    const expected = '点击/span/true|核对 A17|提交/f/A17/save|'.repeat(count);
    const box = await page.locator('button[form="f"] > span').boundingBox();
    if (!box) throw new Error('订单提交文案不可见');
    expect(await receipt.textContent()).toBe('');
    let stopped: { events: Action[] };
    await call('record.start');
    try {
      // 两次独立点击之间不插入观察或等待。每次点击的原生 submit 都由同一个祖先按钮触发。
      for (let i = 0; i < count; i++) await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    } finally { stopped = await call('record.stop'); }
    expect(await receipt.textContent()).toBe(expected);
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    for (const actions of [stopped.events, steps]) {
      expect.soft(actions.map(action => [action.type, action.target ?? main]))
        .toEqual(Array.from({ length: count }, () => ['click', main]));
    }
    expect.soft(steps.map(step => step.locator)).toEqual(stopped.events.map(event => event.locator));
    expect.soft(steps.map(step => step.source)).toEqual(Array(count).fill('recorded'));
    expect.soft(new Set(steps.map(step => step.id)).size).toBe(count);
    await receipt.evaluate(output => output.replaceChildren());
    expect(await receipt.textContent()).toBe('');
    await execute(steps);
    expect.soft(await receipt.textContent()).toBe(expected);
    const { text } = await call<{ text: string }>('page.read_text', { targetId: main });
    expect(text.replace(/\s/g, '')).toContain(expected.replace(/\s/g, ''));
  }, 30_000);

  it('Agent 根据主、子页公开快照独立写稿，工具栏只保存 A，最终草稿为 AB', async () => {
    const { main, edit, field, receipt } = await newOrder(true);
    async function discover(targetId: string, role: string, name: string) {
      type Control = { role: string; name: string; visible: boolean; enabled: boolean };
      const nodes = await call<Control[]>('page.snapshot', { targetId });
      const matches = nodes.filter(n => n.visible && n.enabled && n.role === role && n.name === name);
      expect(matches, name).toHaveLength(1);
      return { role: matches[0].role, name: matches[0].name, textExact: true };
    }
    const note = await discover(edit, 'textbox', '订单备注');
    const toolbar = await discover(main, 'button', '保存');
    const read = async () => (await call<{ text: string }>('page.read_text', { targetId: main })).text;
    expect(await read()).not.toContain('保存[');
    await execute([
      { id: 'edit', type: 'fill', source: 'agent', target: edit, locator: note, params: { value: 'A' } },
      { id: 'save', type: 'click', source: 'agent', target: main, locator: toolbar },
      { id: 'revise', type: 'fill', source: 'agent', target: edit, locator: note, params: { value: 'AB' } },
    ]);
    expect.soft(await receipt.textContent()).toBe(saved);
    expect.soft(await field.inputValue()).toBe('AB');
    expect((await read()).replace(/\s/g, '')).toContain(saved);
  }, 30_000);

  it.each([
    { context: '同源子页', embedded: true, save: true },
    { context: '主页面', embedded: false, save: true },
    { context: '同源子页', embedded: true, save: false },
  ])('$context 持续编辑，期间保存=$save，原稿重放保留保存值和最终值', async ({ embedded, save }) => {
    const { page, field, receipt, main, edit } = await newOrder(embedded);
    const box = await page.getByRole('button', { name: '保存' }).boundingBox();
    if (!box) throw new Error('工具栏保存按钮不可见');
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await field.focus();
    let stopped: { events: Action[] };
    await call('record.start');
    try {
      // 预先移入，连续派发真实按键输入和按下、释放。中间不查 DOM、不等定位器稳定，也不重新聚焦。
      await page.keyboard.insertText('A');
      if (save) {
        await page.mouse.down();
        await page.mouse.up();
      }
      await page.keyboard.insertText('B');
    } finally { stopped = await call('record.stop'); }
    expect(await receipt.textContent()).toBe(save ? saved : '输入[A]输入[AB]');
    expect(await field.inputValue()).toBe('AB');
    const { steps } = await call<{ steps: Step[] }>('record.get_steps');
    const first = [edit, 'fill', 'A'];
    const last = [edit, 'fill', 'AB'];
    const allowed = save ? [[first, [main, 'click', undefined], last]] : [[last], [first, last]];
    const sequence = (actions: Action[]) => actions.map(a => [a.target ?? main, a.type, a.params?.value]);
    expect.soft(allowed, '保存切断连续输入；无保存时可以保留 A 或直接记 AB').toContainEqual(sequence(steps));
    expect.soft(sequence(stopped.events)).toEqual(sequence(steps));
    expect.soft(stopped.events.map(a => a.locator)).toEqual(steps.map(step => step.locator));
    expect.soft(steps.map(step => step.source)).toEqual(steps.map(() => 'recorded'));
    expect.soft(new Set(steps.map(step => step.id)).size).toBe(steps.length);

    // 同一文档复位，保留原目标绑定。回放只使用停录后直接取得的步骤。
    await field.evaluate(input => { (input as HTMLInputElement).value = ''; });
    await receipt.evaluate(node => node.replaceChildren());
    expect(await field.inputValue()).toBe('');
    expect(await receipt.textContent()).toBe('');
    await execute(steps);
    const unsaved = steps.length === 1 ? '输入[AB]' : '输入[A]输入[AB]';
    expect.soft(await receipt.textContent()).toBe(save ? saved : unsaved);
    expect.soft(await field.inputValue()).toBe('AB');
  }, 30_000);
});
