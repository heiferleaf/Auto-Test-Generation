// @vitest-environment jsdom
import { File as ByteFile } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import type { Script } from '../src/types/step';
import { bootAppFixture } from './helpers/boot-app-fixture';

const draft = (id: string, value: string): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '工单' },
  steps: [{ id, type: 'fill', source: 'agent', locator: { testId: 'memo' }, params: { value } }],
});
const original = draft('original', '原稿中文');
const memo = '前\uFFFD后';
const card = (id: string) => document.querySelector<HTMLElement>('[data-cfg-node="' + id + '"]');
const file = (json: string | Buffer, name = '工单.json') => new ByteFile([json], name, { type: 'application/json' });

function damaged(json: string) {
  // A non-fatal decoder produces exactly the valid control, including well-formed JSON.
  const [before, after] = json.split('\uFFFD');
  const bytes = Buffer.concat([Buffer.from(before), Buffer.from([0xff]), Buffer.from(after)]);
  expect(bytes.toString('utf8')).toBe(json);
  return bytes;
}

function choose(...files: ByteFile[]) {
  const picker = vi.spyOn(HTMLInputElement.prototype, 'click');
  document.querySelector<HTMLButtonElement>('[data-action="import"]')!.click();
  const input = document.querySelector<HTMLInputElement>('[data-import-file]')!;
  expect(picker.mock.instances).toContain(input);
  picker.mockRestore();
  expect(input.value).toBe('');
  Object.defineProperties(input, {
    value: { configurable: true, writable: true, value: 'C:\\fakepath\\' + files[0].name },
    files: { configurable: true, get: () => input.value ? files : [] },
  });
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

let dispose: () => void;
afterEach(() => {
  dispose?.();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState({}, '', '/');
  document.body.replaceChildren();
});

async function open(offline: boolean) {
  const listeners = vi.spyOn(window, 'addEventListener');
  dispose = () => {
    for (const [type, handler, options] of listeners.mock.calls) window.removeEventListener(type, handler, options);
  };
  if (!offline) return bootAppFixture();
  vi.resetModules();
  document.body.innerHTML = '<div id="app"></div>';
  window.history.replaceState({}, '', '/?preview=1');
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('WebSocket', vi.fn());
  vi.stubGlobal('fetch', vi.fn());
  await import('../src/ui/app');
  await vi.waitFor(() => expect(document.querySelector('[data-action="import"]')).toBeTruthy());
}

it.each(['离线预览', '在线导入', '在线导入配图'])('%s拒绝无效 UTF-8，保留原稿，修复后同名文件的 U+FFFD 原样保留', async mode => {
  const app = await open(mode === '离线预览');
  const alerts = vi.spyOn(window, 'alert').mockImplementation(() => {});
  const notices = () => [
    ...alerts.mock.calls.map(([text]) => String(text)),
    ...Array.from(document.querySelectorAll('#app *'))
      .filter(el => !el.closest('[hidden], [aria-hidden="true"], script, style'))
      .flatMap(el => Array.from(el.childNodes).filter(node => node.nodeType === Node.TEXT_NODE))
      .map(node => node.textContent?.trim() ?? ''),
  ];
  choose(file(JSON.stringify(original)));
  await vi.waitFor(() => expect(card('original')?.textContent).toContain('原稿中文'));

  const sidecar = mode === '在线导入配图';
  const id = sidecar ? 'memo\uFFFD' : 'memo';
  const revised = draft(id, memo);
  const png = 'data:image/png;base64,' + readFileSync('test/fixtures/independent-png/red-2x1-stored.png').toString('base64');
  const json = JSON.stringify(sidecar ? { shots: { [id]: png } } : revised);
  const select = (bytes: string | Buffer) => sidecar
    ? choose(file(JSON.stringify(revised)), file(bytes, '工单.shots.json'))
    : choose(file(bytes));

  const before = new Set(notices());
  const diagnostic = () => notices().filter(text => !before.has(text)).join(' ');
  const shown: string[] = [];
  const observer = new MutationObserver(records => {
    for (const record of records) for (const node of Array.from(record.addedNodes)) {
      if (node instanceof Element && (node.matches('[data-cfg-node="' + id + '"]') || node.querySelector('[data-cfg-node="' + id + '"]'))) {
        shown.push(node.textContent ?? '');
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  try {
    select(damaged(json));
    await vi.waitFor(() => expect(card(id) || /UTF-?8/i.test(diagnostic())).toBeTruthy());
    await new Promise(resolve => setTimeout(resolve, 0));
  } finally { observer.disconnect(); }
  expect.soft(diagnostic()).toMatch(/UTF-?8/i);
  expect.soft(diagnostic()).toMatch(/无效|错误|非法|不合法|失败|无法|不是|invalid|decode/i);
  expect.soft(shown, '报错前也不能短暂预览坏稿件').toEqual([]);
  expect.soft(card(id)).toBeNull();
  expect.soft(card('original')?.textContent ?? '').toContain('原稿中文');
  if (app) {
    expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(0);
    expect.soft((await app.runPayload()).steps).toStrictEqual(original.steps);
  }

  select(json);
  await vi.waitFor(() => expect(card(id)?.textContent).toContain(memo));
  expect(card('original')).toBeNull();
  if (app) {
    expect(app.requests.filter(r => r.method === 'playback')).toHaveLength(1);
    const submitted = await app.runPayload();
    expect(submitted.steps).toStrictEqual(revised.steps);
    if (sidecar) expect(submitted.shots).toEqual({ [id]: png });
  } else {
    expect(WebSocket).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(document.querySelector('[data-action="run-all"]')).toBeNull();
  }
});
