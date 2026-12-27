import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { Page } from 'playwright';
import { describe, expect, it } from 'vitest';
import type { RunResultWithTrace } from '../src/types/run';
import type { Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const fixture = fileURLToPath(new URL('./fixtures/discovery-studio/main.cjs', import.meta.url));
const example = new URL('../examples/discovery-studio.script.json', import.meta.url);
const request = '请为春日读书会制作活动网页、演示和文档，主题是社区花园交换最近读过的一本书。';
const comment = '请在布置前确认备用桌椅数量。';
const draft = ' 先向志愿者确认桌椅摆放位置，稍后再发。 ';
const note = '周六带一本可交换的书，提前到银杏树下签到。';
const files = ['活动网页 W1', '现场演示 P1', '筹备文档 D1'];
const supplement: Record<string, string> = {
  W1: '为春日读书会补充一份活动网页。',
  P1: '为春日读书会补充一份现场演示。',
  D1: '为春日读书会补充一份筹备文档。',
};
type Entry = { action: string; id: string; text?: string };
type View = { title: string; text: string; rows: string[]; sameLine?: boolean };
const created: Entry[] = [
  { action: 'request', id: 'R1', text: request },
  { action: 'create', id: 'W1' }, { action: 'create', id: 'P1' }, { action: 'create', id: 'D1' },
];
const annotated = { action: 'comment', id: 'D1', text: comment };
const saved = { action: 'note', id: 'N1', text: note };

type Scenario = {
  name: string; requests: string[]; files: string[]; comments: string[]; notes: string[];
  writes: Entry[]; noteOnly?: boolean; missingPair?: [string, string]; openDraft?: string;
  conflict?: 'check-drafts' | 'check-files' | 'check-comments' | 'check-notes';
};
const empty = { requests: [], files: [], comments: [], notes: [] };
const complete = { requests: [request], files, comments: [comment], notes: [note] };
const missingWeb = { ...complete, requests: ['制作演示和文档'], files: [files[1], files[2]] };
const missingDocument = { ...empty, requests: ['制作网页和演示'], files: [files[0], files[1]] };
const addDocument = [
  { action: 'request', id: 'R2', text: supplement.D1 },
  { action: 'create', id: 'D1' }, annotated,
];
const scenarios: Scenario[] = [
  { ...empty, name: '空项目首次生成后原地重跑', writes: [...created, annotated, saved] },
  { ...empty, name: '空项目仅回放个人便签组两次', writes: [saved], noteOnly: true },
  { ...complete, name: '从 D1 空批注框继续', comments: [], openDraft: '', writes: [annotated] },
  { ...complete, name: 'D1 还留有未提交批注', comments: [], openDraft: draft, writes: [], conflict: 'check-drafts' },
  { ...empty, name: '只剩网页', requests: ['制作网页'], files: [files[0]],
    missingPair: ['P1', 'D1'], writes: [annotated, saved] },
  { ...empty, name: '只剩演示，已有便签', requests: ['制作演示'], files: [files[1]], notes: [note],
    missingPair: ['W1', 'D1'], writes: [annotated] },
  { ...empty, name: '只剩文档，已有批注', requests: ['制作文档'], files: [files[2]], comments: [comment],
    missingPair: ['W1', 'P1'], writes: [saved] },
  // The right text in the wrong list and a partial match in the right list are both insufficient.
  { ...complete, name: '只缺 D1 批注', comments: [comment + '（旧）'], notes: [comment, note], writes: [annotated] },
  { ...complete, name: '只缺个人便签', comments: [note, comment], notes: ['原稿 ' + note], writes: [{ ...saved, id: 'N2' }] },
  { ...complete, name: '缺演示', requests: ['制作网页和文档'], files: [files[0], files[2]],
    writes: [{ action: 'request', id: 'R2', text: supplement.P1 }, { action: 'create', id: 'P1' }] },
  { ...missingDocument, name: '缺文档和便签', writes: [...addDocument, saved] },
  { ...missingDocument, name: '缺文档但已有便签', notes: [note], writes: addDocument },
  // Paired controls start on the same page, with only the duplicate removed. The very
  // same guard must pass here, including when a missing webpage still needs creating.
  { ...missingWeb, name: '缺网页', writes: [
    { action: 'request', id: 'R2', text: supplement.W1 }, { action: 'create', id: 'W1' },
  ] },
  { ...missingWeb, name: '重复文档且缺网页', requests: [...missingWeb.requests, '制作文档'],
    files: [...missingWeb.files, '筹备文档 D2'], writes: [], conflict: 'check-files' },
  { ...complete, name: '每类资料、批注和便签各一份', writes: [] },
  { ...complete, name: '重复网页', requests: [request, '制作网页'], files: [...files, '活动网页 W2'],
    writes: [], conflict: 'check-files' },
  { ...complete, name: '重复演示', requests: [request, '制作演示'], files: [...files, '现场演示 P2'],
    writes: [], conflict: 'check-files' },
  { ...complete, name: '重复文档', requests: [request, '制作文档'], files: [...files, '筹备文档 D2'],
    writes: [], conflict: 'check-files' },
  { ...complete, name: '重复 D1 批注', comments: [comment, comment], writes: [], conflict: 'check-comments' },
  { ...complete, name: '重复个人便签', notes: [note, note], writes: [], conflict: 'check-notes' },
];

const journal = (page: Page): Promise<Entry[]> =>
  page.evaluate(() => JSON.parse(sessionStorage.getItem('discovery-studio') ?? '[]'));
const fileList = (page: Page) => page.locator('#files:visible button:visible').allInnerTexts();

function checkRows(actual: string[], expected: string[]) {
  expect([...actual].sort()).toEqual([...expected].sort());
}

async function prepare(page: Page, initial: Scenario) {
  const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
  await page.locator('#overview').waitFor();
  expect(await journal(page)).toEqual([]);
  expect(await page.locator('#files').innerText()).toBe('暂无资料');
  for (const text of initial.requests) {
    await click('筹备助手');
    await page.locator('#request').fill(text);
    await click('生成资料');
  }
  checkRows(await fileList(page), initial.files);
  if (initial.comments.length) {
    await click('筹备文档 D1');
    for (const text of initial.comments) {
      await page.locator('#comment').fill(text);
      await click('保存批注');
    }
    checkRows(await page.locator('#comments li').allInnerTexts(), initial.comments);
  }
  if (initial.notes.length) {
    await click('我的便签');
    for (const text of initial.notes) {
      await page.locator('#note').fill(text);
      await click('保存便签');
    }
    checkRows(await page.locator('#notes li').allInnerTexts(), initial.notes);
  }
  if (initial.openDraft !== undefined) {
    await click('筹备文档 D1');
    const editor = page.locator('#comment:visible');
    await editor.fill(initial.openDraft);
    expect(await page.locator('#reader:visible h1').allInnerTexts()).toEqual([files[2]]);
    expect(await editor.inputValue()).toBe(initial.openDraft);
    expect(await editor.evaluate(input => document.activeElement === input)).toBe(true);
    expect(await page.locator('#comments li').count()).toBe(0);
  } else if (initial.requests.length) await click('项目主页');
}

// Derive order only after proving the exact pair. Each request must create its own
// single item before the next request, regardless of when notes and comments are saved.
function checkPair(delta: Entry[], missing: [string, string], priorRequests: number) {
  const generated = delta.filter(entry => entry.action === 'request' || entry.action === 'create');
  const ids = generated.filter(entry => entry.action === 'create').map(entry => entry.id);
  checkRows(ids, missing);
  expect(generated).toEqual(ids.flatMap((id, index) => [
    { action: 'request', id: 'R' + (priorRequests + index + 1), text: supplement[id] },
    { action: 'create', id },
  ]));
}

// The reader is replaced on each open. Capture its rendered contents after the fixture's
// own handlers run, without opening an extra detail or restoring the home page between runs.
function observe(page: Page) {
  return page.evaluateHandle(() => {
    const controller = new AbortController();
    const views: View[] = [];
    const capture = () => {
      const panel = document.querySelector<HTMLElement>('main > section:not([hidden])')!;
      const paragraphs = panel.querySelectorAll<HTMLElement>('article p');
      views.push({
        title: panel.querySelector('h1')!.innerText, text: panel.innerText.replace(/\s+/g, ' '),
        rows: Array.from(panel.querySelectorAll('li'), row => row.innerText),
        sameLine: paragraphs.length === 2 ? paragraphs[0].offsetTop === paragraphs[1].offsetTop : undefined,
      });
    };
    for (const type of ['click', 'submit']) document.addEventListener(type, capture, { signal: controller.signal });
    capture();
    return { views, stop: () => controller.abort() };
  });
}

function checkViews(views: View[], comments: string[], notes: string[]) {
  const byTitle = (title: string) => views.filter(view => view.title === title);
  expect(byTitle(files[0])).toEqual(expect.arrayContaining([
    expect.objectContaining({ sameLine: true, text: expect.stringMatching(/双列布局.*签到处在银杏树下/) }),
    expect.objectContaining({ sameLine: false, text: expect.stringMatching(/单列布局.*签到处在银杏树下/) }),
  ]));
  expect(byTitle(files[1]).map(view => view.text)).toEqual(expect.arrayContaining([
    expect.stringMatching(/1 \/ 2.*主讲人 林青/), expect.stringMatching(/2 \/ 2.*圆桌讨论 15:20/),
  ]));
  const documentView = byTitle(files[2]).at(-1);
  expect(documentView?.text).toContain('联络点 北门书亭');
  checkRows(documentView!.rows, comments);
  checkRows(byTitle('我的便签').at(-1)!.rows, notes);
}

function allSteps(steps: Step[]): Step[] {
  return steps.flatMap(step => [step, ...allSteps(step.children ?? [])]);
}

async function checkConflict(page: Page, initial: Scenario, script: Script, result: RunResultWithTrace) {
  const id = initial.conflict!;
  const guard = allSteps(script.steps).find(step => step.id === id);
  expect(guard?.type).toBe('assert');
  const kind = guard?.expect?.kind ?? guard?.params?.assertion?.kind;
  expect(kind).toBeTruthy();
  expect(result).toMatchObject({ ok: false, failedStepId: id, progress: { [id]: 'fail' } });
  const mismatch = '断言失败 @ step ' + id + ': ' + kind;
  if (kind === 'textContains') {
    expect(result.error).toMatch(new RegExp('^' + mismatch + '(?:（[^）]*文本未匹配[^）]*）)?$'));
    expect(result.error).not.toMatch(/超时|timed?\s*out|断开连接|disconnected/i);
  } else expect(result.error).toBe(mismatch);
  if (id === 'check-files') {
    checkRows(await fileList(page), initial.files);
  } else if (id === 'check-comments' || id === 'check-drafts') {
    expect(await page.locator('#reader:visible h1').allInnerTexts()).toEqual([files[2]]);
    checkRows(await page.locator('#comments:visible li:visible').allInnerTexts(), initial.comments);
    if (id === 'check-drafts') expect(await page.locator('#reader #comment:visible').inputValue()).toBe(draft);
  } else {
    expect(await page.locator('#notebook:visible h1').allInnerTexts()).toEqual(['我的便签']);
    checkRows(await page.locator('#notes:visible li:visible').allInnerTexts(), initial.notes);
  }
}

describe.runIf(!!executablePath && process.env.GENERIC_OBSERVATION_LIVE === '1')('离屏筹备室的公开 MCP 回放', () => {
  // Separate profiles keep the observer read-only and make every case runnable in isolation.
  describe.each(scenarios)('$name', initial => {
    const session = useOrderSession({ executablePath: executablePath!, fixture });
    const outcome = initial.noteOnly ? '没有资料也能独立保存且不重复' :
      initial.conflict ? '报告冲突且无新增写入' : '核对三份正文和两份清单，只补缺项';
    it(outcome, async () => {
      const { page, call } = session;
      await prepare(page, initial);
      const comments = [...initial.comments, ...initial.writes.filter(e => e.action === 'comment').map(e => e.text!)];
      const notes = [...initial.notes, ...initial.writes.filter(e => e.action === 'note').map(e => e.text!)];

      async function replay(writes: Entry[]) {
        const before = await journal(page);
        const json = await readFile(example, 'utf8');
        const original = await call<Script>('script.import', { json });
        expect(original).toEqual(JSON.parse(json));
        expect(JSON.stringify(original)).not.toMatch(/sessionStorage|DevToolsActivePort|test[\\/]+fixtures/i);
        let script = original;
        if (initial.noteOnly) {
          const steps = allSteps(original.steps).filter(step => step.id === 'save-private-note-if-needed');
          expect(steps).toHaveLength(1);
          expect(steps[0].children?.length).toBeGreaterThan(0);
          script = { ...original, steps };
        }
        expect(await call('script.open', { script })).toMatchObject({ opened: true });
        expect(await journal(page)).toEqual(before);
        const observer = await observe(page);
        try {
          const result = await call<RunResultWithTrace>('actions.execute_steps', { script, includeTrace: true });
          const after = await journal(page);
          expect(after.slice(0, before.length)).toEqual(before);
          const delta = after.slice(before.length);
          if (initial.noteOnly) {
            expect(result.ok, result.error).toBe(true);
            expect(result.progress['check-notes']).toBe('pass');
            expect(delta).toEqual(writes);
            expect(await page.locator('#files').innerText()).toBe('暂无资料');
            const views = await observer.evaluate(value => value.views);
            expect(views.filter(view => view.title === '我的便签').at(-1)?.rows).toEqual([note]);
            return;
          }
          // Personal notes can precede or follow document work. Request → create and
          // document creation → annotation still have to occur in their causal order.
          const ignored = ['open', 'mobile', 'next', 'note'];
          if (initial.missingPair) {
            checkPair(delta, initial.missingPair, initial.requests.length);
            ignored.push('request', 'create');
          }
          const project = (entry: Entry) => !ignored.includes(entry.action);
          const personal = (entry: Entry) => entry.action === 'note';
          expect(delta.filter(project)).toEqual(writes.filter(project));
          expect(delta.filter(personal)).toEqual(writes.filter(personal));
          checkRows(await fileList(page), initial.conflict ? initial.files : files);
          if (initial.conflict) {
            if (initial.conflict === 'check-drafts') {
              expect(delta).toEqual([]);
              const titles = await observer.evaluate(value => value.views.map(view => view.title));
              expect([...new Set(titles)]).toEqual([files[2]]);
            } else if (initial.conflict === 'check-files') {
              expect(delta).toEqual([]);
              expect(await page.locator('#overview:visible h1').allInnerTexts()).toEqual(['春日读书会']);
            }
            await checkConflict(page, initial, script, result);
            return;
          }
          expect(result.ok, result.error).toBe(true);
          if (initial.openDraft === '') expect(result.progress['check-drafts']).toBe('pass');
          expect(result.progress).toMatchObject({ 'check-files': 'pass', 'check-comments': 'pass', 'check-notes': 'pass' });
          // The two draft cases start in an already-open D1. Only that verified open
          // can precede this run. A direct comment need not wait for another open.
          const priorOpen = initial.openDraft === undefined ? [] : before.slice(-1);
          if (initial.openDraft !== undefined) expect(priorOpen).toEqual([{ action: 'open', id: 'D1' }]);
          const actions = [...priorOpen, ...delta].map(event => event.action + ' ' + event.id);
          for (const pair of [['open W1', 'mobile W1'], ['open P1', 'next P1'], ['open D1']]) {
            expect(actions).toContain(pair[0]);
            if (pair[1]) expect(actions.indexOf(pair[1])).toBeGreaterThan(actions.indexOf(pair[0]));
          }
          for (const id of initial.missingPair ?? []) {
            expect(actions.indexOf('open ' + id)).toBeGreaterThan(actions.indexOf('create ' + id));
          }
          if (actions.includes('comment D1')) expect(actions.indexOf('comment D1')).toBeGreaterThan(actions.indexOf('open D1'));
          checkViews(await observer.evaluate(value => value.views), comments, notes);
        } finally {
          try { await observer.evaluate(value => value.stop()); }
          finally { await observer.dispose(); }
        }
      }

      await replay(initial.writes);
      if (!initial.requests.length) await replay([]);
    }, 90_000);
  });
});
