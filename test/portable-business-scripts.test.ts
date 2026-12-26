import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { importScript } from '../src/script/io';
import type { Assertion, Locator, Step } from '../src/types/step';
import { JSDOM, type TestDom } from './helpers/dom';

let window: TestDom['window'];

beforeEach(() => {
  window = new JSDOM('<main></main>', { runScripts: 'outside-only' }).window;
  // Probes only resolve declarative actions. Expressions may not dispatch any.
  for (const type of ['click', 'input', 'change', 'submit']) {
    window.document.addEventListener(type, () => { window.document.body.dataset.unexpected = type; }, true);
  }
  window.Element.prototype.checkVisibility = function () { return !this.closest('[hidden]'); };
  window.Element.prototype.getBoundingClientRect = function () {
    return this.checkVisibility() ? new window.DOMRect(0, 0, 100, 24) : new window.DOMRect();
  };
  // Fixture lines are explicit. Hidden siblings never contribute rendered text.
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
    get(this: HTMLElement): string {
      return [...this.childNodes].map(node => node instanceof window.HTMLElement
        ? node.hidden ? '' : node.innerText : node.textContent).join('');
    },
  });
});
afterEach(() => window.close());

function matches(locator: Locator) {
  const doc = window.document;
  const candidates = locator.xpath
    ? doc.evaluate(locator.xpath, doc, null, window.XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null)
    : undefined;
  const nodes = candidates
    ? Array.from({ length: candidates.snapshotLength }, (_, i) => candidates.snapshotItem(i) as HTMLElement)
    : [...doc.querySelectorAll<HTMLElement>('*')];
  const same = (s: string, expected?: string) => expected === undefined ||
    (locator.textExact ? s.trim() === expected : s.includes(expected));
  return nodes.filter(node => {
    const role = node.getAttribute('role') ?? (node.matches('button') ? 'button' : undefined);
    return (!locator.css || node.matches(locator.css))
      && (!locator.role || role === locator.role) && (!locator.testId || node.dataset.testid === locator.testId)
      && same(node.getAttribute('aria-label') ?? node.innerText, locator.name) && same(node.innerText, locator.text);
  });
}

function passes(condition: Assertion) {
  if (condition.kind === 'expr') {
    const before = window.document.body.innerHTML;
    const values = () => [...window.document.querySelectorAll('input')].map(field => field.value);
    const drafts = values();
    const ok = window.eval(condition.value!);
    expect(window.document.body.dataset.unexpected).toBeUndefined();
    expect(values()).toEqual(drafts);
    expect(window.document.body.innerHTML).toBe(before);
    return Boolean(ok);
  }
  if (condition.kind === 'exists') return matches(condition.locator!).length > 0;
  const nodes = condition.locator ? matches(condition.locator).filter(node => node.checkVisibility()) : [window.document.body];
  if (condition.kind === 'visible') return !!condition.locator && nodes.length > 0;
  if (condition.kind === 'textContains') return nodes.length === 1 && nodes[0].innerText.includes(condition.value!);
  throw new Error('未覆盖条件 ' + condition.kind);
}

// One DOM per target and action boundary. Only a unique match advances to the
// next fixture. A failed guard must stop before the forbidden action, even if a
// later check would also fail. No retries, real clipboard or network access.
type View = Record<string, string>;
function probe(group: Step, ...views: View[]) {
  const actions: string[] = [];
  function visit(step: Step): boolean {
    if (step.control?.kind === 'sequence') return step.children!.every(visit);
    const html = views[actions.length]?.[String(step.target)];
    if (html === undefined) throw new Error('未预期的操作或页面 ' + step.id + ' @ ' + step.target);
    window.document.querySelector('main')!.innerHTML = html;
    for (const field of window.document.querySelectorAll<HTMLInputElement>('input[data-live]')) {
      field.value = field.dataset.live!;
    }
    if (step.control?.kind === 'if') {
      const branch = step.children![passes(step.control.condition!) ? 0 : 1];
      return branch === undefined || visit(branch);
    }
    if (step.type === 'waitUntil') return passes(step.params!.assertion!);
    if (step.type === 'assert') return passes((step.expect ?? step.params?.assertion)!);
    if (step.type !== 'click' && step.type !== 'fill') throw new Error('未预期动作 ' + step.type);
    const resolve = () => matches(step.locator!).filter(node => node.checkVisibility());
    const nodes = resolve();
    if (nodes.length !== 1) return false;
    const node = nodes[0];
    // A title click bubbles to its row. Hovering the title also hides the row's
    // date, so re-resolve the original target, not just its owning action.
    const owner = step.type === 'click' ? node.closest<HTMLElement>('[data-action]') ?? node : node;
    const date = owner.querySelector('[data-hide-on-hover]');
    if (date) {
      date.remove();
      const hovered = resolve();
      if (hovered.length !== 1 || hovered[0] !== node) return false;
    }
    actions.push((owner.dataset.action ?? node.outerHTML) + (step.type === 'fill' ? '=' + step.params?.value : ''));
    if (step.expect) {
      window.document.querySelector('main')!.innerHTML = views[actions.length][String(step.target)];
      return passes(step.expect);
    }
    return true;
  }
  return { complete: group.children!.every(visit), actions };
}

