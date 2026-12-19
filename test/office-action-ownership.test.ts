import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JSDOM, type TestDom } from './helpers/dom';

const caseId = 'WB-MAY-54';
const word = caseId + '-样本室月报.docx';
const slides = caseId + '-样本室月报.pptx';

type Locator = { xpath?: string; css?: string; role?: string; name?: string; textExact?: boolean };
type Condition = { kind: string; value?: string; locator?: Locator };
type Step = {
  id: string; type: string; target?: string; locator?: Locator; expect?: Condition;
  params?: { assertion?: Condition; value?: string };
};

function example(name: string) {
  const json = readFileSync(new URL('../examples/workbuddy-' + name + '.script.json', import.meta.url), 'utf8');
  const { steps }: { steps: { id: string; children: Step[] }[] } = JSON.parse(
    json.replaceAll('{{CASE_ID}}', caseId).replaceAll('{{OUTPUT_DIR}}', 'D:/test-output'),
  );
  return (group: string) => steps.find(g => g.id === group)!.children;
}

const office = example('office-delivery');
const library = example('personal-library-and-link');
const create = library('create-file-link');
const settings = library('check-and-revoke-file-link');
let window: TestDom['window'];

beforeEach(() => {
  window = new JSDOM('<main></main>', { runScripts: 'outside-only' }).window;
  // These small fixtures use only the hidden attribute for visibility.
  window.Element.prototype.checkVisibility = function () { return !this.closest('[hidden]'); };
  window.Element.prototype.getBoundingClientRect = function () {
    return this.checkVisibility() ? new window.DOMRect(0, 0, 100, 24) : new window.DOMRect();
  };
  Object.defineProperty(window.HTMLElement.prototype, 'innerText', {
    get(this: HTMLElement) { return this.textContent; },
  });
});
afterEach(() => window.close());

function show(html: string) {
  window.document.querySelector('main')!.innerHTML = html;
}

