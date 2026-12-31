import { isAbsolute } from 'node:path';
import type { Frame, Page } from 'playwright';
import type { Locator } from '../types/step';
import { REQUIRE_VISIBLE_FRAME_HOSTS } from './frame-hit-point';
import { REQUIRE_EXPOSED_SOURCE } from './region-hit';
import { elementOperationSource } from './dom-query';
import { MODAL_SCOPE_SOURCE } from './modal-scope';
import { UnconfirmedActionError } from './action-outcome';

/** Keep host paths separate from the renderer lookup, which only needs to know if multiple files are required. */
export function prepareFileSelection(locator: Locator, files: readonly string[]) {
  // Snapshot before the first await. An empty array would silently clear an existing attachment.
  const paths = Array.isArray(files) ? [...files] : [];
  if (!paths.length || paths.some(file => typeof file !== 'string' || !isAbsolute(file))) {
    throw new Error('SELECT_FILE: 需要已预检的测试文件');
  }
  // Run the same checks on the retained node after any asynchronous owner check.
  // Do not look up a replacement by re-evaluating the locator.
  const verify = `el => {
    ${REQUIRE_VISIBLE_FRAME_HOSTS}
    if (!(el instanceof HTMLInputElement) || el.type !== 'file' || !el.isConnected) {
      throw new Error('SELECT_FILE: 未找到匹配的 input[type=file] 文件输入控件');
    }
    if (el.webkitdirectory) throw new Error('SELECT_FILE: 不支持目录选择控件');
    if (el.matches(':disabled')) throw new Error('SELECT_FILE: 文件输入控件已禁用');
    for (let node = el; node; node = node.parentElement || node.getRootNode().host) {
      if (node.matches('[aria-disabled="true" i], [inert]')) throw new Error('SELECT_FILE: 文件输入控件已禁用');
    }
    if (${paths.length > 1} && !el.multiple) throw new Error('SELECT_FILE: 文件输入控件不支持多选 multiple');
    // A custom upload button may be backed by an intentionally hidden input.
    if (el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) !== false) {
      (${REQUIRE_EXPOSED_SOURCE})(el, 'SELECT_FILE');
    }
    return el;
  }`;
  const expression = elementOperationSource(locator, `return (${verify})(el);`,
    { modalScope: true, requireUnique: true, strictIdentity: true, intersectXPath: true });
  const confirm = `el => {
    (${MODAL_SCOPE_SOURCE})(el.ownerDocument).require(el);
    (${verify})(el);
  }`;
  return { expression, paths, confirm };
}

/** Browser errors can include host paths. A lost reply can follow a successful upload, so never retry. */
export async function dispatchFileSelection(send: () => Promise<void>): Promise<void> {
  try { await send(); }
  catch { throw new UnconfirmedActionError('SELECT_FILE: 文件派发结果未确认，请先检查应用内的附件，不要自动重试'); }
}

export async function selectFileOnPage(
  page: Page | Frame, locator: Locator, files: readonly string[], verifyTarget?: () => Promise<void>,
): Promise<void> {
  // A handle keeps the checked node even if an application reorders candidates before dispatch.
  const { expression, paths, confirm } = prepareFileSelection(locator, files);
  const input = await page.evaluateHandle<HTMLInputElement>(expression);
  try {
    if (verifyTarget) {
      await verifyTarget();
      await input.evaluate((node, check) => (0, eval)(check)(node), confirm);
    }
    await dispatchFileSelection(() => input.setInputFiles(paths, { timeout: 10_000 }));
  } finally {
    await input.dispose().catch(() => undefined);
  }
}
