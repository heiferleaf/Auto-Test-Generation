import type { FrameLocator, Page } from 'playwright';
import type { Locator } from '../../src/types/step';

/** 核对这两组夹具的普通按钮。活动页面由 Playwright 识别角色和名称，历史文档仅解析原有静态标签。 */
export async function recordedButton(scope: Page | FrameLocator, locator?: Locator, html?: string) {
  if (!locator || (locator.role && locator.role !== 'button')) return null;
  const { css, xpath, testId, name, text, role } = locator;
  if (!(css || xpath || testId || name || text || role)) return null;
  const exact = locator.textExact !== false;
  return scope.getByRole('button', { name: name || undefined, exact }).evaluateAll((live, { loc, exact, html }) => {
    // 用惰性文档核对已关闭的同源子页，不重新打开页面或执行其脚本。
    const doc = html === undefined ? document : new DOMParser().parseFromString(html, 'text/html');
    const buttons = html === undefined ? live : Array.from(doc.querySelectorAll('button'));
    const css = loc.css ? doc.querySelectorAll(loc.css) : null;
    const xpath = new Set<Node>();
    if (loc.xpath) {
      const nodes = doc.evaluate(loc.xpath, doc, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
      for (let i = 0; i < nodes.snapshotLength; i++) xpath.add(nodes.snapshotItem(i)!);
    }
    // 旧稿仅有 CSS 和测试标识，且原 CSS 完全失效时，允许唯一的测试标识恢复。
    const recover = css?.length === 0 && loc.testId && !(loc.xpath || loc.name || loc.role || loc.text);
    const found = buttons.filter(button => {
      if (css && !recover && !button.matches(loc.css!)) return false;
      if (loc.xpath && !xpath.has(button)) return false;
      if (loc.testId && button.getAttribute('data-testid') !== loc.testId) return false;
      const label = (button.textContent ?? '').trim();
      if (loc.text && !(exact ? label === loc.text : label.includes(loc.text))) return false;
      if (html !== undefined && loc.name) {
        const accessible = button.getAttribute('aria-label') || label;
        if (!(exact ? accessible === loc.name : accessible.includes(loc.name))) return false;
      }
      return true;
    });
    return found.length === 1 ? { text: found[0].textContent, testId: found[0].getAttribute('data-testid') } : null;
  }, { loc: locator, exact, html });
}
