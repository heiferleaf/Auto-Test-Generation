// 目标（window/webview）枚举与选择，以及 Locator → Playwright 定位解析。
// 设计依据：docs/design/design.md §5（target 选择、Locator 优先级）。

import { randomUUID } from 'node:crypto';
import { MODAL_BLOCKED, MODAL_SCOPE_SOURCE } from './modal-scope';
import { ClickTargetError, UnconfirmedActionError } from './action-outcome';
import type { Browser, CDPSession, Frame, Locator as PwLocator, Mouse, Page } from 'playwright';
import type { WebSocket as WsType } from 'ws';
import type { Locator } from '../types/step';
import { isNonActionableName, isNonActionableRole } from '../recorder/inject';
import { acquireClickSubject, CARD_CLICK_POINT_SOURCE, CLICK_HANDLER_SOURCE, DISCLOSURE_OWNER, ELEMENT_CLICK_POINT_SOURCE, hoverOwnedPoint, UnconfirmedClickError, type ClickPoint } from './click-handler';
import { COMMAND_GUARD, hasScopedExactText, visibleSubjectSource, componentClickSource, elementOperationSource, exactClickOperationSource, hasExactClickSubject, hasRecordedButtonPosition, hoverSubjectReader, namedSubjects } from './dom-query';
import { discoverEmbeddedFrames } from './embedded-frames';
import { editContextSelectionSource, fillPinnedDraft, fillPinnedField, type EditContextSelection } from './draft-fill';
import { topLevelHitPoint } from './frame-hit-point';
import { prepareClickGeometry } from './click-geometry';
import { PlaywrightPageTarget, WebviewCdpTarget, type CdpTarget } from './webview-session';

/** CDP 目标类型：page / webview 为 M1 关注对象，保留字符串以兼容其它 CDP 类型。 */
export type TargetType = 'page' | 'webview' | (string & {});

/** CDP /json 返回的原始 target 结构（只取我们关心的字段）。 */
export type RawCdpTarget = {
  id: string;
  type?: string;
  title?: string;
  url?: string;
  webSocketDebuggerUrl?: string;
  parentId?: string;
};

export type TargetInfo = {
  id: string;
  type: TargetType;
  title: string;
  isMain?: boolean;
};

/**
 * 将 CDP 原始 type 归类为本项目 TargetType。
 * 偏差修正：部分 Electron 壳的 webview 在 /json 中以 "iframe" 出现，
 * 需统一归为 "webview"，否则真机枚举会把它们漏掉。
 */
export function classifyTargetType(raw: RawCdpTarget): TargetType {
  const t = (raw.type ?? 'page').toLowerCase();
  if (t === 'iframe') return 'webview';
  if (t === 'page' || t === 'webview') return t;
  // worker / other 等透传，保留信息不丢。
  return t;
}

// A fallback list can reorder on every refresh. Keep IDs tied to live Page objects
// without retaining windows after the browser releases them.
const fallbackIds = new WeakMap<Page, string>();

/** 内部记录将公开目标信息与实际执行对象绑定。 */
export type TargetEntry = {
  info: TargetInfo;
  target: CdpTarget;
  /** 普通页面或子 Frame 的宿主；独立 CDP 目标不持有 Page。 */
  page?: Page;
  /** 子页面的实际句柄，用于限定输入、点击和截图。 */
  frame?: Frame;
  /** Document bound to this explicit target. Text-scoped runs keep their own document handle. */
  frameDocument?: string;
  /** Independent frame renderers can report DOM through CDP but draw onto a host Page. */
  screenshotFrame?: () => Promise<Frame>;
  /** A native guest has a separate renderer. Null means the host could not be proven. */
  guestHost?: Page | null;
};

