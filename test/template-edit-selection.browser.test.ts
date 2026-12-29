import { describe, expect, it, onTestFinished } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';

const title = 'Shipping notes';
const draft = 'Fragile parcel 09';
const replacement = 'Keep the second draft';
const other = 'Keep this note';
const defaultNotes = { draft, other };
const exactNotes = { draft: 'original', other: 'other' };
const textOnly = { text: exactNotes.draft, textExact: true };
const hint = '<span data-slate-placeholder="true" contenteditable="false" ' +
  'style="position: absolute; pointer-events: none; user-select: none;">Write a note</span>';
const leaf = (contents: string) => '<p data-slate-node="element"><span data-slate-node="text">' +
  '<span data-slate-leaf="true">' + contents + '</span></span></p>';
const cursor = '<span data-slate-zero-width="n" data-slate-length="0">\uFEFF<br></span>';
const paragraph = '<p>' + draft + '</p>';
const slateDraft = leaf('<span data-slate-string="true">' + draft + '</span>');
const attachment = '<span contenteditable="false" aria-label="report.pdf"></span>';
const locators = {
  role: { role: 'textbox' },
  named: { role: 'textbox', name: 'Note' },
  textOnly,
  nameAndText: { ...textOnly, name: 'Note' },
  byText: { ...textOnly, role: 'textbox' },
  byNameAndText: { ...textOnly, role: 'textbox', name: 'Note' },
  css: { css: '#note' },
  testId: { testId: 'chosen' },
  combined: { role: 'textbox', name: 'Note', testId: 'chosen' },
};
type Scene = {
  label: string; after: string; model: string; ok: boolean;
  slate?: boolean; hiddenBlock?: boolean; delayedHint?: boolean; typed?: boolean; reject?: boolean; native?: boolean;
  change?: 'replace' | 'rename' | 'duplicate' | 'duplicateText' | 'selection' | 'sameText' | 'focus' | 'beforeinput';
  path?: keyof typeof locators; direct?: boolean; ambiguous?: boolean; notes?: typeof defaultNotes;
  fragment?: { html: string; text: string; visible: string[] };
};
function exactCases(path: keyof typeof locators, direct = false): Scene[] {
  const name = (direct ? 'page.fill ' : '') + path;
  const base = { path, direct, notes: exactNotes };
  const refused = { ...base, after: '<p>original</p>', model: 'original', ok: false };
  const cases: Scene[] = [
    { ...base, label: name + ' picks the second of two visible notes', after: '<p><br></p>', model: '', ok: true },
    { ...refused, label: name + ' rejects identical drafts', ambiguous: true, notes: { draft: 'original', other: 'original' } },
  ];
  if (direct) cases.push({ ...refused, label: name + ' becomes ambiguous on select all', change: 'duplicateText' });
  return cases;
}
function paragraphCases(): Scene[] {
  const base = { path: 'textOnly', direct: true } as const;
  const cases: Scene[] = [{
    ...base, label: 'page.fill textOnly ignores a hidden paragraph', after: '<p><br></p>', model: '', ok: true,
    notes: { draft: 'original', other: 'originalelsewhere' },
    fragment: { html: '<p hidden>original</p><p>elsewhere</p>', text: 'originalelsewhere', visible: ['elsewhere'] },
  }];
  for (const fragment of [
    { html: '<p>original</p><p>note</p>', text: 'originalnote', visible: ['original', 'note'] },
    { html: '<p> original </p>', text: ' original ', visible: [' original '] },
  ]) {
    const refused = { ...base, fragment, after: '<p>original</p>', model: 'original', ok: false };
    cases.push(
      { ...refused, label: 'page.fill textOnly rejects existing ' + fragment.html, ambiguous: true,
        notes: { draft: 'original', other: fragment.text } },
      { ...refused, label: 'page.fill textOnly rejects new ' + fragment.html + ' on select all',
        change: 'duplicateText', notes: exactNotes },
    );
  }
  return cases;
}
const scenes: Scene[] = [
  { label: 'plain caret', after: '<p><br></p>', model: '', ok: true },
  { label: 'typed draft with the same clear step', typed: true, after: '<p><br></p>', model: '', ok: true },
  { label: 'typed Slate draft', typed: true, slate: true, after: leaf(cursor), model: '', ok: true },
  { label: 'typed Slate draft refuses deletion', typed: true, slate: true, reject: true, after: slateDraft, model: draft, ok: false },
  { label: 'Slate caret', slate: true, after: leaf(cursor), model: '', ok: true },
  ...([['no content', ''], ['residual text', 'A'], ['residual space', ' ']] as const).map(([name, model]) => ({
    label: 'hidden Slate caret with ' + name, slate: true, hiddenBlock: true, model, ok: model === '',
    // Keep the block and its descendants in the transition state for the entire post-edit check.
    after: leaf(cursor + model).replace('<p ', '<p style="visibility:hidden" '),
  })),
  { label: 'Slate caret and delayed hint', slate: true, delayedHint: true, after: leaf(cursor), model: '', ok: true },
  { label: 'Slate hint before the caret', slate: true, after: leaf(hint + cursor), model: '', ok: true },
  ...(['role', 'named', 'css', 'testId'] as const).flatMap(path => [
    { label: path + ' with immediate hint after caret', path, slate: true, after: leaf(cursor + hint), model: '', ok: true },
    { label: path + ' refuses deletion', path, reject: true, after: paragraph, model: draft, ok: false },
  ]),
  ...(['byText', 'byNameAndText', 'textOnly', 'nameAndText'] as const).flatMap(path => exactCases(path)),
  ...(['byText', 'nameAndText', 'textOnly'] as const).flatMap(path => exactCases(path, true)),
  ...paragraphCases(),
  { label: 'editor declines deletion', reject: true, after: paragraph, model: draft, ok: false },
  { label: 'two visible notes match role', path: 'role', ambiguous: true, after: paragraph, model: draft, ok: false },
  { label: 'role becomes ambiguous on select all', path: 'role', change: 'duplicate', after: paragraph, model: draft, ok: false },
  { label: 'replaced when selected', change: 'replace', after: paragraph, model: draft, ok: false },
  { label: 'renamed when selected', change: 'rename', after: paragraph, model: draft, ok: false },
  { label: 'same host loads a new draft with identical text', change: 'sameText', after: paragraph, model: draft, ok: false },
  ...(['selection', 'focus', 'beforeinput'] as const).map(change => ({
    label: 'same host loads another draft during ' + change, change,
    after: '<p>' + replacement + '</p>', model: replacement, ok: false,
  })),
  { label: 'native edit leaves a bare FEFF', native: true, after: '\uFEFF', model: '\uFEFF', ok: false },
  ...['残字', ' ', '\n', '\uFEFF', '\u200B'].map(value => ({
    label: 'retained character U+' + value.charCodeAt(0).toString(16),
    after: '<p>' + value + '<br></p>', model: value, ok: false,
  })),
  { label: 'an embedded image', after: '<p><img alt="map"><br></p>', model: '[map]', ok: false },
  { label: 'an attachment', slate: true, after: leaf(cursor + attachment), model: '[report.pdf]', ok: false },
  { label: 'attachment inside a hint', slate: true, after: leaf(cursor + hint.replace('Write a note', 'Write a note' + attachment)),
    model: '[report.pdf]', ok: false },
  { label: 'letter after the caret', slate: true, after: leaf(cursor + 'A'), model: 'A', ok: false },
  { label: 'space between hint and caret', slate: true, after: leaf(hint + ' ' + cursor), model: ' ', ok: false },
  { label: 'zero-width content with nonzero length', slate: true, after: leaf(cursor.replace('="0"', '="1"')),
    model: '\uFEFF', ok: false },
  { label: 'an unowned zero-width character', after: leaf(cursor), model: '\uFEFF', ok: false },
  { label: 'a zero-width character next to the caret', slate: true, after: leaf('\uFEFF' + cursor),
    model: '\uFEFF', ok: false },
  { label: 'two paragraphs retain a newline', slate: true, after: leaf(cursor) + leaf(cursor), model: '\n', ok: false },
  { label: 'two empty paragraphs', after: '<p></p><p></p>', model: '\n', ok: false },
  { label: 'a caret followed by an empty paragraph', after: '<p><br></p><p></p>', model: '\n', ok: false },
];
type Result = { ok: boolean; failedStepId?: string; progress?: Record<string, string>; error?: string };
const withoutStyle = (html: string) => html.replace(/ style="[^"]*"/g, '');

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('clear a template draft through public MCP', () => {
  const session = useOrderSession();

  async function mount(scene: Scene) {
    const page = session.page;
    const { draft, other } = scene.notes ?? defaultNotes;
    const before = scene.slate ? slateDraft : scene.typed ? draft : '<p>' + draft + '</p>';
    const neighbourBody = scene.change === 'duplicateText' ? other : scene.fragment?.html ?? other;
    // Start from a fresh document so pending handlers from an earlier draft cannot supply evidence.
    await page.goto('about:blank');
    await page.setContent(`<title>${title}</title>
      <button id="template">Use template</button>
      <div role="textbox" aria-label="${scene.path === 'named' ? 'Archive' : 'Note'}"
        contenteditable="true" id="other" ${scene.path === 'role' && !scene.ambiguous ? 'hidden' : ''}>${neighbourBody}</div>
      <div role="textbox" aria-label="Note" contenteditable="true" id="note" data-testid="chosen" style="white-space:pre-wrap"
        ${scene.slate ? 'data-slate-editor="true" data-slate-node="value"' : ''}></div>
      <button id="send">Submit</button>`);
    const evidence = await page.evaluateHandle(({ before, draft, scene, hint, replacement }) => {
      const editor = document.getElementById('note')!;
      const neighbour = document.getElementById('other')!;
      const edits: unknown[] = [];
      const submits: { type: string; trusted: boolean; model: string; original: boolean; html: string }[] = [];
      const deleteKeys: boolean[] = [];
      let templates = 0;
      let accepted = 0;
      let model = '';
      let modelSelection = '';
      let changed = false;
      let oldBody: ChildNode | null = null;
      let newBody: ChildNode | null = null;
      let typed = '';
      let neighbourWrites = 0;
      new MutationObserver(records => { neighbourWrites += records.length; })
        .observe(neighbour, { childList: true, characterData: true, subtree: true });
      const switchDraft = () => {
        changed = true;
        oldBody = editor.firstChild;
        model = scene.change === 'sameText' ? draft : replacement;
        editor.innerHTML = '<p>' + model + '</p>';
        newBody = editor.firstChild;
        getSelection()!.selectAllChildren(editor);
      };
      document.getElementById('template')!.onclick = event => {
        if (!event.isTrusted) return;
        templates++;
        editor.innerHTML = before;
        model = draft;
        editor.focus();
        getSelection()!.collapse(editor, editor.childNodes.length);
        if (scene.change === 'focus') {
          editor.blur();
          editor.addEventListener('focus', switchDraft, { once: true });
        }
      };
      const selected = () => {
        const selection = getSelection()!;
        return selection.rangeCount && editor.contains(selection.getRangeAt(0).commonAncestorContainer)
          ? selection.getRangeAt(0).toString() : null;
      };
      // The application learns the browser's selection from the native notification only.
      document.addEventListener('selectionchange', event => {
        if (!event.isTrusted) return;
        modelSelection = selected() ?? '';
        if (modelSelection !== draft || changed || !scene.change) return;
        if (scene.change === 'selection' || scene.change === 'sameText') return switchDraft();
        if (scene.change === 'duplicate') {
          neighbour.hidden = false;
          changed = true;
          return;
        }
        if (scene.change === 'duplicateText') {
          // The page refreshes the other visible note only after the native selection notification.
          if (scene.fragment) neighbour.innerHTML = scene.fragment.html;
          else neighbour.textContent = draft;
          changed = true;
          return;
        }
        if (scene.change !== 'rename' && scene.change !== 'replace') return;
        changed = true;
        if (scene.change === 'rename') editor.setAttribute('aria-label', 'Archive');
        else {
          const next = editor.cloneNode(true) as HTMLElement;
          editor.replaceWith(next);
          next.focus();
          getSelection()!.selectAllChildren(next);
        }
      });
      document.addEventListener('keydown', event => {
        if (event.key === 'Backspace' || event.key === 'Delete') {
          deleteKeys.push(event.isTrusted && event.target === editor && selected() === draft);
        }
      }, true);
      document.addEventListener('beforeinput', event => {
        if (scene.typed && typed !== draft) return;
        const original = event.target === editor;
        const deletion = event.inputType.startsWith('delete');
        edits.push({ original, deletion, trusted: event.isTrusted, selected: selected(), modelSelection, model });
        if (!original || scene.native) return;
        if (scene.change === 'beforeinput' && !changed) return switchDraft();
        event.preventDefault();
        if (scene.reject || !event.isTrusted || !deletion || modelSelection !== draft || model !== draft) return;
        accepted++;
        model = scene.model;
        editor.innerHTML = scene.after;
        if (scene.delayedHint) requestAnimationFrame(() => {
          editor.querySelector('[data-slate-leaf]')!.insertAdjacentHTML('afterbegin', hint);
        });
      }, true);
      document.addEventListener('input', event => {
        if (scene.typed && typed !== draft && event.target === editor && event.isTrusted) {
          typed = model = editor.textContent!;
          if (scene.slate && typed === draft) {
            editor.innerHTML = before;
            getSelection()!.collapse(editor, editor.childNodes.length);
          }
          return;
        }
        if (scene.native && event.target === editor && event.isTrusted && editor.textContent === '') {
          edits.push('native input');
          model = editor.textContent = scene.model;
          return;
        }
        edits.push('unexpected input');
      }, true);
      const send = document.getElementById('send')!;
      for (const type of ['pointerdown', 'click']) {
        send.addEventListener(type, event => {
          submits.push({
            type: event.type, trusted: event.isTrusted, model,
            original: document.getElementById('note') === editor, html: editor.innerHTML,
          });
        }, true);
      }
      return () => ({
        templates, typed, accepted, model, edits, submits, changed, neighbourWrites, deleteKeys,
        // A handler invocation alone does not prove the old editing buffer was replaced.
        newBodyInUse: !!(oldBody && newBody && oldBody !== newBody && !oldBody.isConnected &&
          oldBody.textContent === draft && newBody.isConnected && editor.firstChild === newBody),
        html: editor.innerHTML,
        current: document.getElementById('note')?.textContent,
        label: document.getElementById('note')?.getAttribute('aria-label'),
        original: document.getElementById('note') === editor,
        other: document.getElementById('other') === neighbour && neighbour.textContent,
      });
    }, { before, draft, scene, hint, replacement });
    onTestFinished(() => evidence.dispose());
    if (scene.typed) await page.locator('#note').pressSequentially(draft);
    else await page.getByRole('button', { name: 'Use template' }).click();
    const read = async () => {
      const observed = await evidence.evaluate(observe => observe());
      return { ...observed, html: withoutStyle(observed.html) };
    };
    expect(await read()).toEqual({
      templates: scene.typed ? 0 : 1, typed: scene.typed ? draft : '', model: draft, accepted: 0, edits: [],
      submits: [], changed: false, newBodyInUse: false, neighbourWrites: 0, deleteKeys: [],
      html: before, current: draft, label: 'Note', original: true, other,
    });
    return read;
  }

  async function replay({ path = 'combined', direct }: Scene): Promise<Result> {
    const targets = await session.call<{ title: string; id: string }[]>('app.list_targets');
    const matches = targets.filter(item => item.title === title);
    expect(matches).toHaveLength(1);
    const target = matches[0].id;
    if (direct) {
      const response = await session.client.callTool({
        name: 'page.fill', arguments: { targetId: target, locator: locators[path], value: '' },
      });
      const block = (response.content as { type: string; text?: string }[]).find(part => part.type === 'text');
      if (!block?.text) throw new Error('Missing page.fill response');
      return response.isError ? { ok: false, error: block.text } : JSON.parse(block.text) as Result;
    }
    const script = { schema: 'electron-auto-test/step/v2', app: { name: title }, steps: [
      { id: 'clear', type: 'fill', source: 'agent', target, locator: locators[path], params: { value: '' } },
      { id: 'submit', type: 'click', source: 'agent', target, locator: { role: 'button', name: 'Submit' } },
    ] };
    return session.call<Result>('actions.execute_steps', { script, includeProgress: true });
  }

  it.each(scenes)('$label', async scene => {
    const { draft, other } = scene.notes ?? defaultNotes;
    const read = await mount(scene);
    const visibility = () => session.page.locator(
      '#note, #note [data-slate-node="element"], #note [data-slate-leaf], #note [data-slate-string], #note [data-slate-zero-width]',
    ).evaluateAll(nodes => nodes.map(node => getComputedStyle(node).visibility));
    if (scene.hiddenBlock) expect(await visibility()).toEqual(['visible', 'visible', 'visible', 'visible']);
    const visibleNotes = session.page.locator('[role="textbox"][contenteditable="true"]:visible');
    if (scene.change === 'duplicate') expect(await visibleNotes.allTextContents()).toEqual([draft]);
    if (scene.notes) expect(await visibleNotes.and(session.page.getByRole('textbox', { name: 'Note', exact: true }))
      .allTextContents()).toEqual([other, draft]);
    const visibleParagraphs = session.page.locator('#other p:visible');
    if (scene.fragment) expect(await visibleParagraphs.allTextContents())
      .toEqual(scene.change === 'duplicateText' ? [] : scene.fragment.visible);
    const result = await replay(scene);
    const first = await read();
    // Drain queued selection, render and timer work after the receipt. No action is replayed.
    await session.page.evaluate(() => new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve, 0)));
    }));
    const { deleteKeys, submits, ...observed } = await read();
    if (scene.hiddenBlock) expect.soft(await visibility()).toEqual(['visible', 'hidden', 'hidden', 'hidden']);
    if (scene.change === 'duplicate') expect.soft(await visibleNotes.allTextContents()).toEqual([other, draft]);
    const refreshed = scene.change === 'duplicateText';
    const finalOther = refreshed ? scene.fragment?.text ?? draft : other;
    if (refreshed) expect.soft(await visibleNotes.allTextContents()).toEqual([finalOther, draft]);
    if (scene.fragment) expect.soft(await visibleParagraphs.allTextContents()).toEqual(scene.fragment.visible);
    for (const key of ['edits', 'accepted', 'model', 'neighbourWrites', 'original', 'label', 'other', 'newBodyInUse'] as const) {
      expect.soft(observed[key], key + ' after receipt').toEqual(first[key]);
    }
    if (!scene.delayedHint) expect.soft(observed.html, 'draft after receipt').toBe(first.html);
    expect.soft(deleteKeys).toEqual(first.deleteKeys);
    const stopBeforeInput = scene.ambiguous || (scene.change && scene.change !== 'beforeinput');
    // IME deletion need not dispatch a key. Any physical deletion must target this selection just once.
    expect.soft(deleteKeys).toEqual(stopBeforeInput || !deleteKeys.length ? [] : [true]);
    const expectedEdits: unknown[] = stopBeforeInput ? [] : [{
      original: true, deletion: true, trusted: true, selected: draft, model: draft,
      modelSelection: scene.native ? expect.any(String) : draft,
    }];
    if (scene.native) expectedEdits.push('native input');
    const html = scene.delayedHint ? leaf(hint + cursor) : scene.after;
    expect.soft(submits).toEqual(first.submits);
    const submissions = submits.map(({ html: body, ...event }) => {
      // The deferred hint may appear either before or after the button press.
      expect.soft([scene.after, html].map(withoutStyle), event.type).toContain(withoutStyle(body));
      return event;
    });
    expect.soft(submissions).toEqual(scene.ok && !scene.direct
      ? ['pointerdown', 'click'].map(type => ({ type, trusted: true, model: '', original: true }))
      : []);
    expect.soft(observed, result.error).toEqual({
      templates: scene.typed ? 0 : 1, typed: scene.typed ? draft : '',
      accepted: scene.ambiguous || scene.reject || scene.change || scene.native ? 0 : 1, model: scene.model,
      other: finalOther, neighbourWrites: refreshed ? 1 : 0,
      changed: !!scene.change, original: scene.change !== 'replace', label: scene.change === 'rename' ? 'Archive' : 'Note',
      newBodyInUse: ['selection', 'sameText', 'focus', 'beforeinput'].includes(scene.change ?? ''),
      html: withoutStyle(html), current: html.replace(/<[^>]*>/g, ''), edits: expectedEdits,
    });
    if (scene.direct) {
      expect(result.ok, result.error).toBe(scene.ok);
      if (!scene.ok) expect(result.error).toMatch(/歧义|不唯一|无法确定唯一编辑目标|多个|多处|多项|重名|变化|改变|已变|不再匹配|ambiguous|multiple|not unique|changed/i);
      return;
    }
    if (scene.ok) expect.soft(result.progress?.submit).toBe('pass');
    else {
      expect.soft([undefined, 'skip', 'skipped']).toContain(result.progress?.submit);
      expect.soft(result.error).toMatch(/\S/);
    }
    expect(result, result.error).toMatchObject(scene.ok ? { ok: true, progress: { clear: 'pass' } }
      : { ok: false, failedStepId: 'clear', progress: { clear: 'fail' } });
  }, 30_000);
});
