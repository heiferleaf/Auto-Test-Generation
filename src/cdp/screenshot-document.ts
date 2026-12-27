import type { Frame, Page } from 'playwright';

/** A plain JSHandle stays in its original realm. A Page, Frame or URL alone
 * can identify several successive documents during a single screenshot. */
export async function pinScreenshotDocument(surface: Page | Frame) {
  const world = await surface.evaluateHandle(() => ({ doc: document, root: document.documentElement }));
  const evaluate = <T>(source: string) => world.evaluate(({ doc, root }, code) => {
    if (doc !== document || root !== doc.documentElement) throw new Error('截图文档已变化');
    return (0, eval)(code) as T;
  }, source);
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
