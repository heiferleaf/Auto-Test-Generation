import { describe, expect, it } from 'vitest';
import { SCRIPT_SCHEMA, type Script } from '../src/types/step';
import { archived, current, locator, orderStyle, outlinedOrders, useOrderSession } from './helpers/independent-order-session';
import WebSocket from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('公共 MCP 整稿点击同名订单按钮', () => {
  const session = useOrderSession();
  const { call } = session;

  // Read the picture recorded for the actual click, not a separate page.screenshot.
  async function outlinedButtons(stepId: string): Promise<string[]> {
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    try {
      const state = await rpc.call<{ script: Script }>('session.state');
      const url = state.script.shots?.[stepId];
      if (!url) return [];
      return outlinedOrders(url.split(',')[1]);
    } finally { rpc.close(); }
  }

  async function executeOrder(id: string) {
    const script: Script = { schema: SCRIPT_SCHEMA, app: { name: 'orders' }, steps: [
      { id, type: 'click', source: 'agent', locator },
    ] };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return call('actions.execute_steps', { script });
  }

  async function runOrder(id: string, html: string, hover?: 'switch' | 'duplicate' | 'self' | 'ancestor') {
    const { page } = session;
    await page.mouse.move(1, 1);
    await page.setContent(`${orderStyle}${html}<output></output><aside></aside>`);
    await page.evaluate(mode => {
      for (const button of document.querySelectorAll('button')) {
        for (const type of ['pointerdown', 'click']) button.addEventListener(type, event => {
          document.querySelector('output')!.append([button.id, event.type, event.isTrusted].join(':') + '\n');
          if (event.type === 'click') document.querySelector('aside')!.append(button.textContent ?? '');
        });
      }
      if (!mode) return;
      const live = document.getElementById('live')!;
      live.addEventListener('pointerenter', () => {
        document.body.dataset.hover = mode;
        if (mode === 'self' || mode === 'ancestor') {
          const blocked = mode === 'self' ? live : live.parentElement!;
          blocked.setAttribute('aria-disabled', 'TRUE');
          return;
        }
        document.querySelector('section')!.style.opacity = '1';
        if (mode === 'switch') live.style.opacity = '0';
      }, { once: true });
    }, hover);
    return executeOrder(id);
  }

  it.each([
    { id: 'hidden-first', html: archived + current, allowed: true },
    { id: 'visible-first', html: current + archived, allowed: true },
    { id: 'both-visible', html: archived.replace('opacity:0', 'opacity:1') + current, allowed: false },
    { id: 'hidden-only', html: archived, allowed: false },
  ])('$id 的事件、业务回执和点击配图指向同一订单', async ({ id, html, allowed }) => {
    const { page } = session;
    const result = await runOrder(id, html);
    expect.soft(await page.locator('output').textContent()).toBe(allowed ? 'live:pointerdown:true\nlive:click:true\n' : '');
    expect.soft(await page.locator('aside').textContent()).toBe(allowed ? '待支付' : '');
    expect.soft(await outlinedButtons(id)).toEqual(allowed ? ['live'] : []);
    expect(result).toMatchObject(allowed ? { ok: true } : { ok: false, failedStepId: id });
  }, 30_000);

  it.each(['switch', 'duplicate'] as const)('悬停后可见订单改变或重名时不按下 %s', async mode => {
    const id = 'hover-' + mode;
    const { page } = session;
    const result = await runOrder(id, current + archived, mode);
    expect.soft(await page.locator('body').getAttribute('data-hover')).toBe(mode);
    expect.soft(await page.locator('output').textContent()).toBe('');
    expect.soft(await page.locator('aside').textContent()).toBe('');
    expect.soft(await outlinedButtons(id)).not.toContain('old');
    expect(result).toMatchObject({ ok: false, failedStepId: id });
  }, 30_000);

  it.each(['self', 'ancestor'] as const)('悬停时 %s 设置 aria-disabled="TRUE" 后禁止按下', async mode => {
    const id = 'disable-' + mode;
    const { page } = session;
    const result = await runOrder(id, '<section role="group">' + current + '</section>', mode);
    expect(await page.locator('body').getAttribute('data-hover')).toBe(mode);
    expect(await page.locator(mode === 'self' ? 'button' : 'section').getAttribute('aria-disabled')).toBe('TRUE');
    expect.soft(await page.locator('output').textContent()).toBe('');
    expect.soft(await page.locator('aside').textContent()).toBe('');
    expect(result).toMatchObject({ ok: false, failedStepId: id });
  }, 30_000);

  it.each(['enable', 'replace'] as const)('等待禁用订单时仅允许原按钮恢复后派发一次 %s', async mode => {
    const { page } = session;
    await page.mouse.move(1, 1);
    await page.setContent(`${orderStyle}${current}<output></output><aside></aside>`);
    await page.evaluate(change => {
      const button = document.querySelector('button')!;
      button.disabled = true;
      const log = document.querySelector('output')!;
      for (const type of ['pointerdown', 'click']) document.addEventListener(type, event => {
        const recipient = event.target === button ? 'original' : 'other';
        log.append([recipient, event.type, event.isTrusted].join(':') + '\n');
        if (event.type === 'click') document.querySelector('aside')!.append(recipient);
      }, true);
      // The page starts its pending operation only after the disabled button was pictured.
      // Its completion event, independent of MCP transport startup, changes the real control.
      const observer = new MutationObserver(records => {
        if (!records.some(record => [...record.removedNodes].some(node =>
          node instanceof Element && node.hasAttribute('data-atg-highlight')))) return;
        observer.disconnect();
        if (button.matches(':disabled')) log.append('pictured-disabled\n');
        log.animate([{ color: 'gray' }, { color: 'black' }], 800).finished.then(() => {
          if (change === 'replace') {
            const replacement = button.cloneNode(true) as HTMLButtonElement;
            replacement.disabled = false;
            button.replaceWith(replacement);
          } else button.disabled = false;
          log.append(change + '\n');
          document.body.dataset.completed = change;
        });
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    }, mode);
    const id = 'pending-' + mode;
    const result = await executeOrder(id);
    expect.soft(await page.locator('body').getAttribute('data-completed')).toBe(mode);
    await page.waitForFunction(() => !!document.body.dataset.completed, undefined, { timeout: 4000 });
    const enabled = mode === 'enable';
    const expected = 'pictured-disabled\n' + mode + '\n' + (enabled ? 'original:pointerdown:true\noriginal:click:true\n' : '');
    expect.soft(await page.locator('output').textContent()).toBe(expected);
    expect.soft(await page.locator('aside').textContent()).toBe(enabled ? 'original' : '');
    expect(result).toMatchObject(enabled ? { ok: true } : { ok: false, failedStepId: id });
  }, 30_000);
});
