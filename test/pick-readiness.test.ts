// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

type App = Awaited<ReturnType<typeof bootAppFixture>>;
const original = { targetId: 'main', locator: { name: '原状态', css: '#old' } };
const picked = { targetId: 'nested', locator: { name: '本次状态', css: '#new' } };
const stale = { targetId: 'other', locator: { name: '迟到的状态', css: '#stale' } };
const script: Script = {
  schema: 'electron-auto-test/step/v2', app: { name: '订单' },
  steps: [{
    id: 'receipt', type: 'waitUntil', source: 'agent', target: original.targetId,
    params: { timeoutMs: 5000, assertion: { kind: 'textContains', locator: original.locator, value: '旧文案' } },
  }],
};
const button = (action: string) => document.querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
const field = (path: string) => document.querySelector<HTMLInputElement>(`[data-edit-field="${path}"]`)!;
const banner = () => document.querySelector<HTMLElement>('[data-pick-mode]');
const calls = (app: App, method: string) => app.requests.filter(request => request.method === method);
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));
// 切分提示与取消按钮，避免把「请稍候」和「取消点选」拼成操作邀请。
const invitation = /(?:^|[，。！？：；…\s])(?:(?:请|可以|现在|可)(?:直接)?|(?:请|现在|可以)?(?:到|去|在|切换到|前往|回到)(?:真实软件|靶机|目标软件)(?:中|内|里|上)?[，、\s]*)(?:点击|点选|单击)/;
const outstanding = new Set<(error?: string) => void>();

