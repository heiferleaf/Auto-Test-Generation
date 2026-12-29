import type { Frame, Page } from 'playwright';
import { highlightPaintSource } from '../recorder/inject';
import type { Locator } from '../types/step';
import type { GuestScreenshotDocument } from './webview-session';

export type ActionSubject = {
  originalGuest?: GuestScreenshotDocument;
  release: () => Promise<void>;
  verifySubject: (target: object, action?: string) => Promise<void>;
};

/** Both Playwright and guest CDP hold the original node in the screenshot's remote object.
 * A native selection executes synchronously in the same renderer turn as the final comparison. */
export function bindActionSubject(
  target: object, locator: Locator, evaluate: (expression: string, use: 'subject' | 'action') => Promise<unknown>,
  release: () => Promise<void>, editing: boolean,
): ActionSubject {
  const matches = highlightPaintSource(locator, 'check', editing);
  return {
    release,
    async verifySubject(current, action) {
      if (current !== target) throw new Error('预拍后操作界面已变化，未执行操作');
      await evaluate(`evidence => {
        if (!(${matches})(evidence)) throw new Error('预拍后操作对象已变化，未执行操作');
        ${action ? 'return (' + action + ');' : ''}
      }`, action ? 'action' : 'subject');
    },
  };
}

/** A plain JSHandle stays in its original realm. A Page, Frame or URL alone
 * can identify several successive documents during a single screenshot. */
export async function pinScreenshotDocument(surface: Page | Frame) {
  const world = await surface.evaluateHandle(() => ({ doc: document, root: document.documentElement }));
  const evaluate = <T>(source: string, bindSubject = false) => world.evaluate((owner, { code, bind }) => {
    if (owner.doc !== document || owner.root !== owner.doc.documentElement) throw new Error('截图文档已变化');
    const result = (0, eval)(code);
    return (bind ? result(owner) : result) as T;
  }, { code: source, bind: bindSubject });
  const verify = async () => {
    try {
      if (await world.evaluate(({ doc, root }) => doc === document && root === doc.documentElement)) return;
    } catch (cause) {
      throw new Error('截图文档已失效，请重新观察', { cause });
    }
    throw new Error('截图文档已变化，请重新观察');
  };
  return { world, evaluate, verify, release: () => world.dispose().catch(() => undefined) };
}