/** A late attach or read cannot publish an identity after its budget or keep a session alive. */
export async function probeIdentity(
  attach: () => Promise<CDPSession>, read: (session: CDPSession) => Promise<string | undefined>, budgetMs: number,
): Promise<string | undefined> {
  let session: CDPSession | undefined;
  let detaching: Promise<void> | undefined;
  let expired = false;
  const detachOnce = (): Promise<void> => {
    if (!session) return Promise.resolve();
    if (!detaching) {
      const attached = session;
      detaching = Promise.resolve().then(async () => {
        try { await attached.detach(); }
        catch { console.warn('[targets] Page identity session cleanup was not confirmed'); }
      });
    }
    return detaching;
  };
  // Attach, identity read and cleanup share one caller budget; late work must never populate the index.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      void detachOnce();
      console.warn(`[targets] Page identity or cleanup exceeded ${budgetMs}ms; target not bound`);
      resolve(undefined);
    }, budgetMs);
  });
  const probe = async (): Promise<string | undefined> => {
    try {
      session = await attach();
      if (expired) return undefined;
      const id = await read(session);
      if (expired || typeof id !== 'string' || id.trim().length === 0) return undefined;
      return id;
    } catch {
      // A disappearing/unreadable Page is unavailable, never a reason to borrow another Page.
      return undefined;
    } finally {
      await detachOnce();
    }
  };
  try {
    return await Promise.race([probe(), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// Resolve the frame only when a screenshot needs its host surface. Metadata, frame
// order and matching dimensions cannot distinguish two copies of the same document.
async function isolatedFrame(hosts: Page[], id: string): Promise<Frame> {
  const frames = hosts.flatMap(page => page.isClosed() ? [] :
    page.frames().filter(frame => frame !== page.mainFrame() && !frame.isDetached()));
  const ids = await Promise.all(frames.map(frame => probeIdentity(
    () => frame.page().context().newCDPSession(frame),
    async session => {
      const { targetInfo } = await session.send('Target.getTargetInfo');
      return targetInfo.type === 'iframe' ? targetInfo.targetId : undefined;
    }, 2000,
  )));
  const matches = frames.filter((frame, i) => !frame.isDetached() && ids[i] === id);
  if (matches.length !== 1) throw new Error('FRAME_SCREENSHOT: 无法确认隔离页面的唯一宿主');
  return matches[0];
}

/** Display metadata cannot identify an operation target. */
async function nativePageId(page: Page, budgetMs = 5000): Promise<string | undefined> {
  if (page.isClosed()) return undefined;
  return probeIdentity(() => page.context().newCDPSession(page), async session => {
    const result = await session.send('Target.getTargetInfo');
    return page.isClosed() ? undefined : result?.targetInfo?.targetId;
  }, budgetMs);
}

/** A window awaiting its first response is already a CDP page, but absent from context.pages(). */
export async function uniqueRunPage(browser: Browser, targets: TargetEntry[]): Promise<TargetEntry | undefined> {
  const pages = browser.contexts().flatMap(context => context.pages().filter(page => !page.isClosed()));
  if (!pages.length || !browser.newBrowserCDPSession) return undefined;
  const active = new Set(pages);
  const ordinary = targets.filter(entry => entry.info.type === 'page' && entry.page && active.has(entry.page));
  if (ordinary.length !== 1) return undefined;
  const candidate = ordinary[0];
  const owner = candidate.page!;
  // Fallback IDs identify a local Page only. Confirm the matching native identity in parallel.
  const budgetMs = 1000;
  const pageId = fallbackIds.get(owner) === candidate.info.id ? nativePageId(owner, budgetMs) : candidate.info.id;
  // After a host is recreated Playwright can expose each native webview as a Page as well.
  // Never ignore an extra Page just because the discovery list lacks an ordinary entry for it.
  const extras = pages.filter(page => page !== owner);
  const knownGuests = new Set(targets.filter(t => t.info.type === 'webview' && !t.page).map(t => t.info.id));
  if (extras.length > knownGuests.size) return undefined;
  const extraIds = Promise.all(extras.map(page => nativePageId(page, budgetMs)));
  const browserId = probeIdentity(() => browser.newBrowserCDPSession(), async session => {
    const result = await session.send('Target.getTargets');
    const windows = result.targetInfos.filter(info => info.type === 'page');
    if (windows.length !== 1) return undefined;
    if (extras.length) {
      const currentGuests = new Set(result.targetInfos.filter(info => info.type === 'webview' || info.type === 'iframe')
        .map(info => info.targetId));
      const ids = await extraIds;
      if (new Set(ids).size !== ids.length || ids.some(id => !id || !knownGuests.has(id) || !currentGuests.has(id))) return undefined;
    }
    return windows[0].targetId;
  }, budgetMs);
  const [expected, sole] = await Promise.all([pageId, browserId]);
  return sole && expected === sole && !owner.isClosed() ? candidate : undefined;
}

/** Probe once per Page and exclude conflicting identities instead of choosing a first match. */
async function indexNativePages(pages: Page[]): Promise<Map<string, Page>> {
  const byId = new Map<string, Page>();
  const ambiguous = new Set<string>();
  // Probe sequentially with a deadline per Page; timed-out remote cleanup remains unconfirmed.
  for (const page of new Set(pages)) {
    const id = await nativePageId(page);
    if (!id || ambiguous.has(id)) continue;
    if (byId.has(id)) {
      byId.delete(id);
      ambiguous.add(id);
    } else {
      byId.set(id, page);
    }
  }
  return byId;
}

/**
 * 枚举浏览器中的 page 与 webview（工厂：OCP）。
 * 优先使用 CDP /json 原始 target 列表（rawTargets），因为它能保留真实类型
 * （部分 Electron 壳的 webview 以 "iframe" 出现）。
 *   - page   → PlaywrightPageTarget（Playwright 控制稳定）
 *   - webview → WebviewCdpTarget（独立 native CDP，可达内层 UI，方案 C）
 * 未提供 rawTargets 时回退到 Playwright Browser 枚举（路径 B）。
 * wsCtor 仅用于测试注入 mock WebSocket；生产走真实 ws。
 * 首个 page 作为主目标（isMain）。
 */
export async function enumerateTargets(
  browser: Browser,
  rawTargets?: RawCdpTarget[],
  wsCtor?: new (url: string, opts?: any) => WsType,
  previous: TargetEntry[] = [],
  requireCompleteFrames = false,
): Promise<TargetEntry[]> {
  const entries: TargetEntry[] = [];

  // 路径 A：有原始 CDP target 列表（真机推荐路径，能识别 iframe→webview）。
  if (rawTargets && rawTargets.length > 0) {
    const rawIdCounts = new Map<string, number>();
    let hasRawPage = false;
    for (const raw of rawTargets) {
      const type = classifyTargetType(raw);
      if (type === 'page') hasRawPage = true;
      if (type === 'page' || type === 'webview') rawIdCounts.set(raw.id, (rawIdCounts.get(raw.id) ?? 0) + 1);
    }
    // Native webviews need no Playwright Page identity and must not wait on unrelated Pages.
    const pages = hasRawPage && browser ? browser.contexts().flatMap((c) => c.pages()) : [];
    const pagesById = await indexNativePages(pages);
    const hosts = rawTargets.flatMap(raw => {
      const page = pagesById.get(raw.id);
      return page && rawIdCounts.get(raw.id) === 1 && classifyTargetType(raw) === 'page' ? [page] : [];
    });
    const frames = await discoverEmbeddedFrames(hosts, previous, rawIdCounts, requireCompleteFrames);
    const previousById = new Map(previous.map(entry => [entry.info.id, entry.target]));
    const opened: WebviewCdpTarget[] = [];
    // Guests may be listed first. Only a page we could actually bind can take the main marker.
    let mainAssigned = false;
    for (const raw of rawTargets) {
      const type = classifyTargetType(raw);
      // 跳过非 UI 目标（如 worker），避免污染操作目标列表。
      if (type !== 'page' && type !== 'webview') continue;
      // An ambiguous raw identity must not be exposed twice or consumed by different target types.
      if (rawIdCounts.get(raw.id) !== 1) continue;

      if (type === 'page') {
        const page = pagesById.get(raw.id);
        // A sibling identity probe can finish after this window has already closed.
        if (!page || page.isClosed()) continue;
        entries.push({
          info: {
            id: raw.id,
            type,
            title: raw.title ?? raw.url ?? '',
            isMain: !mainAssigned,
          },
          target: new PlaywrightPageTarget(raw.id, page),
          page,
        });
        mainAssigned = true;
      } else {
        // webview：必须带 webSocketDebuggerUrl 才能建独立会话。
        if (!raw.webSocketDebuggerUrl) continue;
        let target = previousById.get(raw.id);
        if (!(target instanceof WebviewCdpTarget && target.canReuse(raw.webSocketDebuggerUrl))) {
          try {
            const guest = new WebviewCdpTarget(raw.id, raw.webSocketDebuggerUrl, wsCtor);
            opened.push(guest);
            target = guest;
          } catch (error) {
            // A later malformed endpoint must not orphan new sockets, or close a borrowed socket.
            for (const guest of opened) guest.dispose();
            throw error;
          }
        }
        entries.push({
          info: {
            id: raw.id,
            type,
            title: raw.title ?? raw.url ?? '',
            isMain: false,
          },
          target,
          ...(raw.type?.toLowerCase() === 'iframe' ? { screenshotFrame: () => isolatedFrame(hosts, raw.id) } : {}),
          ...(raw.type?.toLowerCase() === 'webview' ? {
            guestHost: raw.parentId && rawIdCounts.get(raw.parentId) === 1 ? pagesById.get(raw.parentId) ?? null : null,
          } : {}),
        });
      }
    }
    return entries.concat(frames);
  }

  // 路径 B：回退到 Playwright Browser 枚举（page + 子 frame）。
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      if (page.isClosed()) continue;
      let title = '';
      try {
        title = await page.title();
      } catch {
        // 页面可能正在导航/已关闭，标题非关键信息，忽略。
        title = '';
      }
      if (page.isClosed()) continue;
      let id = fallbackIds.get(page);
      if (!id) {
        id = 'page-' + randomUUID();
        fallbackIds.set(page, id);
      }
      entries.push({
        info: { id, type: 'page', title, isMain: false },
        target: new PlaywrightPageTarget(id, page),
        page,
      });
    }
  }

  // Missing native discovery must never turn a retired frame ID into a new recipient.
  const hosts = entries.flatMap(entry => entry.page ? [entry.page] : []);
  const frames = await discoverEmbeddedFrames(hosts, previous, new Map(), requireCompleteFrames);
  // Another window can close while a sibling title or child document is being read.
  // Publish the primary marker only after the last asynchronous discovery step.
  const pages = entries.filter(entry => entry.page && !entry.page.isClosed());
  if (pages.length) pages[0].info.isMain = true;
  return pages.concat(frames);
}

/** 按 id 查找目标；找不到返回 undefined，由调用方决定报错。 */
export function findTarget(entries: TargetEntry[], id: string): TargetEntry | undefined {
  return entries.find((e) => e.info.id === id);
}

/** 主目标：优先 isMain，其次首个 page，最后第一个条目。 */
export function mainTarget(entries: TargetEntry[]): TargetEntry | undefined {
  return (
    entries.find((e) => e.info.isMain) ??
    entries.find((e) => e.info.type === 'page') ??
    entries[0]
  );
}

/**
 * 将 Locator 解析为 Playwright Locator。
 * 优先级（design.md §5）：role/name/text/testId → css → xpath。
 */
export function resolveLocator(scope: Page | Frame, loc: Locator): PwLocator {
  // 1) 语义优先：role（可带 name）
  if (loc.role) {
    return scope.getByRole(loc.role as Parameters<Page['getByRole']>[0], {
      ...(loc.name !== undefined ? { name: loc.name, exact: loc.textExact ?? false } : {}),
    });
  }

  // 2) accessibility name（无 role 时按 label/名称匹配）
  if (loc.name) {
    return scope.getByLabel(loc.name, { exact: loc.textExact ?? false });
  }

  // 3) 可见文本
  if (loc.text) {
    return scope.getByText(loc.text, { exact: loc.textExact ?? false });
  }

  // 4) testId（data-testid）
  if (loc.testId) {
    return scope.getByTestId(loc.testId);
  }

  // 5) css
  if (loc.css) {
    return scope.locator(loc.css);
  }

  // 6) xpath
  if (loc.xpath) {
    const xpath = loc.xpath.startsWith('xpath=') ? loc.xpath : `xpath=${loc.xpath}`;
    return scope.locator(xpath);
  }

  throw new Error(
    'LOCATOR_EMPTY: Locator 至少需提供 role/name/text/testId/css/xpath 之一',
  );
}

/** A cropped assertion must identify one element. Never discard a structural scope for a shared name. */
export async function resolveImageLocator(scope: Page | Frame, loc: Locator): Promise<PwLocator> {
  const { role, name, text, textExact, testId, css, xpath } = loc;
  const clues: Locator[] = [];
  if (role || name) clues.push({ role, name, textExact });
  if (text) clues.push({ text, textExact });
  if (testId) clues.push({ testId });
  if (css) clues.push({ css });
  if (xpath) clues.push({ xpath });
  if (!clues.length) throw new Error('LOCATOR_EMPTY: 元素截图需要定位信息');
  const subject = clues.map(clue => resolveLocator(scope, clue)).reduce((left, right) => left.and(right));
  // Fail absent/ambiguous reads immediately. Keep Playwright strictness during the actual capture too.
  const count = await subject.count();
  if (!count) throw new Error('LOCATOR_MISSING: 没有同时满足定位条件的截图对象');
  if (count !== 1) throw new Error('LOCATOR_AMBIGUOUS: 元素截图匹配多个对象');
  return subject;
}

/** Keep the structural query intact, including Playwright's traversal of open shadow roots. */
function actionScope(page: Page | Frame, loc: Locator): PwLocator {
  const path = loc.xpath && resolveLocator(page, { xpath: loc.xpath });
  if (loc.css) {
    const css = page.locator(loc.css);
    return path ? css.and(path) : css;
  }
  return path || resolveLocator(page, { testId: loc.testId });
}

/** Real pointer dispatch. Scoped actions must keep the same subject through preview and hover. */
export async function clickOnPage(
  page: Page | Frame, loc: Locator, attempt?: ClickAttempt, verifyTarget?: () => Promise<void>,
): Promise<void> {
  await withClickOnPage(page, loc, async (chosen, subjectSource, verifySelection) => {
    if (!subjectSource) return clickLocatedSubject(page, chosen, verifyTarget, loc.testId);
    const hadHandler = await chosen.evaluate((node, source) => (0, eval)(source)(node),
      `el => { ${CLICK_HANDLER_SOURCE} return hasClickHandler(el); }`);
    const inspect = `pinned => {
      const current = ${subjectSource};
      if (current !== pinned) throw new Error('CLICK: 精确定位对象已变化');
      return (${hadHandler ? CARD_CLICK_POINT_SOURCE : ELEMENT_CLICK_POINT_SOURCE})(pinned);
    }`;
    if (verifySelection) return pressOwnedPoint(page, chosen, inspect, verifySelection, verifyTarget);
    const guard = await chosen.evaluateHandle((node, args) => (0, eval)(args.source)(node, args.exactCaption) as () => void,
      { source: COMMAND_GUARD, exactCaption: hasScopedExactText(loc) });
    try {
      await pressOwnedPoint(page, chosen, inspect, () => guard.evaluate(check => check()), verifyTarget);
    } finally { await guard.dispose().catch(() => {}); }
  }, 'dispatch', attempt);
}

type ClickRecipient = Pick<PwLocator, 'evaluate' | 'evaluateHandle' | 'click' | 'hover' | 'scrollIntoViewIfNeeded' | 'screenshot'>;

type ScopedClick = { scope: PwLocator; match: string; kind: 'named' | 'component' };

/** Owned by a single execution attempt, including the pre-click screenshot. */
export type ClickAttempt = {
  pin?: Awaited<ReturnType<typeof pinScopedClick>>;
  error?: ClickTargetError;
  release?: () => Promise<void>;
};

// Label text forwards activation to its control. A nested native action handles its own press.
const labelActivation = 'label,button,a[href],input,select,textarea,summary,details,audio[controls],video[controls]';

/** Pin the match inside the scan. An index could refer to a different row by the next renderer call. */
async function pinScopedClick(page: Page | Frame, { scope, match }: ScopedClick) {
  const holder = await page.evaluateHandle(() => ({} as { subject: Element; node: Element; control?: HTMLElement | null }));
  const verify = () => scope.evaluateAll((nodes, args) => {
    const node = (0, eval)(args.match)(nodes, args.holder);
    const subject = (0, eval)(args.owner)(node) || node;
    // A stable label can start activating another control during hover.
    const control = node.closest(args.labelActivation)?.control;
    const pin = args.holder;
    if (!pin.node) Object.assign(pin, { node, subject, control });
    else if (node !== pin.node || subject !== pin.subject || control !== pin.control) {
      throw new Error('CLICK: 定位所指的操作对象已变化');
    }
  }, { match, owner: DISCLOSURE_OWNER, holder, labelActivation });
  try {
    await verify();
    const subject = await holder.evaluateHandle(value => value.subject);
    const release = async () => { await Promise.allSettled([subject.dispose(), holder.dispose()]); };
    return { page, match, subject, verify, release };
  } catch (error) {
    await holder.dispose().catch(() => {});
    throw error;
  }
}

/** Keep the selected object until the operation ends, even if neighboring rows are reordered. */
export async function withClickOnPage<T>(
  page: Page | Frame,
  loc: Locator,
  use: (el: ClickRecipient, subjectSource?: string, verifySelection?: () => Promise<void>) => Promise<T>,
  purpose: 'dispatch' | 'preview' | 'inspect' = 'inspect',
  attempt?: ClickAttempt,
): Promise<T> {
  const selected = hasExactClickSubject(loc) ? undefined : await resolveClickOnPage(page, loc);
  if (selected && 'scope' in selected) {
    const path = !!loc.xpath || (!!loc.css && selected.kind === 'named');
    const scene = path && purpose !== 'inspect' ? attempt : undefined;
    if (scene?.error) throw scene.error;
    const rejectSelection = (error: unknown): never => {
      if (!path) throw error;
      const failure = new ClickTargetError(error);
      // An ambiguous preview cannot become permission to click the last surviving row.
      if (scene) scene.error = failure;
      throw failure;
    };
    const pin = scene?.pin ?? await pinScopedClick(page, selected).catch(rejectSelection);
    if (scene && purpose === 'preview') {
      scene.pin = pin;
      scene.release = async () => {
        delete scene.pin;
        delete scene.release;
        await pin.release();
      };
    }
    const verify = () => {
      if (pin.page !== page || pin.match !== selected.match) rejectSelection(new Error('点击界面或定位已变化'));
      return pin.verify().catch(rejectSelection);
    };
    try {
      // Only a real click waits. The pre-click picture must still show the disabled state.
      if (purpose === 'dispatch' && selected.kind === 'named') {
        if (scene?.pin) await verify();
        await pin.subject.waitForElementState('enabled', { timeout: 4000 });
      }
      await verify();
      return await use(pin.subject, 'pinned', verify);
    } catch (error) {
      // A detach during the enabled wait or scroll can fail before the next scheduled check.
      if (path && !(error instanceof ClickTargetError || error instanceof UnconfirmedActionError)) {
        await verify();
        // Even a still-disabled subject cannot be recovered by a generic first-match failure read.
        if (purpose === 'dispatch') throw new ClickTargetError(error);
      }
      throw error;
    } finally { if (scene?.pin !== pin) await pin.release(); }
  }
  if (selected) {
    const { locator, disclosure } = selected;
    if (!disclosure) return use(locator);
    const summary = await locator.evaluateHandle((node, source) => {
      const owner = (0, eval)(source)(node) as HTMLElement | null;
      if (!owner) throw new Error('CLICK: 展开控件已变化');
      return owner;
    }, DISCLOSURE_OWNER);
    try { return await use(summary, `(${DISCLOSURE_OWNER})(pinned)`); }
    finally { await summary.dispose().catch(() => {}); }
  }
  // Explicit crops may read a visible background. A click preview must identify the actual recipient.
  const source = exactClickOperationSource(loc, 'return el;', purpose !== 'inspect');
  const element = await acquireClickSubject(async () => {
    const handle = await page.evaluateHandle<HTMLElement | SVGElement | null>(source);
    const subject = handle.asElement();
    if (!subject) await handle.dispose();
    return subject;
  }, purpose !== 'inspect' && hasRecordedButtonPosition(loc));
  try { return await use(element, source); }
  finally { await element.dispose().catch(() => {}); }
}

/** Only race the current input. A late move acknowledgement must never resume a pending press. */
async function waitForPointerReply(send: () => Promise<unknown>, error: string): Promise<void> {
  const timeoutMs = 4000;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(error)), timeoutMs);
  });
  try {
    await Promise.race([send(), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** After dispatch, a missing acknowledgement leaves the result unknown. Never press again. */
async function clickAtPointer(mouse: Mouse): Promise<void> {
  try {
    await waitForPointerReply(
      () => Promise.all([mouse.down(), mouse.up()]),
      'Timeout 4000ms exceeded waiting for click acknowledgement',
    );
  } catch (cause) {
    throw new UnconfirmedClickError(cause);
  }
}

/** Preserve the established fallback order for scripts without a scoped exact text requirement. */
async function resolveClickOnPage(page: Page | Frame, loc: Locator): Promise<{ locator: PwLocator; disclosure: boolean } | ScopedClick> {
  const l = loc ?? {};
  // Keep the whole scoped query for the picture, the press and the checks on both sides of hover.
  // A missing or renamed row must never fall through to a different row or a page-wide label.
  const text = isNonActionableName(l.text ?? l.name) ? undefined : (l.text ?? l.name);
  const roleOk = !!l.role && !isNonActionableRole(l.role) && (l.role || '').toLowerCase() !== 'generic';
  // A bare CSS selector or CSS with only a non-exact caption keeps its legacy ordering.
  // CSS + testId without further clues can still recover a missing path by its stable key.
  if (l.xpath || (!l.css && l.testId) || (l.css && (roleOk || l.name || (l.testId && l.text)))) {
    const clues = { ...l, role: l.role || undefined, name: l.name || undefined };
    return { scope: actionScope(page, l), kind: 'named', match: visibleSubjectSource(clues) };
  }
  if (l.name && l.textExact && !l.text && !isNonActionableRole(l.role)) {
    return { scope: page.locator(namedSubjects), kind: 'named', match: visibleSubjectSource(l) };
  }
  if (roleOk && !l.css) {
    // The visible caption need not be the accessible name. Never replace a requested button
    // with a same-caption link, nor discard its text when an accessible name matches.
    const scope = resolveLocator(page, { role: l.role, name: l.name || undefined, textExact: l.textExact });
    return { scope, kind: 'named', match: visibleSubjectSource({ ...l, name: l.name || undefined }) };
  }
  // A focusable card can expose a title while its child only says "Open".
  // The snapshot's explicit generic role is not a Playwright action role.
  if (!l.css && l.name && l.role?.toLowerCase() === 'generic') {
    return { scope: page.locator('[role="generic" i]'), kind: 'named', match: visibleSubjectSource(l) };
  }
  if (l.name && l.text && !l.css) {
    return { scope: page.getByText(l.text, { exact: l.textExact ?? false }), kind: 'named', match: visibleSubjectSource(l) };
  }
  const candidates: PwLocator[] = [];
  // css/xpath/testId 先于「无可用 name 的 role」：role=textbox 会命中页面上第一个 overlay
  //（主编辑器），把侧栏输入框的回放点飞。有可操作 name 时仍走 role+name。
  // presentation/none 绝不能 getByRole——Playwright 无该交互角色，步骤会直接失败。
  if (l.css) candidates.push(page.locator(l.css));
  if (l.testId) candidates.push(page.getByTestId(l.testId));
  if (text && !l.css) {
    candidates.push(page.getByText(text, { exact: l.textExact ?? false }));
    if (!l.text) candidates.push(page.getByLabel(text, { exact: l.textExact ?? false }));
  }
  if (candidates.length === 0) {
    if (l.css || l.testId || l.xpath || (roleOk && l.role) || text) {
      candidates.push(resolveLocator(page, { ...l, role: roleOk ? l.role : undefined }));
    } else {
      throw new Error('CLICK: 未找到元素');
    }
  }

  let lastErr: unknown;
  let chosen: { locator: PwLocator; disclosure: boolean } | undefined;
  for (const cand of candidates) {
    let n: number;
    try { n = await cand.count(); }
    catch (err) { if (l.testId) throw err; lastErr = err; continue; }
    if (n === 0) continue;
    // A repeated key still requires a unique visible match within the original CSS scope.
    if ((l.testId && n > 1) || (l.css && cand === candidates[0] && (l.testId || n === 1))) {
      return { scope: cand, kind: 'named', match: visibleSubjectSource(l) };
    }
    // A partial name or role alone can still match a different action after pointer movement.
    // Retain the matched query and the original command on both sides of hover.
    if ((l.name || l.text) && !l.css && !l.xpath && !l.testId) {
      return { scope: cand, kind: 'named', match: visibleSubjectSource() };
    }
    // A selector can be unique inside each component and still match unrelated actions.
    // Never fall through to a page-wide label when the supplied scope is ambiguous.
    if (n > 1) {
      const scoped = await cand.evaluateAll((nodes, { css, scope }) =>
        (0, eval)(scope)(document).active || (css && nodes.some(node => node.getRootNode() !== nodes[0].getRootNode())),
        { css: !!l.css && !l.xpath && cand === candidates[0], scope: MODAL_SCOPE_SOURCE });
      if (scoped) return { scope: cand, kind: 'component', match: componentClickSource(l) };
    }
    let blockedByModal = false;
    try {
      for (let i = 0; i < n; i++) {
        // Keep the singleton strict so a second match introduced during hover also stops dispatch.
        const el = l.testId ? cand : cand.nth(i);
        const subject = await el.evaluate((node, { disclosureOwner, scope, testId }) => {
          if (testId && node.getAttribute('data-testid') !== testId) throw new Error('CLICK: CSS 与测试标识不匹配');
          if (!(0, eval)(scope)(node.ownerDocument).allows(node)) return 'modal';
          if (node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('inert')) return 'blocked';
          // Native controls keep their own action. A text descendant may reach a disclosure through a projected ancestor.
          if (/^(BUTTON|INPUT|SELECT|TEXTAREA)$/.test(node.tagName)) return 'element';
          return (0, eval)(disclosureOwner)(node) ? 'disclosure' : 'element';
        }, { disclosureOwner: DISCLOSURE_OWNER, scope: MODAL_SCOPE_SOURCE, testId: l.testId });
        if (subject === 'modal') { blockedByModal = true; continue; }
        if (subject === 'blocked') continue;
        const vis = await el.isVisible().catch(() => false);
        if (!vis) continue;
        // Preserve the legacy ordering, but pin the chosen row and command across hover.
        if (l.css && n > 1 && cand === candidates[0]) {
          return { scope: el, kind: 'named', match: visibleSubjectSource({ css: l.css }) };
        }
        chosen = { locator: el, disclosure: subject === 'disclosure' };
        break;
      }
    } catch (err) {
      lastErr = err;
    }
    if (chosen) break;
    if (blockedByModal) throw new Error('CLICK: ' + MODAL_BLOCKED);
    if (l.testId) break;
  }
  if (!chosen) throw lastErr instanceof Error ? lastErr : new Error('CLICK: 未找到元素');
  return chosen;
}

/** The element handle is for scrolling only. Re-resolve the pinned object and its hit point in one renderer turn. */
export async function hoverOnPage(page: Page | Frame, loc: Locator, verifyTarget?: () => Promise<void>): Promise<void> {
  const reader = await page.evaluateHandle<() => HTMLElement | SVGElement>(hoverSubjectReader(loc));
  try {
    const subject = await reader.evaluateHandle(read => read());
    try {
      await moveToOwnedPoint(page, subject, () => reader.evaluate(
        (read, source) => (0, eval)(source)(read()) as ClickPoint, ELEMENT_CLICK_POINT_SOURCE,
      ), verifyTarget);
    } finally { await subject.dispose().catch(() => {}); }
  } finally { await reader.dispose().catch(() => {}); }
}

/** Movement and post-hover checks are shared. Only a click may proceed to a press. */
async function moveToOwnedPoint(
  page: Page | Frame, el: ClickRecipient, readLocal: () => Promise<ClickPoint>, verifyTarget?: () => Promise<void>,
): Promise<Mouse> {
  await prepareClickGeometry(el);
  const mouse = 'mouse' in page ? page.mouse : page.page().mouse;
  await hoverOwnedPoint(
    async () => {
      if (verifyTarget) await verifyTarget();
      const local = await readLocal();
      if ('mouse' in page) return local;
      return { ...local, ...await topLevelHitPoint(page, local) };
    },
    point => waitForPointerReply(
      () => mouse.move(point.x, point.y),
      'CLICK: 鼠标移入等待超时，未按下。请检查应用界面是否仍在响应。',
    ),
  );
  return mouse;
}

/** Hover can reveal a different action. Dispatch only at the offset that still belongs to this subject. */
async function pressOwnedPoint(
  page: Page | Frame, el: ClickRecipient, source: string,
  verifySelection?: () => Promise<void>, verifyTarget?: () => Promise<void>,
): Promise<void> {
  const mouse = await moveToOwnedPoint(page, el, async () => {
    await verifySelection?.();
    return el.evaluate((node, expression) => (0, eval)(expression)(node) as ClickPoint, source);
  }, verifyTarget);
  // A second move can reveal another action after our last hit test.
  await clickAtPointer(mouse);
}

/** Delegated rows and cards can contain other actions, even when the row itself has a button role. */
async function clickLocatedSubject(
  page: Page | Frame, el: ClickRecipient, verifyTarget?: () => Promise<void>, testId?: string,
): Promise<void> {
  const route = await el.evaluate((node, { nativeHandlerSource, scope }) => {
    (0, eval)(scope)(node.ownerDocument).require(node);
    if (/^(INPUT|SELECT|TEXTAREA)$/.test(node.tagName)) return 'surface';
    if ((0, eval)(nativeHandlerSource)(node)) return 'card';
    return 'surface';
  }, { nativeHandlerSource: `el => { ${CLICK_HANDLER_SOURCE} return hasClickHandler(el); }`, scope: MODAL_SCOPE_SOURCE });
  const pinned = await el.evaluateHandle(node => node);
  try {
    await pinned.waitForElementState('enabled', { timeout: 4000 });
    const verifySelection = async () => {
      const same = await el.evaluate((current, expected) => current === expected, pinned, { timeout: 4000 });
      if (!same || (testId && await pinned.evaluate(node => node.getAttribute('data-testid')) !== testId)) {
        throw new Error('CLICK: 定位所指的对象已变化');
      }
    };
    await pressOwnedPoint(page, pinned, route === 'card' ? CARD_CLICK_POINT_SOURCE : ELEMENT_CLICK_POINT_SOURCE, verifySelection, verifyTarget);
  } finally { await pinned.dispose(); }
}

/** Replace the located native/contenteditable or EditContext buffer without retrying a dispatched action. */
export async function fillOnPage(page: Page | Frame, loc: Locator, value: string, verifyTarget?: () => Promise<void>): Promise<void> {
  const l = loc ?? {};
  const identities: PwLocator[] = [];
  if (l.testId) identities.push(page.getByTestId(l.testId));
  const roleOk = !!l.role && !isNonActionableRole(l.role) && l.role.toLowerCase() !== 'generic';
  const namedEditor = (l.role === 'textbox' || l.role === 'searchbox' || l.role === 'combobox')
    && !!l.name && !l.css && !l.xpath && !l.testId && !l.text;
  // A name copied from a draft may be long. Dropping it here would allow a different field to receive the edit.
  const exactNameOnly = !l.role && !!l.name && l.textExact && !l.css && !l.xpath && !l.testId && !l.text;
  const nameOk = !!l.name && !exactNameOnly && (namedEditor || !isNonActionableName(l.name));
  if (roleOk) {
    identities.push(page.getByRole(l.role as Parameters<Page['getByRole']>[0], {
      ...(nameOk ? { name: l.name, exact: l.textExact ?? false } : {}),
    }));
  } else if (nameOk) identities.push(page.getByLabel(l.name!, { exact: l.textExact ?? false }));
  if (l.text) identities.push(page.getByText(l.text, { exact: l.textExact ?? false }));
  const structural = l.css || l.xpath;
  const constrained = exactNameOnly || l.testId || (structural && (roleOk || l.name || l.text || (l.css && l.xpath)));
  // Only an unconstrained selector may resolve several descendants to one editing host.
  // Once a business identity is supplied there is no page-wide fallback.
  const scope = exactNameOnly ? page.locator(namedSubjects) : structural || l.testId ? actionScope(page, l) : undefined;
  const match = constrained ? visibleSubjectSource({ ...l, role: l.role || undefined, name: l.name || undefined }, 'FILL') : undefined;
  // Visible text and the field's name describe the same editing host, never alternatives.
  const candidates = scope ? [scope] : identities.length > 1
    ? [identities.reduce((left, right) => left.and(right))] : identities;

  // The renderer bag pins actual subjects during resolution without putting state on the application.
  const retained: import('playwright').JSHandle[] = [];
  try {
    const references = await page.evaluateHandle((): FillReferences => ({ targets: [], fields: [] }));
    retained.push(references);
    if (namedEditor) {
      // A rich textbox can be named in the snapshot by its own rendered prompt or current draft.
      // Pin that exact editing host; text elsewhere on the page does not identify an editor.
      const identity = { role: l.role, name: l.name, textExact: true };
      const source = elementOperationSource(identity, `
        if (!el || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el.editContext ||
          (el instanceof HTMLLabelElement && (el.control instanceof HTMLInputElement || el.control instanceof HTMLTextAreaElement))) return null;
        if (!el.isContentEditable || el.parentElement?.isContentEditable) throw new Error('FILL: 文本框自身不是独立的可编辑区域');
        return el;
      `, { modalScope: true, requireUnique: true, visibleSemanticOnly: true, includeEditContextOwner: true });
      const handle = await page.evaluateHandle<HTMLElement | null>(source);
      retained.push(handle);
      const editor = handle.asElement();
      if (editor) {
        // Playwright also recognizes native names the snapshot may not know (such as a field's placeholder).
        const { targets } = await resolveFillTargets(identities[0], references);
        if (targets.length > 1 || (targets.length === 1 &&
          !await targets[0].element.evaluate((node, pinned) => node === pinned, editor, { timeout: 1500 }))) {
          throw new Error('FILL: locator 无法确定唯一编辑目标，请补充名称或定位信息');
        }
        await fillPinnedDraft(editor, identity, value, verifyTarget);
        return;
      }
    }
    let lastErr: unknown;
    let chosen: (FillTarget & { candidate: PwLocator }) | undefined;
    for (const candidate of candidates) {
      let resolution: FillResolution;
      try {
        resolution = await resolveFillTargets(candidate, references, match);
      } catch (error) {
        // A known structural EditContext must not become a different input when an app unmounts it.
        if (scope) throw error;
        // Read-only resolution may try another representation before a target is identified.
        lastErr = error;
        continue;
      }
      let targets = resolution.targets;
      // A blocked structural target must not fall through to a similarly named field in the dialog.
      if (!targets.length && resolution.blockedByModal) throw new Error('FILL: ' + MODAL_BLOCKED);
      if (targets.length === 0 && structural && resolution.refusedZeroEditContext) {
        // A known local input was refused; its text must never be redirected to a same-name Chat field.
        throw new Error('FILL: 已定位的 EditContext 编辑区域不可操作，拒绝改填其它目标');
      }
      if (targets.length === 0) continue;
      // A duplicated key may now have only one unblocked peer. Keep the other clues before choosing it.
      let narrowed = candidate;
      if (targets.length > 1 || (resolution.blockedByModal && identities.some(identity => identity !== candidate))) {
        for (const identity of identities) if (identity !== candidate) narrowed = narrowed.and(identity);
        const scoped = await resolveFillTargets(narrowed, references);
        targets = scoped.targets;
        if (!targets.length && (scoped.blockedByModal || resolution.blockedByModal)) throw new Error('FILL: ' + MODAL_BLOCKED);
        if (targets.length !== 1) throw new Error('FILL: locator 无法确定唯一编辑目标，请补充名称或定位信息');
      }
      // Keep the complete query, not just its nth result. A new match must not go unnoticed.
      chosen = { ...targets[0], candidate: narrowed };
      break;
    }
    if (!chosen) throw lastErr instanceof Error ? lastErr : new Error('FILL: 未找到可填充元素，请核实 locator');

    // A focus handler can rename the same input or mount another copy of the row.
    const verifySelection = match && scope ? async () => {
      if (verifyTarget) await verifyTarget();
      const same = await scope.evaluateAll((nodes, { source, state }) => {
        const editor = state.fields[0] ?? state.targets[0]?.host;
        const subject = (0, eval)(source)(nodes, editor);
        return !!editor && subject === state.subject && state.hostOf?.(subject) === editor;
      }, { source: match, state: references });
      if (!same) throw new Error('FILL: 定位所指的编辑对象已变化');
    } : verifyTarget;

    // Commit to one located target before dispatch. A rejected action can already have changed the app.
    if (chosen.kind === 'native') {
      const field = await references.evaluateHandle((state, index) => state.fields[index], chosen.referenceIndex!);
      retained.push(field);
      await fillPinnedField(field, value, verifySelection, { identity: l, subject: references });
      return;
    }
    if (chosen.referenceIndex === undefined) throw new Error('FILL: 未保留原 EditContext 编辑目标');
    const reference = await references.evaluateHandle((state, index) => state.targets[index], chosen.referenceIndex);
    retained.push(reference);
    const hostHandle = await reference.evaluateHandle((state) => state.host);
    retained.push(hostHandle);
    const host = hostHandle.asElement();
    if (!host) throw new Error('FILL: 原 EditContext 宿主已失效');
    const ownerRequired = chosen.renderedOwner === true;
    const keyboard = 'keyboard' in page ? page.keyboard : page.page().keyboard;
    let phase = '聚焦准备';
    try {
      const source = editContextSelectionSource(l, value, ownerRequired, checkFillEditContext.toString());
      const selection = await reference.evaluateHandle((ref, { source, state }) =>
        (0, eval)(source)(ref, state) as EditContextSelection, { source, state: references });
      retained.push(selection);
      await host.focus();
      await verifyTarget?.();
      phase = '交换缓冲选择';
      await chosen.candidate.evaluateAll((nodes, pinned) => pinned.verify(nodes, true), selection);
      // Select the application's own model as well as the exchange buffer; neither is a full-model readback.
      phase = '原生全选准备';
      await keyboard.press('ControlOrMeta+A');
      await verifyTarget?.();
      const release = () => selection.evaluate(pinned => pinned.release());
      try {
        await chosen.candidate.evaluateAll((nodes, pinned) => pinned.verify(nodes, false), selection);
        phase = '文本派发';
        if (value === '') await keyboard.press('Backspace');
        else await keyboard.insertText(value);
      } catch (error) {
        await release().catch(() => undefined);
        throw error;
      }
      await release();
      phase = '派发后身份确认';
      if (!(await reference.evaluate(checkFillEditContext, { ownerRequired, identityOnly: true }))) {
        throw new Error('原宿主、EditContext 或编辑区域已失效，执行结果未确认');
      }
    } catch (error) {
      throw new Error(`FILL: ${phase}失败，未重试: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  } finally {
    // Releasing remote references must not replace the original preparation/action failure.
    await Promise.allSettled(retained.map((handle) => handle.dispose()));
  }
}

type EditContextBuffer = { text: string; updateSelection(start: number, end: number): void };
type FillReference = { host: Element; context: EditContextBuffer; owner: Element | null; document: Document };
type FillReferences = { subject?: Element; targets: FillReference[]; fields: HTMLElement[]; hostOf?: (node: Element) => Element | undefined };
type FillTarget = { element: PwLocator; kind: 'native' | 'edit-context'; renderedOwner?: true; referenceIndex?: number };
type FillResolution = { targets: FillTarget[]; refusedZeroEditContext: boolean; blockedByModal: boolean };

/** Preserve an identified EditContext's read failure across the candidate-fallback boundary. */
class EditContextReadError extends Error {
  constructor(cause: unknown) {
    super(`FILL: 已定位的 EditContext 读取失败: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/** Self-contained renderer check, also reused while a pending beforeinput can still be cancelled. */
function checkFillEditContext(subject: Element | FillReference, options: {
  ownerRequired: boolean; zeroWidthOnly?: boolean; identityOnly?: boolean;
}): boolean {
  if (!subject) return false;
  const reference = subject instanceof Element ? undefined : subject;
  const host = (reference ? reference.host : subject) as HTMLElement & { editContext?: EditContextBuffer };
  const context = host.editContext;
  if (!context || typeof context.text !== 'string' || typeof context.updateSelection !== 'function') return false;
  if (!host.isConnected || (reference && (context !== reference.context || host.ownerDocument !== reference.document))) return false;
  if (options.zeroWidthOnly && host.getBoundingClientRect().width !== 0) return false;

  let owner: HTMLElement | null = null;
  let localAncestors = true;
  let current: HTMLElement | null = host;
  while (current) {
    // An outer visible code region cannot make a hidden, disabled or readonly input legitimate.
    if (!options.identityOnly) {
      if (current.hidden || current.hasAttribute('inert') || current.hasAttribute('disabled') || current.hasAttribute('readonly')) return false;
      if ((current.getAttribute('aria-hidden') || '').toLowerCase() === 'true'
        || (current.getAttribute('aria-disabled') || '').toLowerCase() === 'true'
        || (current.getAttribute('aria-readonly') || '').toLowerCase() === 'true') return false;
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
        || style.opacity === '0' || style.getPropertyValue('content-visibility') === 'hidden') return false;
    }
    if (localAncestors && !owner && current !== host && (current.getAttribute('role') || '').toLowerCase() === 'code') owner = current;
    if (current.parentElement) current = current.parentElement;
    else {
      // Cross a ShadowRoot only to enforce outer restrictions, never to find an unrelated owner.
      const root = current.getRootNode();
      current = root instanceof ShadowRoot ? root.host as HTMLElement : null;
      localAncestors = false;
    }
  }
  if (reference && owner !== reference.owner) return false;
  if (!options.identityOnly) {
    const rendered = options.ownerRequired ? owner : host;
    if (!rendered) return false;
    const rect = rendered.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
  }
  return true;
}

/** Resolve and deduplicate editing hosts in one read; several matching child spans can share one editor. */
async function resolveFillTargets(candidate: PwLocator, references: import('playwright').JSHandle<FillReferences>, match?: string): Promise<FillResolution> {
  const resolved = await candidate.evaluateAll((nodes, { state, scope, match }) => {
    state.subject = match ? (0, eval)(match)(nodes) : undefined;
    state.targets = [];
    state.fields = [];
    const modal = (0, eval)(scope)(document);
    let blockedByModal = false;
    // Unnamed callbacks stay self-contained when tsx serializes this function for the renderer.
    // A named local arrow would reference esbuild's Node-side __name helper in browser code.
    const editor = {
      resolve(node: Element, index: number) {
        let current: HTMLElement | null = node as HTMLElement;
        const blocked = !!current.closest('[aria-hidden="true"], [inert]');
        let depth = 0;
        while (current) {
          const context = (current as HTMLElement & { editContext?: { text: string; updateSelection?: unknown } }).editContext;
          if (context && typeof context.text === 'string' && typeof context.updateSelection === 'function') {
            return { host: current, context, index, depth, kind: 'edit-context' as const, blocked, zeroWidth: current.getBoundingClientRect().width === 0 };
          }
          const tag = current.tagName;
          if (tag === 'INPUT' || tag === 'TEXTAREA') return { host: current, index, depth, kind: 'native' as const, blocked, zeroWidth: false };
          // Playwright fills an associated input when the locator names its label.
          const control = tag === 'LABEL' ? (current as HTMLLabelElement).control : null;
          if (control?.tagName === 'INPUT' || control?.tagName === 'TEXTAREA') return { host: control, index, depth, kind: 'native' as const, blocked, zeroWidth: false };
          if (current.isContentEditable) {
            while (current.parentElement?.isContentEditable) {
              current = current.parentElement;
              depth++;
              const parentContext = (current as HTMLElement & { editContext?: { text: string; updateSelection?: unknown } }).editContext;
              if (parentContext && typeof parentContext.text === 'string' && typeof parentContext.updateSelection === 'function') {
                return { host: current, context: parentContext, index, depth, kind: 'edit-context' as const, blocked, zeroWidth: current.getBoundingClientRect().width === 0 };
              }
            }
            return { host: current, index, depth, kind: 'native' as const, blocked, zeroWidth: false };
          }
          current = current.parentElement;
          depth++;
        }
        return null;
      },
    };
    // The selected label or descendant can survive while its actual editing host changes.
    // Retain this exact resolver with the short-lived renderer references for the focus check.
    state.hostOf = node => editor.resolve(node, 0)?.host;
    const matches = nodes.map((node, index) =>
      match && node !== state.subject ? null : editor.resolve(node, index));
    const hosts = new Set<Element>();
    let refusedZeroEditContext = false;
    const unique: Array<{ index: number; depth: number; kind: 'native' | 'edit-context'; zeroWidth: boolean; referenceIndex?: number }> = [];
    for (const target of matches) {
      if (!target) continue;
      if (!modal.allows(target.host) || !modal.allows(nodes[target.index])) {
        blockedByModal = true;
        continue;
      }
      if (target.blocked) {
        if (target.kind === 'edit-context' && target.zeroWidth) refusedZeroEditContext = true;
        continue;
      }
      if (hosts.has(target.host)) continue;
      hosts.add(target.host);
      let referenceIndex: number | undefined;
      if (target.kind === 'edit-context') {
        let owner: HTMLElement | null = target.host.parentElement;
        while (owner && (owner.getAttribute('role') || '').toLowerCase() !== 'code') owner = owner.parentElement;
        referenceIndex = state.targets.length;
        state.targets.push({ host: target.host, context: target.context as EditContextBuffer, owner, document: target.host.ownerDocument });
      } else {
        referenceIndex = state.fields.length;
        state.fields.push(target.host as HTMLElement);
      }
      unique.push({ index: target.index, depth: target.depth, kind: target.kind, zeroWidth: target.zeroWidth, referenceIndex });
    }
    return { unique, refusedZeroEditContext, blockedByModal };
  }, { state: references, scope: MODAL_SCOPE_SOURCE, match });
  const targets: FillTarget[] = [];
  let refusedZeroEditContext = resolved.refusedZeroEditContext;
  for (const match of resolved.unique) {
    const element = candidate.nth(match.index);
    const target = match.depth === 0 ? element : element.locator(`xpath=${Array(match.depth).fill('..').join('/')}`);
    try {
      if (await target.isVisible()) targets.push({ element: target, kind: match.kind, referenceIndex: match.referenceIndex });
      else if (match.kind === 'edit-context' && await target.evaluate(checkFillEditContext, { ownerRequired: true, zeroWidthOnly: true })) {
        targets.push({ element: target, kind: match.kind, renderedOwner: true, referenceIndex: match.referenceIndex });
      }
      else if (match.kind === 'edit-context' && match.zeroWidth) refusedZeroEditContext = true;
    } catch (error) {
      // Metadata already identified this host; a failed live read is not evidence that it never existed.
      if (match.kind === 'edit-context') throw new EditContextReadError(error);
      throw error;
    }
  }
  return { targets, refusedZeroEditContext, blockedByModal: resolved.blockedByModal };
}

/**
 * 将 Locator 转为可在 evaluate 内 querySelector 使用的 CSS 选择器（方案 C）。
 * 与 resolveLocator 优先级一致：语义 role/name/text 退化为属性选择器。
 * 返回 { selector, useXpath }：xpath 走 document.evaluate，其余走 querySelector。
 */
export function locatorToSelector(loc: Locator): { selector: string; useXpath: boolean } {
  if (loc.xpath) {
    return { selector: loc.xpath, useXpath: true };
  }
  if (loc.css) {
    return { selector: loc.css, useXpath: false };
  }
  if (loc.testId) {
    return { selector: `[data-testid="${cssEscape(loc.testId)}"]`, useXpath: false };
  }
  const attrs: string[] = [];
  if (loc.role && !isNonActionableRole(loc.role)) attrs.push(`[role="${cssEscape(loc.role)}"]`);
  if (loc.name) {
    const exact = loc.textExact ?? false;
    attrs.push(
      exact
        ? `[aria-label="${cssEscape(loc.name)}"]`
        : `[aria-label*="${cssEscape(loc.name)}"],[name*="${cssEscape(loc.name)}"]`,
    );
  }
  if (loc.text) {
    // 文本匹配在 evaluate 内用 :scope 不可靠，交给调用方用 innerText 二次过滤；
    // 这里退化为含该文本属性的近似（多数场景 name/role 已足够）。
    attrs.push(`[aria-label*="${cssEscape(loc.text)}"]`);
  }
  if (attrs.length === 0) {
    throw new Error('LOCATOR_EMPTY: 无法转为选择器，请补充 role/name/testId/css/xpath');
  }
  return { selector: attrs.join(''), useXpath: false };
}

function cssEscape(s: string): string {
  return s.replace(/["\\]/g, '\\$&');
}
