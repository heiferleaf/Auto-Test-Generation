import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import { useOrderSession } from './independent-order-session';

export const surfaces = ['主页面', '同源子页', '独立内嵌页'] as const;
export type Surface = typeof surfaces[number];

export function useScopedClickSession(executablePath: string) {
  const fixture = fileURLToPath(new URL('../fixtures/scoped-click/main.cjs', import.meta.url));
  const session = useOrderSession({ executablePath, fixture });
  const { call } = session;

  function inspect(surface: Surface, source: string) {
    if (surface === '主页面') return session.page.evaluate(source);
    if (surface === '同源子页') return session.page.frame({ name: 'orders' })!.evaluate(source);
    return session.page.locator('webview').evaluate((el, code) =>
      (el as HTMLElement & { executeJavaScript(source: string): Promise<unknown> }).executeJavaScript(code), source);
  }

  async function mount() {
    const { page } = session;
    await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await page.evaluate(async () => {
      const frame = document.createElement('iframe');
      frame.name = 'orders';
      frame.style.cssText = 'display:block;width:740px;height:160px;border:0';
      frame.srcdoc = '<!doctype html><title>订单子页</title><main></main>';
      const ready = new Promise<void>(resolve => frame.onload = () => resolve());
      document.querySelector('webview')!.before(frame);
      await ready;
      if (!frame.contentDocument?.querySelector('main')) throw new Error('缺少同源订单页');
    });
    const targets = await call<Array<{ id: string; type: string; title: string }>>('app.list_targets');
    const id = (type: string, title: string) => {
      const matches = targets.filter(t => t.type === type && t.title === title);
      expect(matches).toHaveLength(1);
      return matches[0].id;
    };
    return { 主页面: id('page', 'Scoped ledger'), 同源子页: id('webview', '订单子页'), 独立内嵌页: id('webview', 'Scoped guest ledger') };
  }

  return { session, call, inspect, mount };
}
