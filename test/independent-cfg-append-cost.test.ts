// @vitest-environment jsdom
import { PNG } from 'pngjs';
import { afterEach, expect, it, vi } from 'vitest';
import type { InteractionEvent } from '../src/recorder/recorder';
import { bootAppFixture } from './helpers/boot-app-fixture';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

function screenshot(index: number) {
  const image = new PNG({ width: 1, height: 1 });
  image.data.set([index, 10, 70, 255]);
  return PNG.sync.write(image).toString('base64');
}

it('UC-05 实时追加步骤及合并末尾输入不反复重建已有步骤卡片', async () => {
  const app = await bootAppFixture();
  const raw: InteractionEvent[] = [];
  const ids: string[] = [];
  const shots: Record<string, string> = {};
  // Count distinct, actually rendered card elements. Counting the final list alone misses every rebuild.
  const mounted = new Set<HTMLElement>();
  const cards = () => {
    const nodes = Array.from(document.querySelectorAll<HTMLElement>('#app [data-cfg-node]'));
    nodes.forEach(node => mounted.add(node));
    return nodes;
  };
  // A new screenshot or another recording event does not execute any step.
  const observedLabels = new Map<string, string>();
  const checkPending = (nodes: HTMLElement[], phase: string) => {
    for (const [index, node] of nodes.entries()) {
      expect(node.dataset.cfgStatus).toBe('pending');
      const label = node.querySelector('[data-cfg-status-label]')?.textContent?.trim() ?? '';
      expect(label).toMatch(/^(未执行|已录制)$/);
      if (!observedLabels.has(label)) observedLabels.set(label, phase + ', card ' + (index + 1));
    }
  };

  app.click('toggle-record');
  await vi.waitFor(() => expect(document.querySelector('[data-recording="true"]')).toBeTruthy());
  expect(cards()).toHaveLength(0);
  const record = async (event: InteractionEvent, merge = false) => {
    const before = cards();
    const prefix = merge ? before.slice(0, -1) : before;
    const checkPrefix = (nodes: HTMLElement[]) => {
      const replaced = prefix.findIndex((node, i) => nodes[i] !== node);
      expect(replaced, 'first replaced prefix card on event ' + raw.length).toBe(-1);
    };
    raw.push(event);
    const image = screenshot(raw.length);
    app.state.screenshotBase64 = image;
    app.recording(event);
    const immediate = cards();
    checkPrefix(immediate);
    checkPending(immediate, 'event ' + raw.length);
    const url = 'data:image/png;base64,' + image;
    await vi.waitFor(() => expect(document.querySelector<HTMLImageElement>('img.ui-shell-frame-img')?.src).toBe(url),
      { interval: 5 });

    const current = cards();
    checkPrefix(current);
    expect(current).toHaveLength(prefix.length + 1);
    checkPending(current, 'screenshot ' + raw.length);
    const tail = current.at(-1)!;
    const id = tail.dataset.cfgNode!;
    if (!merge) {
      expect(id).toBeTruthy();
      expect(ids).not.toContain(id);
      ids.push(id);
    }
    expect(current.map(node => node.dataset.cfgNode)).toEqual(ids);
    expect(current.filter(node => node.dataset.cfgSelected === 'true').map(node => node.dataset.cfgNode)).toEqual([ids.at(-1)]);
    expect(current.every(node => node.dataset.cfgTop === 'true' && node.dataset.cfgShot === 'has')).toBe(true);
    expect(tail.textContent).toContain(event.type === 'click' ? event.locator!.name : event.params!.value);
    shots[id] = url;
  };

  const clicks = async (from: number, to: number) => {
    for (let i = from; i < to; i++) {
      const name = 'Open-' + String(i).padStart(2, '0');
      await record({ type: 'click', target: 'main', locator: { role: 'button', name } });
    }
    return mounted.size;
  };
  const first = await clicks(0, 12);
  const total = await clicks(12, 36);
  // Tripling the sequence should approximately triple the work, with room for a fixed refresh.
  expect.soft(total, 'distinct cards after 12 and 36 clicks: ' + [first, total]).toBeLessThanOrEqual(4 * first);
  expect.soft(total).toBeLessThanOrEqual(3 * 36);

  const fill = (value: string): InteractionEvent => ({
    type: 'fill', target: 'main', locator: { testId: 'subject' }, params: { value },
  });
  await record(fill('draft'));
  const beforeMerge = mounted.size;
  const edits = ['red', 'red apple', 'ripe apple', 'green', 'pear', 'final'];
  for (const value of edits) await record(fill(value), true);
  expect.soft(mounted.size - beforeMerge, 'extra cards during six edits to the same field').toBeLessThanOrEqual(3 * edits.length);

  const rendered = cards();
  expect(rendered).toHaveLength(37);
  for (let i = 0; i < 36; i++) expect(rendered[i].textContent).toContain(raw[i].locator!.name);
  expect(rendered[36].textContent).toContain('subject');
  expect(rendered[36].textContent).toContain('final');
  expect(rendered[36].textContent).not.toContain('draft');
  // The adapter returns the full history with adjacent fills of the same field already merged.
  expect(raw).toHaveLength(43);
  expect(raw.slice(36)).toEqual(['draft', ...edits].map(fill));
  app.state.stopEvents = [...raw.slice(0, 36), raw.at(-1)!];
  app.click('toggle-record');
  await vi.waitFor(() => expect(document.querySelector('[data-recording="false"]')).toBeTruthy());
  const stopped = cards();
  expect(stopped.map(node => node.dataset.cfgNode)).toEqual(ids);
  checkPending(stopped, 'after stop');
  expect.soft(observedLabels.size, 'status labels before playback ' + JSON.stringify([...observedLabels])).toBe(1);
  const payload = await app.runPayload();
  const expected = [...raw.slice(0, 36), fill('final')];
  expect(payload.steps).toMatchObject(expected.map((event, i) => ({ ...event, id: ids[i], source: 'recorded' })));
  expect(payload.shots).toEqual(shots);
  const actions = app.requests.map(request => request.method).filter(method =>
    ['startRecording', 'stopRecording', 'playback'].includes(method));
  expect(actions).toEqual(['startRecording', 'stopRecording', 'playback']);
}, 30_000);

