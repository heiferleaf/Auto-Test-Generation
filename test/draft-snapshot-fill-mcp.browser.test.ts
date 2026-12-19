import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { chromium, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SerializedNode, TargetInfo } from '../src/cdp/adapter';
import { SCRIPT_SCHEMA, type Locator, type Script } from '../src/types/step';
import { sourceRoot } from './helpers/independent-rd0305-source';

const title = 'Parcel drafts';
const prompt = 'Describe this parcel';
const currentDraft = 'Inspect the old seal';
const adjacentDraft = 'Keep the packing list';

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1')('editing a draft reported by public MCP', () => {
  const client = new Client({ name: 'draft-identity-contract', version: '1' });
  let profile: string;
  let context: BrowserContext;
  let page: Page;
  let targetId: string;
  let ownsWorkbench = false;

  async function call<T>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const response = await client.callTool({ name, arguments: args });
    const block = (response.content as { type: string; text?: string }[]).find(part => part.type === 'text');
    if (response.isError || !block?.text) throw new Error(name + ': ' + (block?.text ?? 'missing response'));
    return JSON.parse(block.text) as T;
  }

  beforeAll(async () => {
    profile = await mkdtemp(join(tmpdir(), 'parcel-draft-contract-'));
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.INDEPENDENT_CHROME_EXE, headless: true, args: ['--remote-debugging-port=0'],
    });
    page = context.pages()[0];
    await page.setContent('<title>' + title + '</title>');
    const cdpPort = Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]);
    await client.connect(new StdioClientTransport({
      command: process.execPath, cwd: sourceRoot, args: ['--import', 'tsx', 'src/mcp/main.ts'],
    }));
    const reservation = createServer();
    await new Promise<void>((resolve, reject) => reservation.once('error', reject).listen(0, '127.0.0.1', resolve));
    const port = (reservation.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
    const workbench = await call<{ url: string; reused: boolean }>('workbench.start', { port, cdpPort });
    ownsWorkbench = !workbench.reused;
    expect(ownsWorkbench).toBe(true);
    expect(Number(new URL(workbench.url).port)).toBe(port);
    await call('app.connect', { port: cdpPort });
    const targets = (await call<TargetInfo[]>('app.list_targets')).filter(t => t.type === 'page' && t.title === title);
    expect(targets).toHaveLength(1);
    targetId = targets[0].id;
  }, 45_000);

  afterAll(async () => {
    try { if (ownsWorkbench) await call('workbench.stop'); }
    finally {
      try { await client.close(); }
      finally {
        try { await context?.close(); }
        finally { if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 3 }); }
      }
    }
  }, 30_000);

  const caseId = 'WB-CONTROLLED-APRIL';
  const word = caseId + '-样本室月报.docx';
  const slides = caseId + '-样本室月报.pptx';
  const task = '样本室月报任务';
  const channels = ['发送链接', '发送文件到微信', '发送文件到企业微信'];
  type Receipt = { ok: boolean; failedStepId?: string; progress: Record<string, string> };
  type Evidence = { tasks: string[]; previews: string[]; menus: Array<{ file: string; options: string[] }>; channelClicks: unknown[] };
  const observe = () => page.evaluate(() => (window as unknown as { officeEvidence: Evidence }).officeEvidence);
  const fileActions = () => page.evaluate(() => (window as unknown as { fileActions: string[] }).fileActions);
  const deliver = (id: string, name: string) => page.evaluate(file => {
    document.dispatchEvent(new CustomEvent('deliver-file', { detail: file }));
  }, { id, name });

  async function example(name: string, group?: string) {
    const sample = await readFile(join(sourceRoot, 'examples/workbuddy-' + name + '.script.json'), 'utf8');
    // Shorten only the observation deadlines of this controlled asynchronous publisher.
    const script: Script = JSON.parse(sample.replaceAll('{{CASE_ID}}', caseId)
      .replaceAll('{{HOST_TARGET_ID}}', targetId).replaceAll('{{OUTPUT_DIR}}', 'test-output')
      .replaceAll('{{TASK_TITLE}}', task), (key, value) =>
      key === 'timeoutMs' && typeof value === 'number' ? Math.min(value, 1000) : value);
    if (group) {
      script.steps = script.steps.filter(step => step.id === group);
      expect(script.steps).toHaveLength(1);
    }
    return script;
  }

  async function runGroup(script: Script) {
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return call<Receipt>('actions.execute_steps', { script, includeProgress: true });
  }

  function stoppedAtWait(script: Script, receipt: Receipt, id: string) {
    expect(receipt).toMatchObject({ ok: false, failedStepId: id, progress: { [id]: 'fail' } });
    const step = script.steps.flatMap(group => group.children ?? []).find(step => step.id === id);
    expect(step?.type).toBe('waitUntil');
    return id;
  }

  it('keeps waiting for this Word report when the Office slides arrive first', async () => {
    const script = await example('office-delivery', 'wait-for-office');
    await page.setContent(await readFile(join(sourceRoot, 'test/fixtures/workbuddy-office-delivery.html'), 'utf8'));
    await deliver('archive', 'WB-ARCHIVE-样本室月报.docx');
    await deliver('new-slides', slides);
    stoppedAtWait(script, await runGroup(script), 'wait-delivery-files');
    expect(await observe()).toEqual({ tasks: [], previews: [], menus: [], channelClicks: [] });
  }, 30_000);

  it('resumes the Office example after partial delivery and verifies each preview menu after one dispatch', async () => {
    const script = await example('office-delivery');
    const fixture = await readFile(join(sourceRoot, 'test/fixtures/workbuddy-office-delivery.html'), 'utf8');
    await page.setContent(fixture);
    const enableChannels = async () => {
      await page.evaluate(() => { document.dispatchEvent(new Event('enable-file-channels')); });
      expect(await page.locator('#channels [role=menuitem] > :first-child').allInnerTexts()).toEqual(channels);
    };
    const run = (fromStepId?: string) => call<Receipt>('actions.execute_steps', { script, includeProgress: true, fromStepId });

    await deliver('stale-word', 'WB-ARCHIVE-样本室月报.docx');
    await deliver('stale-slides', 'WB-ARCHIVE-样本室月报.pptx');
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    const echo = await run();
    const afterEcho = stoppedAtWait(script, echo, 'wait-delivery-files');
    const observed = await observe();
    expect(observed.tasks).toHaveLength(1);
    expect(observed.tasks[0]).toContain(word);
    expect(observed.tasks[0]).toContain(slides);
    expect(await page.locator('#message').innerText()).toBe(observed.tasks[0]);
    expect(observed.previews).toEqual([]);

    await deliver('new-word', word);
    const incomplete = await run(afterEcho);
    const afterWord = stoppedAtWait(script, incomplete, 'ppt-delivered');
    expect(await observe()).toMatchObject({ tasks: observed.tasks, previews: [], menus: [] });

    await deliver('new-slides', slides);
    const missingWordChannel = await run(afterWord);
    const afterWordMenu = stoppedAtWait(script, missingWordChannel, 'channel-word-1');
    const wordMenu = { file: 'new-word', options: [channels[0], channels[2]] };
    expect(await observe()).toEqual({ tasks: observed.tasks, previews: ['new-word'], menus: [wordMenu], channelClicks: [] });
    await enableChannels();

    const missingSlidesChannel = await run(afterWordMenu);
    const afterSlidesMenu = stoppedAtWait(script, missingSlidesChannel, 'channel-ppt-2');
    const evidence = await observe();
    expect(evidence).toEqual({ tasks: observed.tasks, previews: ['new-word', 'new-slides'],
      menus: [wordMenu, { file: 'new-slides', options: channels.slice(0, 2) }], channelClicks: [] });
    await enableChannels();
    expect(await run(afterSlidesMenu)).toMatchObject({ ok: true });
    expect(await observe()).toEqual(evidence);
  }, 60_000);

  const previews = [
    { group: 'review-word', file: word, check: 'preview-word', expected: ['分享', '分享'] },
    { group: 'review-slides', file: slides, check: 'preview-ppt', expected: ['分享', '分享'] },
    { group: 'upload-personal-word', file: word, check: 'preview-word', expected: ['上传到云端', '资料库'] },
    { group: 'create-file-link', file: word, check: 'share-preview-word', expected: ['分享', '发送链接', '复制链接'] },
  ].flatMap(row => (row.group === 'review-word' ? ['ready', 'error', 'error after notice'] : ['ready', 'error'])
    .map(state => ({ ...row, state })));
  it.each(previews)('requires a usable Office preview before $group ($state)', async scenario => {
    const { group, file, check, expected, state } = scenario;
    const broken = state !== 'ready';
    const script = await example(group.startsWith('review-') ? 'office-delivery' : 'personal-library-and-link', group);
    await page.setContent(await readFile(join(sourceRoot, 'test/fixtures/workbuddy-office-delivery.html'), 'utf8'));
    const content = broken ? '文件出错或已被删除' : '';
    await page.evaluate(({ group, content, state }) => {
      document.querySelector<HTMLElement>(group === 'create-file-link' ? '#task' : '#all')!.hidden = false;
      const pane = document.querySelector('#file-content')!;
      if (state === 'error after notice') {
        const notice = document.createElement('div');
        notice.textContent = '预览加载中';
        pane.before(notice);
      }
      pane.append(content);
      document.querySelector('#channels')!.setAttribute('role', 'menu');
    }, { group, content, state });
    await deliver('archive', 'WB-ARCHIVE-样本室月报.docx');
    await deliver('target', file);
    const receipt = await runGroup(script);
    expect((await observe()).previews, JSON.stringify(receipt)).toEqual(['target']);
    expect(await page.getByRole('tab', { selected: true }).allInnerTexts()).toEqual([file]);
    expect(await page.locator('#preview').getByRole('button', { name: '分享 ' + file }).isVisible()).toBe(true);
    expect(await page.locator('#file-content:visible').allInnerTexts()).toEqual([content]);
    const actions = await fileActions();
    if (broken) {
      expect.soft(actions).toEqual([]);
      expect.soft(await observe()).toMatchObject({ menus: [], channelClicks: [] });
      stoppedAtWait(script, receipt, check);
    } else {
      expect(actions, JSON.stringify(receipt)).toEqual(expected.flatMap(name => ['pointerdown ' + name, 'click ' + name]));
      expect(receipt.ok).toBe(true);
      if (group.startsWith('review-')) {
        expect(await observe()).toMatchObject({ menus: [{ file: 'target', options: channels }], channelClicks: [] });
        expect(await page.locator('#channels').isVisible()).toBe(false);
      }
    }
  }, 30_000);

  it('blocks Office link creation before changing tasks while library search is open', async () => {
    const script = await example('personal-library-and-link', 'create-file-link');
    await page.setContent(await readFile(join(sourceRoot, 'test/fixtures/workbuddy-office-delivery.html'), 'utf8'));
    await page.evaluate(word => {
      document.querySelector<HTMLElement>('#task')!.hidden = false;
      document.querySelector<HTMLElement>('#file-search')!.hidden = false;
      document.querySelector<HTMLInputElement>('#file-search input')!.value = word;
      document.querySelector('#channels')!.setAttribute('role', 'menu');
    }, word);
    await deliver('target', word);
    const receipt = await runGroup(script);
    expect(await page.getByRole('dialog').isVisible()).toBe(true);
    expect(await page.locator('#file-search input').inputValue()).toBe(word);
    expect.soft(await page.locator('#all').isVisible()).toBe(false);
    expect.soft(await fileActions()).toEqual([]);
    expect.soft(await observe()).toEqual({ tasks: [], previews: [], menus: [], channelClicks: [] });
    stoppedAtWait(script, receipt, 'task-navigation-clear');
  }, 30_000);

  const summary = '收样 12 件，代号：' + caseId + '，待复核 3 件';
  const match = [word, '我的资料', summary];
  const stale = [word, '我的资料', summary.replace(caseId, caseId + '-OLD')];
  it.each([
    { scenario: 'open sidebar', rows: [match], ok: true },
    { scenario: 'collapsed sidebar', rows: [[word, '我的资料', summary.replace('：', ' ')]], ok: true, collapsed: true },
    { scenario: 'only an unrelated dialog has a match', rows: [], ok: false, notes: true },
    { scenario: 'missing personal location', rows: [match], ok: false, missing: true },
    { scenario: 'duplicate file', rows: [match, match], ok: false },
    { scenario: 'same name in same folder with different summaries', rows: [stale, match], ok: false },
    { scenario: 'partial filename only', rows: [], ok: false },
    { scenario: 'wrong folder', rows: [[word, '我的资料归档', summary]], ok: false },
    { scenario: 'different case in summary', rows: [stale], ok: false },
  ])('checks the personal library search without opening any result ($scenario)', async scenario => {
    const { rows, ok, collapsed, missing, notes } = scenario;
    const script = await example('personal-library-and-link', 'find-library-word');
    await page.setContent(await readFile(join(sourceRoot, 'test/fixtures/workbuddy-library-search.html'), 'utf8'));
    const results = notes ? [] : [[word + '.bak', '我的资料', summary], ...rows];
    await page.evaluate(({ results, match, collapsed, missing, notes }) => {
      Object.assign(window, { results, noteFile: notes ? match : null });
      document.querySelector('nav a')!.toggleAttribute('hidden', !!missing);
      document.querySelector('nav')!.hidden = !!collapsed;
      document.querySelector<HTMLButtonElement>('#expand')!.hidden = !collapsed;
      document.querySelector('#conversation')!.textContent = match.join(' ');
      if (missing) document.querySelector('#conversation')!.insertAdjacentHTML('beforeend', '<a href="#outside">我的资料</a>');
    }, { results, match, collapsed, missing, notes });
    const receipt = await runGroup(script);
    const actions = await page.evaluate(() => (window as unknown as { libraryHistory: string[] }).libraryHistory);
    const search = [...(collapsed ? ['expand'] : []), 'local', word];
    if (notes) {
      expect(await page.locator('#notes input').inputValue()).toBe('保留原备注');
      expect(await page.locator('#notes').getByRole('option').allInnerTexts()).toEqual([match.join('\n')]);
    }
    expect(actions, JSON.stringify(receipt)).toEqual(missing ? ['library'] : ['library', ...search]);
    const options = await page.locator('#file-search').getByRole('option').allInnerTexts();
    expect(options).toEqual(missing ? [] : results.map(row => row.join('\n')));
    expect(receipt).toMatchObject({ ok });
    if (!ok) stoppedAtWait(script, receipt, missing ? 'personal-library-loaded' : 'found-library-word');
    expect(JSON.stringify(script)).not.toContain('{{LIBRARY_PREVIEW_TARGET_ID}}');
  }, 30_000);

  async function mount(mode: 'empty' | 'existing', neighbourName = 'Packing list') {
    const body = mode === 'empty'
      ? '<span aria-hidden="true" contenteditable="false">' + prompt + '</span><br>'
      : '<p><span>' + currentDraft + '</span></p>';
    await page.setContent('<title>' + title + '</title><main>' +
      '<div id="public" role="textbox" contenteditable="true">' + body + '</div>' +
      '<div id="private" role="textbox" contenteditable="true" aria-label="' + neighbourName + '">' + adjacentDraft + '</div>' +
      '</main><output></output>');
    await page.locator('main').evaluate(container => {
      container.addEventListener('input', event => {
        const editor = event.target as HTMLElement;
        const value = editor instanceof HTMLTextAreaElement ? editor.value : editor.textContent;
        document.querySelector('output')!.append(editor.id + '=' + value + '\n');
      });
    });
  }

  async function observedEditor(name: string, expectedCount = 1): Promise<Locator> {
    const nodes = await call<SerializedNode[]>('page.snapshot', { targetId });
    const matches = nodes.filter(node => node.visible && node.role === 'textbox' && node.name === name);
    expect(matches, JSON.stringify(nodes)).toHaveLength(expectedCount);
    return { role: matches[0].role, name: matches[0].name };
  }

  async function replay(locator: Locator, value: string) {
    const script: Script = {
      schema: SCRIPT_SCHEMA, app: { name: title },
      steps: [{ id: 'revise-parcel', type: 'fill', source: 'agent', target: targetId, locator, params: { value } }],
    };
    expect(await call('script.open', { script })).toMatchObject({ opened: true });
    return call<{ ok: boolean; failedStepId?: string }>('actions.execute_steps', { script });
  }

  async function checkPage(draft: string, events: string) {
    expect.soft(await page.locator('main > div').allTextContents()).toEqual([draft, adjacentDraft]);
    expect(await page.locator('output').textContent()).toBe(events);
  }

  it('fills the editor whose visible hint supplied its snapshot name', async () => {
    await mount('empty');
    const locator = await observedEditor(prompt);
    await checkPage(prompt, '');
    const result = await call('page.fill', { targetId, locator, value: currentDraft });
    expect.soft(result).toMatchObject({ ok: true });
    await checkPage(currentDraft, 'public=' + currentDraft + '\n');
  });

  it('clears the existing draft named in the snapshot through an opened script', async () => {
    await mount('existing');
    const locator = await observedEditor(currentDraft);
    await checkPage(currentDraft, '');
    expect.soft(await replay(locator, '')).toMatchObject({ ok: true });
    await checkPage('', 'public=\n');
  });

  it('fills a multiline draft with the same text and paragraph breaks as a single Chromium edit', async () => {
    const value = 'First  parcel\nSecond\u00a0parcel\n';
    async function edit(driver: 'Chromium' | 'public MCP') {
      await mount('existing');
      await page.locator('main').evaluate(container => {
        container.addEventListener('beforeinput', event => {
          const edit = event as InputEvent;
          const receipt = document.createElement('code');
          receipt.dataset.edit = (edit.target as HTMLElement).id;
          receipt.textContent = edit.data;
          document.body.append(receipt);
        });
      });
      if (driver === 'Chromium') {
        await page.locator('#public').fill(value);
      } else {
        const locator = await observedEditor(currentDraft);
        const result = await call('page.fill', { targetId, locator, value }).catch(error => ({ error: String(error) }));
        expect.soft(result).toMatchObject({ ok: true });
      }
      const receipts = await page.locator('[data-edit]').evaluateAll(nodes =>
        nodes.map(node => [node.getAttribute('data-edit'), node.textContent]));
      expect.soft(receipts, driver).toEqual([['public', value]]);
      expect.soft(await page.locator('#private').textContent(), driver).toBe(adjacentDraft);
      // The editor stores spaces in text nodes and exposes paragraph breaks through the rendered text.
      return page.locator('#public').evaluate(node => [node.textContent, (node as HTMLElement).innerText]);
    }
    const native = await edit('Chromium');
    expect(native[0]).toContain('First  parcel');
    expect(native[0]).toContain('Second\u00a0parcel');
    expect(native[1]).toMatch(/parcel\n+$/);
    expect(await edit('public MCP')).toEqual(native);
  });

  it('reports failure when the edited draft replaces a meaningful non-breaking space between words', async () => {
    await mount('existing');
    await page.locator('#public').evaluate(editor => {
      editor.addEventListener('input', () => {
        editor.textContent = editor.textContent!.replace(/\u00a0/g, ' ');
      });
    });
    const locator = await observedEditor(currentDraft);
    expect.soft(await replay(locator, 'Second\u00a0parcel')).toMatchObject({ ok: false, failedStepId: 'revise-parcel' });
    await checkPage('Second parcel', 'public=Second parcel\n');
  });

  it('reports a changed space count inside an inline keyboard shortcut', async () => {
    await mount('existing');
    await page.locator('#public').evaluate(editor => {
      editor.addEventListener('input', () => {
        const shortcut = document.createElement('kbd');
        shortcut.textContent = editor.textContent!.replace(' ', '  ');
        editor.replaceChildren(shortcut);
      });
    });
    const locator = await observedEditor(currentDraft);
    expect.soft(await replay(locator, 'Control P')).toMatchObject({ ok: false, failedStepId: 'revise-parcel' });
    expect.soft(await page.locator('#public kbd').innerText()).toBe('Control P');
    await checkPage('Control  P', 'public=Control  P\n');
  });

  it.each([
    ['blockquote', ''], ['h2', ''], ['pre', ''],
    ['div', 'flex'], ['div', 'grid'], ['div', 'inline-block'],
  ])('fills two lines in a draft starting with an editable %s (%s)', async (tag, display) => {
    const value = 'First parcel\nNext parcel';
    async function edit(driver: 'Chromium' | 'public MCP') {
      await mount('existing');
      await page.locator('#public').evaluate((editor, { tag, display }) => {
        const block = document.createElement(tag);
        block.style.display = display;
        block.textContent = editor.textContent;
        editor.replaceChildren(block);
        const receipts = document.querySelector('output')!;
        receipts.dataset.submissions = '';
        editor.addEventListener('beforeinput', event => {
          receipts.dataset.submissions += JSON.stringify((event as InputEvent).data) + '\n';
        });
      }, { tag, display });
      if (driver === 'Chromium') {
        await page.locator('#public').fill(value);
      } else {
        const locator = await observedEditor(currentDraft);
        expect.soft(await replay(locator, value)).toMatchObject({ ok: true });
      }
      expect.soft(await page.locator('#private').textContent(), driver).toBe(adjacentDraft);
      expect.soft(await page.locator('output').getAttribute('data-submissions'), driver).toBe(JSON.stringify(value) + '\n');
      return page.locator('#public').evaluate(editor => [editor.textContent, (editor as HTMLElement).innerText]);
    }
    const native = await edit('Chromium');
    expect(native[1]).toMatch(/^First parcel\n+Next parcel$/);
    expect(await edit('public MCP')).toEqual(native);
  });

  it('rejects changed spacing in a grid editor even when both rendered lines match', async () => {
    await mount('existing');
    await page.locator('#public').evaluate(editor => {
      editor.addEventListener('beforeinput', event => {
        event.preventDefault();
        const data = (event as InputEvent).data!;
        document.querySelector('output')!.append(JSON.stringify(data) + '\n');
        editor.replaceChildren(...data.split('\n').map(line => {
          const row = document.createElement('div');
          row.style.display = 'grid';
          row.textContent = line.replace(' ', '  ');
          return row;
        }));
      });
    });
    const value = 'First parcel\nSecond parcel';
    const locator = await observedEditor(currentDraft);
    expect.soft(await replay(locator, value)).toMatchObject({ ok: false, failedStepId: 'revise-parcel' });
    expect.soft(await page.locator('#public').innerText()).toBe(value);
    expect.soft(await page.locator('#public > div').allTextContents()).toEqual(['First  parcel', 'Second  parcel']);
    expect.soft(await page.locator('#private').textContent()).toBe(adjacentDraft);
    expect(await page.locator('output').textContent()).toBe(JSON.stringify(value) + '\n');
  });

  it.each([
    { form: 'Slate', requested: 1, saved: 1 },
    { form: 'Slate', requested: 2, saved: 2 },
    { form: 'Slate', requested: 2, saved: 1 },
    { form: 'Slate', requested: 1, saved: 2 },
    { form: 'plain', requested: 1, saved: 2 },
    { form: 'bold', requested: 2, saved: 2 },
    { form: 'bold', requested: 2, saved: 1 },
    { form: 'two leaves', requested: 2, saved: 2 },
  ])('checks the saved leaf ($form, requested newlines: $requested, saved newlines: $saved)', async ({ form, requested, saved }) => {
    await mount('existing');
    const suffix = form === 'two leaves' ? 'Dispatch' : '';
    await page.locator('#public').evaluate((node, { form, suffix, delta }) => {
      const editor = node as HTMLElement;
      editor.style.whiteSpace = 'pre-wrap';
      const model = document.createElement('pre');
      model.id = 'saved-parcel-note';
      document.body.append(model);
      const block = document.createElement('div');
      const text = document.createElement('span');
      const leaf = document.createElement('span');
      const content = document.createElement('span');
      if (form !== 'plain') {
        editor.dataset.slateEditor = 'true';
        editor.dataset.slateNode = 'value';
        block.dataset.slateNode = 'element';
        text.dataset.slateNode = 'text';
        leaf.dataset.slateLeaf = 'true';
        content.dataset.slateString = 'true';
      }
      content.textContent = editor.textContent;
      if (form === 'bold') {
        const strong = document.createElement('strong');
        strong.append(content);
        leaf.append(strong);
      } else {
        leaf.append(content);
      }
      text.append(leaf);
      block.append(text);
      editor.replaceChildren(block);
      editor.addEventListener('beforeinput', event => {
        event.preventDefault();
        const data = (event as InputEvent).data!;
        document.querySelector('output')!.append(JSON.stringify(data) + '\n');
        const body = suffix ? data.slice(0, -suffix.length) : data;
        const savedLeaf = delta < 0 ? body.slice(0, -1) : body + '\n'.repeat(delta);
        model.textContent = savedLeaf + suffix;
        // Slate's String component renders one extra LF for a final leaf that ends in LF.
        // https://github.com/ianstormtaylor/slate/blob/main/packages/slate-react/src/components/string.tsx
        const displayLF = form !== 'plain' && !suffix && savedLeaf.endsWith('\n');
        content.textContent = savedLeaf + (displayLF ? '\n' : '');
        if (suffix) {
          const lastLeaf = document.createElement('span');
          lastLeaf.dataset.slateLeaf = 'true';
          const lastString = document.createElement('span');
          lastString.dataset.slateString = 'true';
          lastString.textContent = data.slice(-suffix.length);
          lastLeaf.append(lastString);
          text.append(lastLeaf);
        }
      });
    }, { form, suffix, delta: saved - requested });
    const value = 'Shipping note' + '\n'.repeat(requested) + suffix;
    const locator = await observedEditor(currentDraft);
    const expected = requested === saved ? { ok: true } : { ok: false, failedStepId: 'revise-parcel' };
    expect.soft(await replay(locator, value)).toMatchObject(expected);
    const model = 'Shipping note' + '\n'.repeat(saved) + suffix;
    expect.soft(await page.locator('#saved-parcel-note').textContent()).toBe(model);
    expect.soft(await page.locator('#public').textContent()).toBe(model + (form !== 'plain' && !suffix ? '\n' : ''));
    if (form === 'bold') expect.soft(await page.locator('#public strong').textContent()).toBe(model + '\n');
    if (suffix) expect.soft(await page.locator('#public [data-slate-string]').allTextContents()).toEqual(['Shipping note\n\n', suffix]);
    expect.soft(await page.locator('#private').textContent()).toBe(adjacentDraft);
    expect(await page.locator('output').textContent()).toBe(JSON.stringify(value) + '\n');
  });

  it.each([
    { linked: false, dropLine: true },
    { linked: true, dropLine: true },
    { linked: true, dropLine: false },
  ])('checks the saved final empty line when rendered blocks include a caret placeholder (linked: $linked, drops line: $dropLine)', async ({ linked, dropLine }) => {
    const firstLine = linked ? 'A42' : 'Final parcel';
    const value = firstLine + '\n\n';
    for (const driver of ['Chromium', 'public MCP']) {
      await mount('existing');
      await page.locator('#public').evaluate((editor, { linked, dropLine }) => {
        const saved = document.createElement('pre');
        saved.id = 'saved-parcel-note';
        document.body.append(saved);
        editor.addEventListener('beforeinput', event => {
          event.preventDefault();
          const data = (event as InputEvent).data!;
          document.querySelector('output')!.append(JSON.stringify(data) + '\n');
          // Each saved line has a rendered block. A blank block has a BR for the caret.
          saved.textContent = dropLine ? data.replace(/\n\n$/, '\n') : data;
          editor.replaceChildren(...saved.textContent.split('\n').map(line => {
            const row = document.createElement('div');
            if (linked && line) {
              const order = document.createElement('a');
              order.href = '#order-' + line;
              order.textContent = line;
              row.append(order);
            } else {
              row.append(line || document.createElement('br'));
            }
            return row;
          }));
        });
      }, { linked, dropLine });
      if (driver === 'Chromium') {
        await page.locator('#public').fill(value);
      } else {
        const locator = await observedEditor(currentDraft);
        const expected = dropLine ? { ok: false, failedStepId: 'revise-parcel' } : { ok: true };
        expect.soft(await replay(locator, value)).toMatchObject(expected);
      }
      expect.soft(await page.locator('#saved-parcel-note').textContent(), driver).toBe(dropLine ? firstLine + '\n' : value);
      if (dropLine) expect.soft(await page.locator('#public').innerText(), driver).toBe(value);
      if (linked) {
        const order = page.getByRole('link', { name: firstLine });
        expect.soft(await order.getAttribute('href'), driver).toBe('#order-' + firstLine);
        expect.soft(await order.evaluate(node => (node as HTMLElement).isContentEditable), driver).toBe(true);
      }
      expect.soft(await page.locator('#private').textContent(), driver).toBe(adjacentDraft);
      expect.soft(await page.locator('output').textContent(), driver).toBe(JSON.stringify(value) + '\n');
    }
  });

  it('rejects two reported matches when one name comes from a hint and the other from an explicit label', async () => {
    await mount('empty', prompt);
    const locator = await observedEditor(prompt, 2);
    const result = await replay(locator, 'Wrong delivery');
    expect.soft(result).toMatchObject({ ok: false, failedStepId: 'revise-parcel' });
    await checkPage(prompt, '');
  });

  it.each([
    { change: 'redirects focus', event: 'focus', remove: false },
    { change: 'unmounts the editor and focuses another draft', event: 'focus', remove: true },
    { change: 'redirects focus from beforeinput', event: 'beforeinput', remove: false },
  ])('preserves the neighbouring draft when the application $change', async ({ event, remove }) => {
    await mount('existing');
    await page.locator('main').evaluate((container, { event, remove }) => {
      const editor = container.querySelector<HTMLElement>('#public')!;
      const other = container.querySelector<HTMLElement>('#private')!;
      const notes = document.createElement('textarea');
      notes.id = other.id;
      notes.defaultValue = other.textContent!;
      notes.setAttribute('aria-label', 'Packing list');
      other.replaceWith(notes);
      editor.addEventListener(event, () => {
        if (remove) editor.remove();
        notes.focus();
        document.querySelector('output')!.append('focused packing list\n');
      });
    }, { event, remove });
    const locator = await observedEditor(currentDraft);
    const result = await replay(locator, 'New shipping note');
    expect.soft(result).toMatchObject({ ok: false, failedStepId: 'revise-parcel' });
    expect.soft(await page.locator('#public').allTextContents()).toEqual(remove ? [] : [currentDraft]);
    expect.soft(await page.getByLabel('Packing list').inputValue()).toBe(adjacentDraft);
    const receipts = (await page.locator('output').textContent())!.trimEnd().split('\n');
    expect(new Set(receipts), receipts.join('\n')).toEqual(new Set(['focused packing list']));
  });

  it.each([false, true])('reports failure when the application cancels the edit (trusted events only: %s)', async trustedOnly => {
    await mount('existing');
    await page.locator('#public').evaluate((editor, trustedOnly) => {
      editor.addEventListener('beforeinput', event => {
        if (trustedOnly) {
          document.querySelector('output')!.append((event.isTrusted ? 'trusted' : 'untrusted') + ' beforeinput\n');
          if (!event.isTrusted) return;
        }
        event.preventDefault();
        document.querySelector('output')!.append('edit declined\n');
      });
    }, trustedOnly);
    const locator = await observedEditor(currentDraft);
    expect.soft(await replay(locator, 'New shipping note')).toMatchObject({ ok: false, failedStepId: 'revise-parcel' });
    await checkPage(currentDraft, (trustedOnly ? 'trusted beforeinput\n' : '') + 'edit declined\n');
  });

  it('keeps a non-editable textbox inside an editable draft from replacing the whole draft', async () => {
    await mount('existing');
    await page.locator('#public').evaluate(editor => {
      editor.setAttribute('aria-label', 'Shipping note');
      const reference = document.createElement('span');
      reference.contentEditable = 'false';
      reference.setAttribute('role', 'textbox');
      reference.setAttribute('aria-label', 'Assigned reference');
      reference.textContent = 'A42';
      editor.append(reference);
    });
    const locator = await observedEditor('Assigned reference');
    const result = await replay(locator, 'New shipping note');
    expect.soft(result).toMatchObject({ ok: false, failedStepId: 'revise-parcel' });
    await checkPage(currentDraft + 'A42', '');
  });

  async function mountApplicationEditor(commitOnFrame = false) {
    await mount('existing');
    await page.locator('#public').evaluate((element, { prompt, commitOnFrame }) => {
      const editor = element as HTMLDivElement;
      const saved = document.createElement('pre');
      saved.id = 'saved-parcel-note';
      saved.textContent = editor.textContent;
      document.body.append(saved);
      // A user has finished typing the current note and left the caret after its last character.
      editor.focus();
      const text = editor.querySelector('span')!.firstChild!;
      getSelection()!.collapse(text, text.textContent!.length);
      const modelCaret = getSelection()!.getRangeAt(0).cloneRange();
      editor.addEventListener('beforeinput', event => {
        event.preventDefault();
        const draft = saved.textContent!;
        const selection = getSelection()!;
        let range = selection.rangeCount ? selection.getRangeAt(0) : null;
        // A deletion uses the browser's edit range. Without one the model deletes at its saved caret.
        if (event.inputType.startsWith('delete')) {
          const target = event.getTargetRanges()[0];
          range = modelCaret.cloneRange();
          if (target) {
            range.setStart(target.startContainer, target.startOffset);
            range.setEnd(target.endContainer, target.endOffset);
          }
        }
        const selected = range && editor.contains(range.commonAncestorContainer) ? range.toString() : null;
        saved.dataset.trusted = String(event.isTrusted);
        document.querySelector('output')!.append(JSON.stringify([draft, selected]) + '\n');
        if (!range || selected === null) return;
        // The application edits its own model at the browser's selection, like a rich-text editor.
        const prefix = range.cloneRange();
        prefix.selectNodeContents(editor);
        prefix.setEnd(range.startContainer, range.startOffset);
        let start = prefix.toString().length;
        let end = start + selected.length;
        if (range.collapsed && event.inputType.startsWith('delete')) {
          if (event.inputType.endsWith('Forward')) end = Math.min(draft.length, end + 1);
          else start = Math.max(0, start - 1);
        }
        const updated = draft.slice(0, start) + (event.data ?? '') + draft.slice(end);
        const render = () => {
          saved.textContent = updated;
          editor.textContent = updated;
          if (updated === '') {
            const hint = document.createElement('span');
            hint.contentEditable = 'false';
            hint.setAttribute('aria-hidden', 'true');
            hint.textContent = prompt;
            editor.append(hint, document.createElement('br'));
          }
        };
        if (commitOnFrame) requestAnimationFrame(render);
        else render();
      });
    }, { prompt, commitOnFrame });
  }

  it.each(['New shipping note', ''])('lets the application apply its own replacement %j to the selected draft', async value => {
    for (const driver of ['Chromium', 'public MCP']) {
      await mountApplicationEditor();
      const locator = await observedEditor(currentDraft);
      if (driver === 'Chromium') {
        await page.locator('#public').fill(value);
        expect(await page.locator('#saved-parcel-note').getAttribute('data-trusted')).toBe('true');
      } else {
        expect.soft(await replay(locator, value)).toMatchObject({ ok: true });
      }
      expect.soft(await page.locator('#saved-parcel-note').textContent(), driver).toBe(value);
      await checkPage(value || prompt, JSON.stringify([currentDraft, currentDraft]) + '\n');
    }
  });

  it('recognizes a clear that the application commits on its next render', async () => {
    await mountApplicationEditor(true);
    const locator = await observedEditor(currentDraft);
    const result = await replay(locator, '');
    expect.soft(result).toMatchObject({ ok: true });
    await page.locator('#public [aria-hidden="true"]').waitFor({ state: 'visible' });
    expect(await page.locator('#saved-parcel-note').textContent()).toBe('');
    expect(await page.locator('#saved-parcel-note').getAttribute('data-trusted')).toBe('true');
    await checkPage(prompt, JSON.stringify([currentDraft, currentDraft]) + '\n');
  });

  it('accepts an applied edit when the application then focuses the next field', async () => {
    await mount('existing');
    await page.locator('#public').evaluate(editor => {
      editor.addEventListener('input', () => document.getElementById('private')!.focus());
    });
    const locator = await observedEditor(currentDraft);
    const result = await replay(locator, 'New shipping note');
    expect.soft(result).toMatchObject({ ok: true });
    expect(await page.locator('#private').evaluate(editor => document.activeElement === editor)).toBe(true);
    await checkPage('New shipping note', 'public=New shipping note\n');
  });

  it('reports failed clearing when the application keeps a linked order in the draft', async () => {
    await mount('existing');
    await page.locator('#public').evaluate(editor => {
      editor.addEventListener('input', () => {
        const order = document.createElement('a');
        order.contentEditable = 'false';
        order.href = '#order-42';
        order.setAttribute('aria-label', 'Order 42');
        order.textContent = '@Order42';
        editor.append(order);
      });
    });
    const locator = await observedEditor(currentDraft);
    const result = await replay(locator, '');
    expect.soft(result).toMatchObject({ ok: false, failedStepId: 'revise-parcel' });
    expect(await page.getByRole('link', { name: 'Order 42' }).getAttribute('href')).toBe('#order-42');
    await checkPage('@Order42', 'public=@Order42\n');
  });
});