afterEach(async () => {
  for (const release of outstanding) release();
  outstanding.clear();
  await flush();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

async function begin(app: App) {
  let release!: (error?: string) => void;
  app.state.pickGate = new Promise<void | string>(resolve => { release = resolve; });
  outstanding.add(release);
  const count = calls(app, 'startPick').length;
  app.click('pick');
  await vi.waitFor(() => expect(calls(app, 'startPick')).toHaveLength(count + 1));
  return async (error?: string) => {
    release(error);
    outstanding.delete(release);
    await flush();
  };
}

async function openDraft() {
  const app = await bootAppFixture();
  await app.load(script);
  document.querySelector<HTMLElement>('[data-cfg-node="receipt"]')!.click();
  app.click('edit');
  for (const [key, value] of [['assertion.value', '待确认的新文案'], ['params.timeoutMs', '7131']]) {
    field(key).value = value;
    field(key).dispatchEvent(new Event('input', { bubbles: true }));
  }
  const reply = await begin(app);
  return { app, reply };
}

function message() {
  const element = banner()!;
  expect(element.closest('[hidden], [aria-hidden="true"]')).toBeNull();
  expect(getComputedStyle(element).display).not.toBe('none');
  expect(getComputedStyle(element).visibility).not.toBe('hidden');
  const content = element.cloneNode(true) as HTMLElement;
  content.querySelectorAll('button').forEach(button => button.remove());
  return content.textContent?.trim();
}

function preparing() {
  const text = message();
  expect(text).not.toMatch(invitation);
  expect(text).toMatch(/准备|安装|初始化|启动中/);
  expect(button('cancel-pick')?.disabled).toBe(false);
}

function ready() {
  const text = message();
  expect(text).toMatch(/真实软件|靶机|目标软件/);
  expect(text).toMatch(invitation);
  expect(button('cancel-pick')?.disabled).toBe(false);
}

function inactive() {
  expect(banner()).toBeNull();
  expect(button('cancel-pick')).toBeNull();
}

async function saveAndVerify(app: App, expected: typeof original) {
  inactive();
  expect(field('assertion.value').value).toBe('待确认的新文案');
  expect(field('params.timeoutMs').value).toBe('7131');
  expect(field('assertion.locator.css').value).toBe(expected.locator.css);
  expect(calls(app, 'playback')).toHaveLength(0);
  expect(calls(app, 'startRecording')).toHaveLength(0);
  app.click('save-edit');
  const saved = await app.runPayload();
  expect(saved.steps).toHaveLength(1);
  expect(saved.steps[0]).toMatchObject({
    id: 'receipt', type: 'waitUntil', target: expected.targetId,
    params: { timeoutMs: 7131, assertion: { kind: 'textContains', value: '待确认的新文案' } },
  });
  expect(saved.steps[0].params?.assertion?.locator).toEqual(expected.locator);
  expect(calls(app, 'playback')).toHaveLength(1);
}

describe('UC-08 工作台真实软件点选就绪时序', () => {
  it('请求发出及共享会话先进入点选态时都只提示准备，成功回执后才邀请操作', async () => {
    const { app, reply } = await openDraft();
    preparing();
    app.session({ sessionId: 'pick', revision: 1, connected: true, mode: 'picking',
      targets: [{ id: 'main', type: 'page', title: '订单' }] });
    preparing();
    await reply();
    ready();
    app.click('cancel-pick');
    inactive();
  });

  it.each(['准备中', '已就绪'])('%s 点击运行或录制均不派发，取消后保留草稿并能运行', async phase => {
    const { app, reply } = await openDraft();
    if (phase === '已就绪') { await reply(); ready(); }
    for (const action of ['run-all', 'toggle-record']) {
      button(action)!.click();
      await flush();
      expect(calls(app, 'playback')).toHaveLength(0);
      expect(calls(app, 'startRecording')).toHaveLength(0);
      expect(button('cancel-pick')?.disabled).toBe(false);
    }
    app.click('cancel-pick');
    inactive();
    if (phase === '准备中') await reply();
    app.pick(stale);
    await saveAndVerify(app, original);
    expect(calls(app, 'cancelPick')).toHaveLength(1);
  });

  it.each(['回执前', '回执后'])('%s 收到同轮首个命中，只回填一次，迟到的回执和重复事件不再激活点选', async phase => {
    const { app, reply } = await openDraft();
    if (phase === '回执后') { await reply(); ready(); }
    app.pick(picked);
    inactive();
    expect(field('assertion.locator.css').value).toBe(picked.locator.css);
    if (phase === '回执前') await reply();
    inactive();
    app.pick(stale);
    await saveAndVerify(app, picked);
    expect(calls(app, 'startPick')).toHaveLength(1);
    expect(calls(app, 'cancelPick')).toHaveLength(1);
  });

  it('安装失败给出原因，迟到的事件不写入且仍能保存原草稿', async () => {
    const { app, reply } = await openDraft();
    await reply('目标页面拒绝安装监听器');
    inactive();
    expect(document.body.textContent).toContain('目标页面拒绝安装监听器');
    expect(button('pick')?.disabled).toBe(false);
    app.pick(stale);
    await saveAndVerify(app, original);
  });

  it('等待回执时断开连接，迟到的成功和命中无效，重连后仍能保存原草稿', async () => {
    const { app, reply } = await openDraft();
    app.session({ sessionId: 'pick', revision: 1, mode: 'idle', connected: false, targets: [] });
    inactive();
    expect(button('pick')?.disabled).toBe(true);
    await reply();
    inactive();
    app.pick(stale);
    app.session({ sessionId: 'pick', revision: 2, mode: 'idle', connected: true,
      targets: [{ id: 'main', type: 'page', title: '订单' }] });
    expect(button('pick')?.disabled).toBe(false);
    await saveAndVerify(app, original);
  });

  it('准备时收到点选态再恢复空闲，迟到的成功回执和命中不能恢复提示或改写草稿', async () => {
    const { app, reply } = await openDraft();
    const session = { sessionId: 'pick', connected: true, targets: [{ id: 'main', type: 'page', title: '订单' }] };
    app.session({ ...session, revision: 1, mode: 'picking' });
    preparing();
    app.session({ ...session, revision: 2, mode: 'idle' });
    expect.soft(banner()).toBeNull();
    expect.soft(button('cancel-pick')).toBeNull();
    await reply();
    inactive();
    expect(button('pick')?.disabled).toBe(false);
    app.pick(stale);
    await saveAndVerify(app, original);
  });

  it('已就绪时共享会话自行恢复空闲，撤掉点击提示并允许原连接重新点选', async () => {
    const { app, reply } = await openDraft();
    const session = { sessionId: 'pick', connected: true, targets: [{ id: 'main', type: 'page', title: '订单' }] };
    app.session({ ...session, revision: 1, mode: 'picking' });
    await reply();
    ready();
    app.session({ ...session, revision: 2, mode: 'idle' });
    inactive();
    expect(button('pick')?.disabled).toBe(false);
    app.pick(stale);
    expect(field('assertion.locator.css').value).toBe(original.locator.css);
    const nextReply = await begin(app);
    preparing();
    app.session({ ...session, revision: 3, mode: 'picking' });
    await nextReply();
    ready();
    app.pick(picked);
    await saveAndVerify(app, picked);
  });

  it.each(['成功', '失败'])('取消后新开一轮，旧%s回执不得让新一轮提前就绪或中断', async outcome => {
    const { app, reply } = await openDraft();
    app.click('cancel-pick');
    inactive();
    const nextReply = await begin(app);
    await reply(outcome === '失败' ? '上轮启动失败' : undefined);
    preparing();
    expect(document.body.textContent).not.toContain('上轮启动失败');
    await nextReply();
    ready();
    app.pick(picked);
    await saveAndVerify(app, picked);
    expect(calls(app, 'cancelPick')).toHaveLength(2);
  });
});