function targets(locator: Locator) {
  const doc = window.document;
  if (locator.css) return [...doc.querySelectorAll(locator.css)].filter(e => e.checkVisibility());
  if (locator.role === 'button') {
    return [...doc.querySelectorAll('button')].filter(e => {
      const label = e.getAttribute('aria-label') ?? e.innerText;
      return e.checkVisibility() && (locator.textExact ? label === locator.name : label.includes(locator.name ?? ''));
    });
  }
  const matches = doc.evaluate(locator.xpath!, doc, null, window.XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
  return Array.from({ length: matches.snapshotLength }, (_, i) => matches.snapshotItem(i) as Element)
    .filter(e => e.checkVisibility());
}

function passes(step: Step) {
  return passesOn(step, '{{HOST_TARGET_ID}}');
}

function passesOn(step: Step, target: string) {
  expect(step.target, step.id).toBe(target);
  expect(['waitUntil', 'assert']).toContain(step.type);
  const test = (step.type === 'assert' ? step.expect : step.params?.assertion)!;
  if (test.kind === 'expr') return Boolean(window.eval(test.value!));
  const nodes = targets(test.locator!);
  if (test.kind === 'visible') return nodes.length > 0;
  if (test.kind === 'textContains') return nodes.some(node => node.textContent?.includes(test.value!));
  throw new Error('Unsupported condition ' + test.kind);
}

function between(steps: Step[], start: string, end: string) {
  const from = steps.findIndex(s => s.id === start);
  const to = steps.findIndex(s => s.id === end);
  expect(from).toBeGreaterThanOrEqual(0);
  expect(to).toBeGreaterThan(from + 1);
  return steps.slice(from + 1, to);
}

function checkAction(steps: Step[], action: string, expected: string | null, ready?: string) {
  const click = steps.find(s => s.id === action)!;
  expect(click).toMatchObject({ type: 'click', target: '{{HOST_TARGET_ID}}' });
  if (ready) {
    const guard = steps.find(s => s.id === ready)!;
    expect(steps.indexOf(guard)).toBeLessThan(steps.indexOf(click));
    expect.soft(passes(guard), ready).toBe(expected !== null);
  }
  const nodes = targets(click.locator!);
  expect.soft(nodes.length === 1 ? nodes[0].id : null, action).toBe(expected);
}

describe('WorkBuddy draft protection', () => {
  const generate = office('generate-report');
  const editor = (text: string) => `<div contenteditable="true" role="textbox">${text}</div>`;
  const send = '<button aria-label="发送" disabled>发送</button>';

  it('writes to the task editor and clicks the task Send button once', () => {
    const actions = generate.filter(s => s.type === 'fill' || s.type === 'click');
    expect(actions.map(s => s.id)).toEqual(['write-material', 'dispatch-once']);
    const write = actions[0];
    expect(write).toMatchObject({ type: 'fill', target: '{{HOST_TARGET_ID}}' });
    show('<input value="保留原备注">' + editor('') + send);
    const fields = targets(write.locator!);
    expect(fields).toHaveLength(1);
    expect(fields[0]).toBe(window.document.querySelector('[contenteditable]'));
    show(editor(write.params!.value!) + '<button>发送给联系人</button><button id="submit" aria-label="发送"></button>');
    checkAction(generate, 'dispatch-once', 'submit');
  });

  it('requires a single empty editor before filling even with Send disabled', () => {
    const guards = between(generate, 'selected-model', 'write-material');
    for (const body of [editor(''), editor('<p>用户的输入</p>'), editor('') + editor('别的草稿'), '']) {
      show(body + send);
      expect.soft(guards.every(passes), body).toBe(body === editor(''));
    }
  });

  it('does not treat a blank nested textbox as an empty editing host', () => {
    show('<div contenteditable="true"><p>尚未发出的采购草稿</p>' + editor('') + '</div>' + send);
    const guards = between(generate, 'selected-model', 'write-material');
    expect(guards.every(passes)).toBe(false);
    expect(window.document.querySelector('p')!.textContent).toBe('尚未发出的采购草稿');
  });

  it('only submits the full prompt written by this run', () => {
    const guards = between(generate, 'write-material', 'dispatch-once');
    const prompt = generate.find(s => s.id === 'write-material')!.params!.value!;
    expect(prompt).toContain(word);
    for (const text of [prompt, prompt.replaceAll(caseId, 'WB-OLD'), prompt + ' 同时分享给联系人']) {
      show(editor(text) + send.replace(' disabled', ''));
      expect.soft(guards.every(passes), text).toBe(text === prompt);
    }
    show(editor('别的草稿') + editor(prompt) + send.replace(' disabled', ''));
    expect(guards.every(passes)).toBe(false);
  });

  it('does not replace a live library search value, even if the HTML value is still blank', () => {
    const search = library('find-library-word');
    const guards = between(search, 'open-library-search', 'search-library-word');
    show('<input placeholder="搜索文件"><div role="dialog"><input placeholder="备注"><input id="query" placeholder="搜索文件"></div>');
    const write = search.find(s => s.id === 'search-library-word')!;
    expect(write).toMatchObject({ type: 'fill', target: '{{HOST_TARGET_ID}}', params: { value: word } });
    const field = window.document.querySelector<HTMLInputElement>('#query')!;
    const fields = targets(write.locator!);
    expect(fields).toHaveLength(1);
    expect(fields[0]).toBe(field);
    expect(guards.every(passes)).toBe(true);
    field.value = '我的其他查询';
    expect(guards.every(passes)).toBe(false);
    expect(field.value).toBe('我的其他查询');
  });

  it('does not enter the filename into a contact lookup when file search is missing', () => {
    const search = library('find-library-word');
    const guards = between(search, 'open-library-search', 'search-library-word');
    const write = search.find(s => s.id === 'search-library-word')!;
    show('<div role="dialog"><input type="search" placeholder="搜索联系人" aria-label="搜索联系人"></div>');
    expect.soft(guards.every(passes)).toBe(false);
    expect(targets(write.locator!).map(e => e.getAttribute('aria-label'))).toEqual([]);
  });
});

describe('WorkBuddy file menus', () => {
  function previewWord() {
    show(readFileSync(new URL('./fixtures/workbuddy-office-delivery.html', import.meta.url), 'utf8'));
    const doc = window.document;
    window.eval(doc.querySelector('script')!.textContent!);
    doc.dispatchEvent(new window.CustomEvent('deliver-file', { detail: { id: 'new-word', name: word } }));
    doc.querySelector<HTMLButtonElement>('#cards button')!.click();
    return doc;
  }

  it('recognizes the upload menu using aria-controls alone', () => {
    const doc = previewWord();
    const upload = library('upload-personal-word');
    checkAction(upload, 'open-upload-destinations', 'upload', 'find-cloud-upload');
    const trigger = doc.querySelector<HTMLButtonElement>('#upload')!;
    expect(trigger.matches('[aria-expanded],[aria-haspopup]')).toBe(false);
    trigger.click();
    const destination = doc.querySelector<HTMLButtonElement>('#destinations button')!;
    destination.id = 'library';
    checkAction(upload, 'choose-personal-library', 'library', 'find-library-destination');
  });

  it('attributes clicks to the menu used, including the other panel', () => {
    const doc = previewWord();
    doc.querySelector<HTMLButtonElement>('#share')!.click();
    const other = doc.querySelector<HTMLElement>('#other-menu [role=menuitem]')!;
    expect(other.checkVisibility()).toBe(true);
    other.click();
    expect(doc.querySelector<HTMLElement>('#link')!.hidden).toBe(true);
    const own = doc.querySelector<HTMLElement>('#channels [role=menuitem]')!;
    expect(own.checkVisibility()).toBe(true);
    own.click();
    expect(doc.querySelector<HTMLElement>('#link')!.hidden).toBe(false);
    expect(window.eval('officeEvidence.channelClicks')).toEqual([
      { file: 'other-menu', name: '发送文件到微信' },
      { file: 'new-word', name: '发送链接' },
    ]);
  });

  const shareOptions = ['发送链接', '发送文件到微信', '发送文件到企业微信'];
  const channels = [
    { action: 'upload', file: word, caption: '资料库' }, { action: 'link', file: word, caption: '发送链接' },
    ...[word, slides].flatMap(file => shareOptions.map(caption => ({ action: 'review', file, caption }))),
  ];
  describe.each(channels)('$action menu for $file ($caption)', ({ action, file, caption }) => {
    const upload = action === 'upload';
    const contact = caption === '发送链接' ? '发送链接给联系人' : caption + '联系人';
    const label = (name: string) => upload ? '将 ' + name + ' 上传到云端' : '分享 ' + name;
    const option = (id: string, title = caption) => upload
      ? `<button id="${id}">资料库</button>`
      : `<li id="${id}" role="menuitem"><div>${title}</div><small>查看此方式的说明</small></li>`;
    function menu(binding: string, content: string) {
      show(`<aside><button aria-expanded="true" aria-label="${label('旧版-' + file)}" aria-controls="other"></button>
        <ul role="menu" id="other">${option('wrong')}</ul></aside>
        <div><button aria-label="保存 ${file}"></button><span>
          <button id="trigger" aria-label="${label(file)}" aria-haspopup="menu" aria-expanded="true"
            ${binding === 'controls' ? 'aria-controls="ours"' : ''}></button>
        </span></div>
        <ul role="menu" id="ours" ${binding === 'label' ? 'aria-labelledby="trigger"' : ''}>${content}</ul>`);
    }
    function verify(ok: boolean) {
      if (upload) checkAction(library('upload-personal-word'), 'choose-personal-library', ok ? 'mine' : null, 'find-library-destination');
      else if (action === 'link') checkAction(create, 'choose-file-link-once', ok ? 'mine' : null, 'file-link-channel-ready');
      else {
        const group = office(file === word ? 'review-word' : 'review-slides');
        const id = `channel-${file === word ? 'word' : 'ppt'}-${shareOptions.indexOf(caption)}`;
        const check = group.find(s => s.id === id)!;
        expect.soft(passes(check), check.id).toBe(ok);
      }
    }
    it('only accepts the intended option in a bound menu', () => {
      for (const binding of ['controls', 'label']) {
        menu(binding, option('mine'));
        verify(true);
      }
      // A single menu still needs an owner, even if no other action has the same name.
      menu('none', option('mine'));
      window.document.querySelector('aside')!.remove();
      verify(false);
      menu('controls', '');
      verify(false);
      if (!upload) {
        menu('controls', option('contact', contact));
        verify(false);
      }
    });

    it('rejects a contact action whose visible caption matches the intended command', () => {
      menu('controls', option('mine'));
      const item = window.document.getElementById('mine')!;
      item.setAttribute('aria-label', caption);
      verify(true);
      item.setAttribute('aria-label', contact);
      verify(false);
    });

    it('rejects a single shared menu when both file buttons claim it and no reverse binding exists', () => {
      menu('controls', option('mine'));
      window.document.getElementById('other')!.remove();
      const oldButton = window.document.querySelector('aside button')!;
      oldButton.setAttribute('aria-haspopup', 'menu');
      oldButton.setAttribute('aria-controls', 'ours');
      verify(false);
    });
  });
});

describe('WorkBuddy single-file link', () => {
  const title = `<button>${word}</button>`;
  const bothTitles = title + `<button>${slides}</button>`;
  const close = '<button id="close" aria-label="关闭">关闭</button>';
  const copy = '<button id="copy">复制链接</button>';
  const dialog = (html: string) => `<div role="dialog">${html}</div>`;
  const controls = close + copy;
  it.each([
    ['matching names', word, '复制链接', '关闭', '关闭', true],
    ['title names another file', slides, '复制链接', '关闭', '关闭', false],
    ['copy names another file', word, `复制 ${slides} 链接`, '关闭', '关闭', false],
    ['close names another file', word, '复制链接', `关闭 ${slides}`, '关闭', false],
    ['visible close caption names another file', word, '复制链接', '关闭', `关闭 ${slides}`, false],
  ] as const)('requires consistent visible and accessible names (%s)', (_, fileLabel, copyLabel, closeLabel, caption, ok) => {
    const file = `<button aria-label="${fileLabel}">${word}</button>`;
    const actions = `<button id="close" aria-label="${closeLabel}">${caption}</button>
      <button id="copy" aria-label="${copyLabel}">复制链接</button>`;
    for (const html of [`<section>${file}${actions}</section>`, dialog(`${file}<footer>${actions}</footer>`)]) {
      show(html);
      checkAction(create, 'copy-single-file-link-once', ok ? 'copy' : null, 'own-link-panel-ready');
      checkAction(settings, 'close-own-share-panel', ok ? 'close' : null, 'confirm-own-share-panel');
    }
  });

  it.each([
    ['complete dialog', dialog(title + '<footer>' + controls + '</footer>'), true],
    ['file card', '<section>' + title + controls + '</section>', true],
    ['two files sharing a dialog footer', dialog(bothTitles + '<footer>' + controls + '</footer>'), false],
    ['two files sharing card controls', '<section>' + bothTitles + controls + '</section>', false],
    ['title outside dialog', '<section>' + title + dialog(controls) + '</section>', false],
    ['different dialogs', dialog(title + close) + dialog(copy), false],
    ['different file cards in one dialog', dialog(
      `<article>${title}</article><article><button>${slides}</button>${controls}</article>`,
    ), false],
    ['similar file', dialog(title.replace(word, word + '.bak') + controls), false],
    ['duplicate file', dialog(title + title + controls), false],
    ['duplicate close', dialog(title + controls + '<button aria-label="关闭"></button>'), false],
    ['duplicate copy', dialog(title + controls + '<button>复制链接</button>'), false],
  ] as const)('keeps copy and close in one owned panel (%s)', (_, html, ok) => {
    show(html);
    checkAction(create, 'copy-single-file-link-once', ok ? 'copy' : null, 'own-link-panel-ready');
    checkAction(settings, 'close-own-share-panel', ok ? 'close' : null, 'confirm-own-share-panel');
  });
});

describe('WorkBuddy share records', () => {
  const row = `<div role="row"><span role="cell">${word}</span></div>`;
  const tab = '<button role="tab" aria-selected="true" aria-controls="shared">分享的文件</button>';
  const panel = (body: string) => `<div role="tabpanel" id="shared">${body}</div>`;
  it.each([
    ['own record', tab + panel(row), true, true],
    ['other page', tab + panel(row).replace('id="shared"', 'id="history"'), false, false],
    ['no binding', tab.replace('aria-controls="shared"', '') + panel(row), false, false],
    ['unselected', tab.replace('true', 'false') + panel(row), false, false],
    ['hidden tab', tab.replace('<button', '<button hidden') + panel(row), false, false],
    ['hidden panel', tab + panel(row).replace('<div', '<div hidden'), false, false],
    ['loading', tab + panel('加载中…'), false, false],
    ['loading with stale record', tab + panel('<p>加载中…</p>' + row), false, false],
    ['similar name', tab + panel(row.replace(word, word + '.bak')), true, false],
    ['duplicate records', tab + panel(row + row), true, false],
  ] as const)('checks the controlled visible shared-files panel (%s)', (_, html, loaded, found) => {
    show(html);
    for (const id of ['initial-shared-files-loaded', 'refreshed-share-list-loaded', 'require-owned-record-for-revocation']) {
      const step = settings.find(s => s.id === id)!;
      expect.soft(passesOn(step, '{{DATA_MANAGEMENT_TARGET_ID}}'), id).toBe(id === 'require-owned-record-for-revocation' ? found : loaded);
    }
  });
});