it('停录回执保留点击两侧的输入，刷新末值并补上只在回执出现的操作', async () => {
  const app = await bootAppFixture();
  const fill = (value: string): InteractionEvent => ({
    type: 'fill', target: 'main', locator: { testId: 'subject' }, params: { value },
  });
  const save: InteractionEvent = { type: 'click', target: 'main', locator: { testId: 'save' } };
  const live = [fill('first'), fill('saved'), save, fill('second')];
  app.click('toggle-record');
  await vi.waitFor(() => expect(document.querySelector('[data-recording="true"]')).toBeTruthy());
  for (const event of live) app.recording(event);
  const cards = () => Array.from(document.querySelectorAll<HTMLElement>('#app [data-cfg-node]'));
  expect(cards()).toHaveLength(3);
  expect(cards()[0].textContent).toContain('saved');
  expect(cards()[2].textContent).toContain('second');
  const ids = cards().map(node => node.dataset.cfgNode);
  // The second real click is identical to the first, and was not in the live stream.
  app.state.stopEvents = [live[1], save, fill('revised'), save];
  app.click('toggle-record');
  await vi.waitFor(() => expect(document.querySelector('[data-recording="false"]')).toBeTruthy());
  const final = cards();
  expect(final).toHaveLength(4);
  expect(final.slice(0, 3).map(node => node.dataset.cfgNode)).toEqual(ids);
  expect(final[2].textContent).toContain('revised');
  expect(new Set(final.map(node => node.dataset.cfgNode)).size).toBe(4);
  const payload = await app.runPayload();
  expect(payload.steps).toMatchObject([fill('saved'), save, fill('revised'), save]);
  expect(payload.steps.map(step => step.id)).toEqual(final.map(node => node.dataset.cfgNode));
});