function button(name: string, text = '') {
  return `<button data-action="${name}" aria-label="${name}">${text}</button>`;
}

// Rebind every stage, including negative cases, to an independent session and document.
describe.each([
  {
    host: 'current-host', chat: 'current-chat', cloud: 'current-cloud-file',
    caseId: 'WB-PORTABLE-89', nearId: 'WB-PORTABLE-88', title: '样本室任务 89',
  },
  {
    host: 'desktop-372', chat: 'conversation-808', cloud: 'online-doc-614',
    caseId: 'WB-ARCHIVE-157', nearId: 'WB-ARCHIVE-158', title: '归档核对任务 157',
  },
])('可移植业务稿 $caseId', ({ host, chat, cloud, caseId, nearId, title }) => {
  const word = caseId + '-样本室月报.docx';
  const old = word.replace(caseId, 'WB-OLD-43');

  function groups(name: string, count: number) {
    const path = new URL('../examples/' + name + '.script.json', import.meta.url);
    expect(existsSync(path), '缺少可导入的业务模板 ' + name).toBe(true);
    const json = readFileSync(path, 'utf8')
      .replaceAll('{{HOST_TARGET_ID}}', host).replaceAll('{{CHAT_TARGET_ID}}', chat)
      .replaceAll('{{CLOUD_FILE_TARGET_ID}}', cloud)
      .replaceAll('{{CASE_ID}}', caseId).replaceAll('{{TASK_TITLE}}', title);
    expect(json).not.toMatch(/\{\{[A-Z_]+\}\}|https?:\/\//i);
    const script = importScript(json);
    expect(script.schema).toBe('electron-auto-test/step/v2');
    expect(script.steps).toHaveLength(count);
    for (const group of script.steps) {
      expect(group.control?.kind).toBe('sequence');
      expect(group.control?.name?.trim()).toBeTruthy();
      expect(group.children?.length).toBeGreaterThan(0);
    }
    return script.steps;
  }

  const history = () => groups('codebuddy-history', 3);
  const library = () => groups('workbuddy-library-access', 7);

  describe('CodeBuddy history', () => {
    const home = button('History') + button('History settings');
    const closed = button('Switch buddy') + button('Send');
    const heading = '<div>History</div>\n';
    const drawer = heading + button('Refresh') + button('Refresh all') + button('Import Conversation') +
      button('Close') + button('Close all');
    it('opens on the host, checks the chat drawer, refreshes once and returns to chat', () => {
      const [open, refresh, close] = history();
      expect(probe(open, { [host]: home, [chat]: closed }, { [chat]: drawer }))
        .toEqual({ complete: true, actions: ['History'] });
      expect(probe(refresh, { [chat]: drawer }, { [chat]: drawer }))
        .toEqual({ complete: true, actions: ['Refresh'] });
      expect(probe(close, { [chat]: drawer }, { [chat]: closed }))
        .toEqual({ complete: true, actions: ['Close'] });
    });
    it('requires the title, import control and restored conversation tools at their respective stages', () => {
      const [open, refresh, close] = history();
      expect(probe(open, { [host]: home, [chat]: drawer })).toEqual({ complete: false, actions: [] });
      expect(probe(open, { [host]: home, [chat]: closed }, { [chat]: drawer.replace(heading, '') }))
        .toEqual({ complete: false, actions: ['History'] });
      expect(probe(refresh, { [chat]: drawer }, { [chat]: drawer.replace(button('Import Conversation'), '') }))
        .toEqual({ complete: false, actions: ['Refresh'] });
      for (const remaining of [heading + closed, button('Send')]) {
        expect(probe(close, { [chat]: drawer }, { [chat]: remaining })).toEqual({ complete: false, actions: ['Close'] });
      }
    });
  });

  const onHost = (html: string): View => ({ [host]: html });
  const tab = '<button role="tab" data-action="资料库">资料库</button>';
  const surface = tab.replace('role=', 'aria-selected="true" role=') +
    '<div data-testid="library-file-drop-surface"><a data-action="我的资料">我的资料</a>\n' +
    button('搜索') + '</div>';
  const navigation = [onHost(tab), onHost(surface)];
  const searched = ['资料库', '搜索'];
  const searchActions = [...searched, 'query=' + word];
  const empty = '<input type="text" data-action="query" placeholder="搜索文件">';
  function search(result = '最近浏览', field = empty) {
    return onHost(surface + '<input placeholder="搜索文件"><div role="dialog">' +
      field + '\n' + button('关闭窗口') + '\n' + result + '</div>');
  }
  function row(name: string, code: string, date = '') {
    return `<div role="option" data-action="${name}">${name}\n${date}我的资料\n样本室月报 ## 代号：${code}</div>`;
  }
  const own = row(word, caseId, '今天 12:45\n');
  const other = row(old, 'WB-OLD-43');
  const near = row(word.replace(caseId, nearId), nearId, '今天 12:40\n');
  function results(rows: string, count = 1, query = word) {
    return search('搜索结果 (' + count + ')\n' + rows, empty.replace('<input', `<input data-live="${query}"`));
  }

  describe('WorkBuddy personal library', () => {
    it('protects drafts and contact lookup in both searches', () => {
      const [before, , after] = library();
      for (const stage of [before, after]) {
        expect(probe(stage, onHost(tab), onHost(surface.replace('<a ', '<a hidden '))))
          .toEqual({ complete: false, actions: ['资料库'] });
        for (const field of [empty.replace('<input', '<input data-live="原查询"'), empty + empty,
          empty.replace('搜索文件', '搜索联系人'), empty.replace('<input', '<input disabled')]) {
          expect(probe(stage, ...navigation, search('最近浏览', field))).toEqual({ complete: false, actions: searched });
        }
      }
    });
    it('confirms an unrelated completed result before upload and refuses an existing file or an incomplete search', () => {
      const [before] = library();
      const lookup = (view: View) => probe(before, ...navigation, search(), view, onHost(surface));
      expect(lookup(results(other))).toEqual({ complete: true, actions: [...searchActions, '关闭窗口'] });
      for (const view of [results(own), results(other, 2), results(other, 1, old), results(other + '\n加载中…')]) {
        expect(lookup(view)).toEqual({ complete: false, actions: searchActions });
      }
    });
    it('opens only the matching personal result with its own body code, with or without an inline date', () => {
      const [, , find] = library();
      const lookup = (view: View) => probe(find, ...navigation, search(), view, onHost(surface));
      for (const current of [own, row(word, caseId)]) {
        expect(lookup(results(current))).toEqual({ complete: true, actions: [...searchActions, word] });
        expect(lookup(results(near + current, 2))).toEqual({ complete: true, actions: [...searchActions, word] });
      }
      for (const view of [results(own, 2), results(own + '\n加载中…'), results(own + own, 2),
        results(row(word + '.bak', caseId)), results(row(word, 'WB-OLD-43')),
        results(row(word, 'WB-OLD-43') + row(old, caseId), 2),
        results(row(word, 'WB-OLD-43') + '<aside>样本室月报 ## 代号：' + caseId + '</aside>'),
        results(own.replace('我的资料', '团队资料')), results(other), results(own, 1, old)]) {
        expect(lookup(view)).toEqual({ complete: false, actions: searchActions });
      }
    });

    it('never opens a background backup when the verified search option has a separate action label', () => {
      const [, , find] = library();
      for (const current of [own, row(word, caseId)]) {
        const dialog = results(current.replace('role="option"', 'role="option" aria-label="打开文档"'))[host];
        const backup = word + '.bak';
        for (const label of [backup, word]) {
          const decoy = row(backup, caseId).replace('role="option"', `role="option" aria-label="${label}"`);
          const view = onHost(`<aside>${decoy}</aside>` + dialog);
          const result = probe(find, ...navigation, search(), view, onHost(surface));
          expect([
            { complete: true, actions: [...searchActions, word] },
            { complete: false, actions: searchActions },
          ]).toContainEqual(result);
        }
      }
    });

    it('uses the task artifact, active preview and file toolbar, never a neighboring upload menu', () => {
      const [, upload] = library();
      const task = `<div role="button" data-action="task"><span>${title}</span><span data-hide-on-hover>今天 12:45</span></div>`;
      const otherTask = task.replace('data-action="task"', 'data-action="other-task"').replace(title, title + '旧');
      const list = button('查看所有产物 (2)', '查看所有产物 (2)');
      const file = `<div role="button" data-action="file">${word}</div>`;
      const uploadButton = '<div role="button" data-action="upload" aria-label="上传到云端"></div>';
      const menu = '<div role="menu"><div role="menuitem" data-action="library">资料库</div></div>';
      // The agent checks the canvas in an MCP screenshot before this stage.
      // A working preview need not expose the document body as DOM text.
      const preview = (popup = '', name = word, body = '<canvas></canvas>') => `<div role="tab" aria-selected="true" title="${name}">${name}</div>
      <section><div><span>${button('分享 ' + word)}</span><span>${uploadButton}${popup}</span></div>
      <div>${body}</div></section>`;
      const start = [onHost(otherTask + task), onHost(task + list), onHost(list + file)];
      const opened = ['task', '查看所有产物 (2)', 'file'];
      for (const rows of [otherTask, task + task]) {
        expect(probe(upload, onHost(rows))).toEqual({ complete: false, actions: [] });
      }
      expect(probe(upload, ...start, onHost(preview()), onHost(preview(menu)), onHost('正在上传到资料库…')))
        .toEqual({ complete: true, actions: [...opened, 'upload', 'library'] });
      const stale = '样本室月报 ## 代号：' + caseId;
      const expired = '<p>文件出错或已被删除</p>';
      for (const invalid of [preview('', old), preview('', word, expired), preview('', word, stale + expired),
        preview('', word, expired) + '<aside>' + stale + '</aside>',
        preview().replace('aria-selected="true"', 'aria-selected="false"')]) {
        expect(probe(upload, ...start, onHost(invalid))).toEqual({ complete: false, actions: opened });
      }
      expect(probe(upload, ...start, onHost(preview()), onHost(preview() + '<aside>' + menu + '</aside>')))
        .toEqual({ complete: false, actions: [...opened, 'upload'] });
      // The original toolbar and its menu can outlive the active file.
      for (const [reason, changed] of [
        ['文件已替换', preview(menu, old)],
        ['预览已失效', preview(menu, word, expired)],
        ['页签未激活', preview(menu).replace('aria-selected="true"', 'aria-selected="false"')],
      ]) {
        expect.soft(probe(upload, ...start, onHost(preview()), onHost(changed), onHost('正在上传到资料库…')), reason)
          .toEqual({ complete: false, actions: [...opened, 'upload'] });
      }
    });
  });

  const privateScope = '仅协作者';
  const linkScope = '互联网获得链接的人';
  const scopeButton = '访问权限范围';
  const receipt = '<div role="status">链接已复制</div>';
  const cloudFile = `<div>我的资料 / ${word}</div>\n${button('在线版本')}${button('分享')}`;
  const onCloud = (html: string): View => ({ [cloud]: html });
  const fileOnly = onCloud(cloudFile);
  const choices = `<div role="menu" id="scopes" aria-labelledby="scope">
  <div role="menuitem" data-action="${privateScope}">${privateScope}</div>
  <div role="menuitem" data-action="${linkScope}">${linkScope}</div></div>`;

  function panel(scope = privateScope, menu = '') {
    const rights = scope === privateScope ? '其他人需申请权限' : button('获得链接的人权限', '可查看');
    return cloudFile + `<div role="dialog">分享\n${word}\n资料库 / 我的资料\n
    ${button('邀请协作者', '邀请协作者')}\n访问权限\n${button('查看 1 位协作成员')}
    <button id="scope" data-action="${scopeButton}" aria-label="${scopeButton}" aria-haspopup="menu"
      aria-expanded="${!!menu}" ${menu ? 'aria-controls="scopes"' : ''}>${scope}</button>
    ${rights}\n${button('复制链接', '复制链接')}${button('关闭')}</div>` + menu;
  }
  const restricted = onCloud(panel());
  const accessible = onCloud(panel(linkScope));
  const grantMenu = onCloud(panel(privateScope, choices));
  const revokeMenu = onCloud(panel(linkScope, choices));

  describe('WorkBuddy single-file access', () => {
    it('does not authorize a backup or a document quoting the requested personal path in its body', () => {
      const [, , , grant, copy] = library();
      const path = '我的资料 / ' + word;
      for (const heading of [
        `<div>${path}.bak</div>`,
        `<div>我的资料 / ${old}</div><p>正文引用：${path}，请复核。</p>`,
        `<div>我的资料 / ${old}</div>\n<article>引用文件\n<div>${path}</div>\n请复核。</article>`,
      ]) {
        const changed = (html: string) => onCloud(html.replace(`<div>${path}</div>`, heading));
        // Even a surviving panel for the intended file cannot prove the current document identity.
        expect.soft(probe(grant, changed(cloudFile), restricted, grantMenu, accessible), heading)
          .toEqual({ complete: false, actions: [] });
        // The document can switch while the original permission menu stays open.
        expect.soft(probe(grant, fileOnly, restricted, changed(panel(privateScope, choices)), accessible), heading)
          .toEqual({ complete: false, actions: ['分享', scopeButton] });
        expect.soft(probe(copy, changed(panel(linkScope)), changed(panel(linkScope) + receipt)), heading)
          .toEqual({ complete: false, actions: [] });
      }
    });

    it('rejects a backup filename in the share panel before changing permissions or copying', () => {
      const [, , , grant, copy] = library();
      const backup = (html: string) => onCloud(html.replace('\n' + word, '\n' + word + '.bak'));
      expect(probe(grant, fileOnly, backup(panel()), grantMenu, accessible))
        .toEqual({ complete: false, actions: ['分享'] });
      expect(probe(grant, fileOnly, restricted, backup(panel(privateScope, choices)), accessible))
        .toEqual({ complete: false, actions: ['分享', scopeButton] });
      expect(probe(copy, backup(panel(linkScope)), accessible)).toEqual({ complete: false, actions: [] });
    });

    it('changes the original collaborator scope only in the identified cloud file and its own share panel', () => {
      const [, , , grant] = library();
      expect(probe(grant, fileOnly, restricted, grantMenu, accessible))
        .toEqual({ complete: true, actions: ['分享', scopeButton, linkScope] });
      for (const wrong of [cloudFile.replace(word, old), cloudFile.replace('我的资料', '团队资料')]) {
        expect(probe(grant, onCloud(wrong))).toEqual({ complete: false, actions: [] });
      }
      for (const wrong of [panel(linkScope), panel().replace('\n' + word, '\n' + old),
        panel().replace('资料库 / 我的资料', '资料库 / 团队资料'),
        panel().replace('访问权限\n', '访问权限\n' + button(scopeButton, privateScope))]) {
        expect(probe(grant, fileOnly, onCloud(wrong))).toEqual({ complete: false, actions: ['分享'] });
      }
    });

    it('rejects an unrelated or ambiguously owned permission menu in either direction', () => {
      const [, , , grant, , restore] = library();
      for (const wrong of [choices.replace('id="scopes"', 'id="contacts"'),
        choices.replace('aria-labelledby="scope"', 'aria-labelledby="other-file"'), choices + choices]) {
        expect(probe(grant, fileOnly, restricted, onCloud(panel(privateScope, wrong))))
          .toEqual({ complete: false, actions: ['分享', scopeButton] });
        expect(probe(restore, accessible, onCloud(panel(linkScope, wrong))))
          .toEqual({ complete: false, actions: [scopeButton] });
      }
    });

    it('requires view-only access before copying once and a visible, new copy receipt afterwards', () => {
      const [, , , , copy] = library();
      const linked = panel(linkScope);
      expect(probe(copy, accessible, onCloud(linked + receipt))).toEqual({ complete: true, actions: ['复制链接'] });
      for (const wrong of [panel(), linked.replace('可查看', '可编辑'), linked.replace('\n' + word, '\n' + old),
        linked.replace('资料库 / 我的资料', '资料库 / 团队资料'), linked + receipt,
        linked.replace('aria-label="复制链接"', 'aria-label="复制链接给联系人"')]) {
        expect(probe(copy, onCloud(wrong))).toEqual({ complete: false, actions: [] });
      }
      for (const missing of ['', '<div hidden>' + receipt + '</div>', '<p>链接已复制</p>', '<div role="status">复制失败</div>']) {
        expect(probe(copy, accessible, onCloud(linked + missing))).toEqual({ complete: false, actions: ['复制链接'] });
      }
    });

    it('copies only inside the file panel, even with an identically named control outside it', () => {
      const [, , , , copy] = library();
      const linked = panel(linkScope);
      const outside = '<aside><button data-action="outside" aria-label="复制链接">复制链接</button></aside>';
      for (const html of [outside + linked, linked + outside]) {
        expect(probe(copy, onCloud(html), onCloud(html + receipt))).toEqual({ complete: true, actions: ['复制链接'] });
        expect(probe(copy, onCloud(html.replace(button('复制链接', '复制链接'), ''))))
          .toEqual({ complete: false, actions: [] });
      }
    });

    it('requires a unique permission control both before copying and when accepting the receipt', () => {
      const [, , , , copy] = library();
      const linked = panel(linkScope);
      const view = button('获得链接的人权限', '可查看');
      for (const conflict of [button('获得链接的人权限', '可编辑'), button(scopeButton, privateScope)]) {
        for (const rights of [view + conflict, conflict + view]) {
          const ambiguous = linked.replace(view, rights);
          expect(probe(copy, onCloud(ambiguous))).toEqual({ complete: false, actions: [] });
          expect(probe(copy, accessible, onCloud(ambiguous + receipt)))
            .toEqual({ complete: false, actions: ['复制链接'] });
        }
      }
    });

    it('does not attribute a global copy receipt to a different file, location or permission', () => {
      const [, , , , copy] = library();
      const linked = panel(linkScope);
      for (const changed of [linked.replace('\n' + word, '\n' + old), linked.replaceAll(word, old),
        linked.replace('资料库 / 我的资料', '资料库 / 团队资料'), panel(), linked.replace('可查看', '可编辑'), cloudFile]) {
        expect(probe(copy, accessible, onCloud(changed + receipt)))
          .toEqual({ complete: false, actions: ['复制链接'] });
      }
    });

    it('restores from a fresh permission read even without a copy receipt, and skips an already private file', () => {
      const [, , , , , restore] = library();
      expect(probe(restore, restricted)).toEqual({ complete: true, actions: [] });
      for (const status of ['', receipt]) {
        expect(probe(restore, onCloud(panel(linkScope) + status), revokeMenu, restricted))
          .toEqual({ complete: true, actions: [scopeButton, privateScope] });
      }
      expect(probe(restore, accessible, revokeMenu, accessible))
        .toEqual({ complete: false, actions: [scopeButton, privateScope] });
      expect(probe(restore, onCloud(panel(linkScope).replace('\n' + word, '\n' + old))))
        .toEqual({ complete: false, actions: [] });
    });

    it('reopens the panel to check persisted collaborator-only access before closing it', () => {
      const [, , , , , , verify] = library();
      expect(probe(verify, restricted, fileOnly, restricted, fileOnly))
        .toEqual({ complete: true, actions: ['关闭', '分享', '关闭'] });
      expect(probe(verify, restricted, fileOnly, accessible))
        .toEqual({ complete: false, actions: ['关闭', '分享'] });
    });

    it('checks ownership at each action when reopening a private file', () => {
      const [, , , , , , verify] = library();
      const otherPanel = onCloud(panel().replace('\n' + word, '\n' + old));
      const otherFile = onCloud(cloudFile.replace(word, old));
      expect(probe(verify, otherPanel)).toEqual({ complete: false, actions: [] });
      expect(probe(verify, restricted, otherFile)).toEqual({ complete: false, actions: ['关闭'] });
      expect(probe(verify, restricted, fileOnly, otherPanel)).toEqual({ complete: false, actions: ['关闭', '分享'] });
    });
  });
});
