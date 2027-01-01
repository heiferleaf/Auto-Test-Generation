import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { launchContractBrowser } from './helpers/independent-ui-browser';
import { browserExport, browserImport } from './helpers/independent-ui-contract';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON ?? '';
const fixture = fileURLToPath(new URL('./helpers/independent-order-main.cjs', import.meta.url));
const click = (id: string): Step => ({ id, type: 'click', source: 'agent', locator: { css: '#' + id } });
const text = (value: string, css?: string) => ({
  kind: 'textContains' as const, value, ...(css && { locator: { css } }),
});

describe.runIf(!!executablePath || !!process.env.INDEPENDENT_CHROME_EXE)('UC-08B 工作台手填检查并回放订单', () => {
  const session = useOrderSession({ executablePath, fixture });

  async function openStudio(steps: Step[]) {
    if (process.env.INDEPENDENT_CHROME_EXE && !process.env.ATG_CHROME_PATH) {
      vi.stubEnv('ATG_CHROME_PATH', process.env.INDEPENDENT_CHROME_EXE);
      onTestFinished(() => { vi.unstubAllEnvs(); });
    }
    const browser = await launchContractBrowser();
    onTestFinished(() => browser.close());
    const ui = await browser.newPage({ viewport: { width: 1600, height: 1400 }, reducedMotion: 'reduce' });
    ui.setDefaultTimeout(6000);
    const action = (name: string) => ui.locator(`[data-action="${name}"]`).click();
    const field = (name: string) => ui.locator(`[data-edit-field="${name}"]`);
    const card = (id: string) => ui.locator(`[data-cfg-node="${id}"]`);
    const exported = async (): Promise<Step[]> => (await browserExport(ui) as Script).steps;
    async function edit(id: string) {
      await card(id).click();
      await action('edit');
    }
    async function save() {
      await action('save-edit');
      await ui.keyboard.press('Escape');
    }
    async function scope(prefix: 'assertion' | 'condition', css: string) {
      const input = field(prefix + '.locator.css');
      for (const panel of await input.locator('xpath=ancestor::details[not(@open)]').all()) {
        await panel.locator(':scope > summary').click();
      }
      await input.fill(css);
    }
    async function insertAfter(id: string, type: 'waitUntil' | 'assert') {
      await card(id).click();
      await action('insert');
      await ui.locator(`[data-insert-type="${type}"]`).click();
      await field('assertion.kind').selectOption('textContains');
    }
    async function run(id: string, status: 'pass' | 'fail') {
      await action('run-all');
      await ui.locator(`[data-cfg-node="${id}"][data-cfg-status="${status}"]`).waitFor({ timeout: 15_000 });
      await ui.locator('[data-action="run-all"]:enabled').waitFor();
    }
    await ui.goto(session.workbenchUrl);
    await ui.locator('[data-conn-status]').filter({ hasText: '已连接' }).waitFor();
    await browserImport(ui, { schema: 'electron-auto-test/step/v2', app: { name: '订单台' }, steps });
    return { action, card, field, edit, save, scope, insertAfter, exported, run };
  }

  it('零超时只核对当前文字，等待和断言可独立切换整页范围，恢复限定等待后凭本单回执发货', async () => {
    const target = session.page;
    await target.setContent(`<!doctype html><title>订单台</title>
      <p>历史订单：已入库，已收款</p><p id="current">待查</p>
      <button id="refresh">查询本单</button><button id="ship">发货</button><ol></ol>
      <script>{
        const current = document.querySelector('#current');
        const log = label => document.querySelector('ol').appendChild(document.createElement('li')).textContent = label;
        let queries = 0;
        document.querySelector('#refresh').onclick = () => {
          current.textContent = '查询中';
          log('查询');
          if (++queries === 3) setTimeout(() => { current.textContent = '本单已入库'; }, 2500);
        };
        document.querySelector('#ship').onclick = () => log('发货时：' + current.textContent);
      }</script>`);
    const log = () => target.locator('li:visible').allInnerTexts();
    const { edit, field, save, insertAfter, scope, exported, run, card } = await openStudio([
      { id: 'delay', type: 'wait', source: 'agent', params: { durationMs: 35 } }, click('refresh'), click('ship'),
    ]);
    await edit('delay');
    await field('params.durationMs').fill('0');
    await save();
    await insertAfter('refresh', 'waitUntil');
    await field('assertion.value').fill('已入库');
    await field('params.timeoutMs').fill('0');
    await scope('assertion', '#current');
    await save();
    const wait = (await exported())[2];
    await insertAfter(wait.id, 'assert');
    await field('assertion.value').fill('已收款');
    await scope('assertion', '#current');
    await save();
    const saved = await exported();
    expect(saved).toMatchObject([
      { id: 'delay', type: 'wait', params: { durationMs: 0 } }, click('refresh'),
      { type: 'waitUntil', params: { timeoutMs: 0, assertion: text('已入库', '#current') } },
      { type: 'assert', params: { assertion: text('已收款', '#current') } }, click('ship'),
    ]);
    expect(await log()).toEqual([]);
    await run(wait.id, 'fail');
    expect(await target.locator('#current').innerText()).toBe('查询中');
    expect(await card(saved[3].id).getAttribute('data-cfg-status')).toBe('pending');
    expect(await log()).toEqual(['查询']);

    await edit(wait.id);
    expect(await field('params.timeoutMs').inputValue()).toBe('0');
    await scope('assertion', '');
    await save();
    const whole = await exported();
    expect(whole[2].params?.timeoutMs).toBe(0);
    expect(whole[2].params?.assertion).toEqual(text('已入库'));
    expect(whole[3]).toEqual(saved[3]);
    await run(saved[3].id, 'fail');
    expect(await target.locator('#current').innerText()).toBe('查询中');
    expect(await card(wait.id).getAttribute('data-cfg-status')).toBe('pass');
    expect(await card('ship').getAttribute('data-cfg-status')).toBe('pending');
    expect(await log()).toEqual(['查询', '查询']);

    await edit(wait.id);
    await field('params.timeoutMs').fill('7000');
    await scope('assertion', '#current');
    await save();
    await edit(saved[3].id);
    await scope('assertion', '');
    await save();
    const revised = await exported();
    expect(revised[2].params).toMatchObject({ timeoutMs: 7000, assertion: text('已入库', '#current') });
    expect(revised[3].params?.assertion).toEqual(text('已收款'));
    await run('ship', 'pass');
    expect(await card(wait.id).getAttribute('data-cfg-status')).toBe('pass');
    expect(await card(saved[3].id).getAttribute('data-cfg-status')).toBe('pass');
    expect(await log()).toEqual(['查询', '查询', '查询', '发货时：本单已入库']);
  }, 60_000);

  it.each([
    { state: '待复核', route: 'hold', items: 1, receipt: '已分流' },
    { state: '可放行', route: 'release', items: 2, receipt: '已分流' },
    { state: '可放行', route: 'release', items: 2, receipt: '分流失败' },
  ])('手填分支与循环条件，本单 $state，$items 件，按本单回执“$receipt”决定能否继续', async ({ state, route, items, receipt }) => {
    const target = session.page;
    const accepted = receipt === '已分流';
    await target.setContent(`<!doctype html><title>订单台</title>
      <p>历史订单：可放行，待处理，已分流</p><p id="current">${state}</p><p id="queue">待处理 ${items} 件</p>
      <button id="release">放行</button><button id="hold">挂起</button>
      <button id="handle">处理一件</button><button id="finish">归档</button>
      <output>未分流</output><ol></ol>
      <script>{
        let count = ${items};
        for (const button of document.querySelectorAll('button')) button.onclick = () => {
          document.querySelector('ol').appendChild(document.createElement('li')).textContent = button.id;
          if (button.id === 'hold' || button.id === 'release') document.querySelector('output').value = '${receipt}';
          if (button.id === 'handle') document.querySelector('#queue').textContent = --count > 0 ? '待处理 ' + count + ' 件' : '已清空';
        };
      }</script>`);
    const branch = (name: string, id: string): Step => ({
      id: name, type: 'repeat', source: 'agent', control: { kind: 'sequence', name }, children: [click(id)],
    });
    const decision: Step = {
      id: 'route-' + route + (accepted ? '' : '-rejected'), type: 'repeat', source: 'agent',
      control: { kind: 'if', condition: text('旧判断') }, expect: text('已分流', 'output'),
      children: [branch('True', 'release'), branch('False', 'hold')],
    };
    const loop: Step = {
      id: 'batch', type: 'repeat', source: 'agent', control: { kind: 'while', loopCount: 4 },
      children: [click('handle')],
    };
    const { action, card, edit, field, scope, save, exported, run } = await openStudio([decision, loop, click('finish')]);
    await edit(decision.id);
    await field('condition.value').fill('可放行');
    await scope('condition', '#current');
    await save();
    await edit(loop.id);
    await action('add-loop-condition');
    await field('condition.kind').selectOption('textContains');
    await field('condition.value').fill('待处理');
    await scope('condition', '#queue');
    await save();
    expect(await exported()).toMatchObject([
      { ...decision, control: { kind: 'if', condition: text('可放行', '#current') } },
      { ...loop, control: { kind: 'while', loopCount: 4, condition: text('待处理', '#queue') } }, click('finish'),
    ]);
    expect(await target.locator('li').count()).toBe(0);
    await run(accepted ? 'finish' : decision.id, accepted ? 'pass' : 'fail');
    expect(await card(route).getAttribute('data-cfg-status')).toBe('pass');
    const other = card(route === 'release' ? 'hold' : 'release');
    expect(await other.getAttribute('data-cfg-status')).not.toBe('pass');
    expect(await target.locator('output').innerText()).toBe(receipt);
    const expected = accepted ? [route, ...Array(items).fill('handle'), 'finish'] : [route];
    expect(await target.locator('li:visible').allInnerTexts()).toEqual(expected);
    expect(await target.locator('#queue').innerText()).toBe(accepted ? '已清空' : `待处理 ${items} 件`);
    if (!accepted) {
      for (const id of ['handle', 'finish']) expect(await card(id).getAttribute('data-cfg-status')).toBe('pending');
    }
  }, 40_000);
});
