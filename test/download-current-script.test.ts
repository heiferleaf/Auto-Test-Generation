import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, it, onTestFinished, vi } from 'vitest';
import WebSocket from 'ws';
import type { Script } from '../src/types/step';
import { contractDom, testRoot } from './helpers/independent-ui-contract';

const image = (name: string) => 'data:image/png;base64,' +
  readFileSync(join(testRoot, `test/fixtures/independent-png/${name}.png`)).toString('base64');
const saved = image('red-2x1-stored');
const pending = image('blue-2x1-stored');
const revised = image('red-1x2-stored');
const imported = image('red-half-alpha-2x1');
const order = (name: string, open = saved): Script => ({
  schema: 'electron-auto-test/step/v2', app: { name: '订单' }, shots: { open },
  steps: [
    { id: 'open', type: 'click', source: 'agent', target: 'nested', locator: { role: 'button', name: '打开订单' } },
    { id: 'check', type: 'click', source: 'agent', target: 'nested', locator: { role: 'button', name } },
  ],
});
const original = order('核验甲单');
const other = { ...order('核验乙单', imported), shots: { open: imported, check: revised } };

async function workbench(source: '共享' | '编辑' = '共享') {
  const captures: { name: string; resolve: (bytes: Buffer) => void; reject: (error: Error) => void }[] = [];
  const replies = new Set<number>();
  let wire!: WebSocket;
  class ObservedSocket extends WebSocket {
    constructor(url: string) {
      super(url);
      wire = this;
      this.on('message', data => {
        const frame = JSON.parse(String(data));
        if (frame.ok) replies.add(frame.id);
      });
    }
  }
  const app = await contractDom(1, options => new Promise<Buffer>((resolve, reject) => {
    captures.push({ name: options.highlight?.name, resolve, reject });
  }), { socket: ObservedSocket });
  onTestFinished(async () => {
    try {
      if (wire?.readyState === WebSocket.OPEN) {
        const closed = once(wire, 'close');
        wire.terminate();
        await closed;
      }
      for (const photo of captures) photo.resolve(Buffer.from(pending.split(',')[1], 'base64'));
      await setImmediate();
    } finally {
      try { await app.close(); } finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
    }
  });

  // 只在可用下载链接真的被激活时记一次。单建 Blob、错用另一 URL、先撤销或重复点击均能识别。
  const win = app.dom.window;
  const files = new Map<string, Blob>();
  const downloads: Array<Blob | undefined> = [];
  let fileId = 0;
  win.URL.createObjectURL = (blob: Blob) => {
    const url = 'blob:order-' + ++fileId;
    files.set(url, blob);
    return url;
  };
  win.URL.revokeObjectURL = (url: string) => { files.delete(url); };
  win.HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    this.addEventListener('click', event => {
      if (!event.defaultPrevented && this.hasAttribute('download')) downloads.push(files.get(this.href));
      event.preventDefault();
    }, { once: true });
    win.HTMLElement.prototype.click.call(this);
  };
  const card = (id = 'check') => app.document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`);
  const connection = () => app.document.querySelector('[data-conn-status]')?.textContent;
  let revision = 1;
  function publish(script: Script, connected = true) {
    app.emit('session-state', {
      sessionId: 'owned-ui-contract', revision: ++revision, connected, connectedPort: connected ? 9123 : undefined,
      mode: 'idle', script, targets: connected ? [{ type: 'webview', id: 'nested', title: '订单' }] : [],
    });
  }
  function select(id = 'check') {
    if (card(id)?.dataset.cfgSelected !== 'true') card(id)!.click();
    expect(card(id)?.dataset.cfgSelected).toBe('true');
  }
  function preview(id = 'check') {
    select(id);
    return app.document.querySelector(`[data-stage][data-preview-step="${id}"] img`)?.getAttribute('src');
  }
  function rename(name: string, id = 'check') {
    select(id);
    app.click('edit');
    app.set('locator.name', name);
    app.click('save-edit');
    expect(card(id)?.textContent).toContain(name);
    app.click('close-inspector');
  }
  const photos = () => app.requests.filter(r => r.method === 'captureStepShot');
  async function reply(index: number, imageUrl: string) {
    const id = photos()[index].id;
    const base64 = imageUrl.split(',')[1];
    captures[index].resolve(Buffer.from(base64, 'base64'));
    // 网页断线后，模拟旧连接中已排队的回包。其它场景全部经真实 WebSocket。
    if (wire.readyState === WebSocket.CLOSED) {
      wire.emit('message', Buffer.from(JSON.stringify({ id, ok: true, result: { __base64: base64 } })), false);
    }
    await vi.waitFor(() => expect(replies.has(id)).toBe(true));
    await setImmediate();
  }
  async function readDownloads(count: number) {
    await vi.waitFor(() => expect(downloads, '每次点击只下载一次，不等无效或无关的回包').toHaveLength(count));
    const actual = await Promise.all(downloads.map(async file => {
      expect(file, '下载链接必须指向尚未失效的文件').toBeInstanceOf(Blob);
      return JSON.parse(await file!.text());
    }));
    expect(app.requests.filter(r => ['playback', 'startRecording', 'startPick'].includes(r.method))).toEqual([]);
    expect(app.requests.filter(r => r.method === 'screenshot')).toEqual([]);
    expect(photos().map(r => r.args)).toEqual(captures.map(({ name }) =>
      [{ target: 'nested', highlight: { role: 'button', name } }]));
    return actual;
  }
  async function checkDownloads(...expected: Script[]) {
    expect(await readDownloads(expected.length)).toEqual(expected);
  }
  async function offline(reason: '网页失联' | '软件掉线') {
    if (reason === '网页失联') {
      const closed = once(wire, 'close');
      wire.terminate();
      await closed;
    } else publish(original, false);
    await vi.waitFor(() => expect(connection()).toMatch(/未连接|断开|离线|中断|失联|掉线/));
  }
  await vi.waitFor(() => {
    expect(connection()).toBe('已连接');
    expect(app.requests.some(r => r.method === 'listTargets')).toBe(true);
  });
  if (source === '共享') {
    app.emit('load-script', original);
    publish(original);
  } else {
    app.import(order('核验丙单'));
    await vi.waitFor(() => expect(card()?.textContent).toContain('核验丙单'));
    rename('核验甲单');
  }
  await vi.waitFor(() => expect(captures.map(c => c.name)).toEqual(['核验甲单']));
  expect(card()?.textContent).toContain('核验甲单');
  expect(preview('open')).toBe(saved);
  expect(preview()).toBeUndefined();
  app.click('export');
  await setImmediate();
  expect(downloads, '有效的补图仍在采集').toHaveLength(0);
  return { app, card, preview, select, rename, publish, reply, captures, downloads, readDownloads, checkDownloads, offline };
}

it.each(['共享', '编辑'] as const)('%s稿的补图仍然有效，下载要等到原请求并保留另一张已完成的图', async source => {
  const ui = await workbench(source);
  await ui.reply(0, pending);
  const pictured = { ...original, shots: { open: saved, check: pending } };
  await ui.checkDownloads(pictured);
  expect(ui.preview()).toBe(pending);
  ui.app.click('export');
  await ui.checkDownloads(pictured, pictured);
  expect(ui.captures).toHaveLength(1);
});

it.each(['导入', '远端载入', '共享快照'] as const)('%s同编号的新稿立即释放旧稿下载，迟到截图不能串稿或再下载', async route => {
  const ui = await workbench();
  if (route === '导入') ui.app.import(other);
  else {
    if (route === '远端载入') ui.app.emit('load-script', other);
    ui.publish(other);
  }
  await vi.waitFor(() => expect(ui.card()?.textContent).toContain('核验乙单'));
  await ui.checkDownloads(original);
  await ui.reply(0, pending);
  expect(ui.preview()).toBe(revised);
  expect(ui.preview('open')).toBe(imported);
  await ui.checkDownloads(original);
  ui.app.click('export');
  await ui.checkDownloads(original, other);
  expect(ui.captures).toHaveLength(1);
});

it('换稿后立刻收到旧截图，下载文件应为点击当时的稿和原图', async () => {
  const ui = await workbench();
  ui.app.import(other);
  await vi.waitFor(() => expect(ui.card()?.textContent).toContain('核验乙单'));
  // 独立核对文件内容，即使旧版本未及时释放等待，也让它实际走到下载。
  await ui.reply(0, pending);
  await ui.checkDownloads(original);
  ui.app.click('export');
  await ui.checkDownloads(original, other);
});

it('另一步稍后改名并重新补拍，原稿下载仍等有效的旧请求，但不等后发的请求', async () => {
  const ui = await workbench('编辑');
  ui.rename('打开新订单', 'open');
  await vi.waitFor(() => expect(ui.captures.map(c => c.name)).toEqual(['核验甲单', '打开新订单']));
  expect(ui.downloads).toHaveLength(0);
  await ui.reply(0, pending);
  const first = { ...original, shots: { open: saved, check: pending } };
  await ui.checkDownloads(first);
  expect(ui.preview()).toBe(pending);
  ui.app.click('export');
  await setImmediate();
  expect(ui.downloads).toHaveLength(1);
  await ui.reply(1, revised);
  const current = order('核验甲单');
  current.steps[0].locator!.name = '打开新订单';
  current.shots = { open: revised, check: pending };
  await ui.checkDownloads(first, current);
  expect(ui.preview('open')).toBe(revised);
});

it('删掉正在补图的步骤后，下载仍含点击时的两步，再次导出只含保留的步骤', async () => {
  const ui = await workbench();
  ui.select();
  ui.app.click('edit');
  ui.app.click('remove');
  expect(ui.card()).toBeNull();
  await ui.checkDownloads(original);
  await ui.reply(0, pending);
  expect(ui.card()).toBeNull();
  await ui.checkDownloads(original);
  ui.app.click('export');
  await ui.checkDownloads(original, { ...original, steps: original.steps.slice(0, 1) });
});

it('同一补拍尚未结束时连续点两次导出，回包后得到两份带图稿', async () => {
  const ui = await workbench();
  ui.app.click('export');
  await setImmediate();
  expect(ui.downloads).toHaveLength(0);
  await ui.reply(0, pending);
  const pictured = { ...original, shots: { open: saved, check: pending } };
  await ui.checkDownloads(pictured, pictured);
  expect(ui.captures).toHaveLength(1);
});

it.each(['逆序回图', '后发步骤被删', '先发先回', '首张失败后另一张成功'] as const)('两次导出分别等待一张、两张在途配图，%s', async timing => {
  const ui = await workbench('编辑');
  ui.rename('打开新订单', 'open');
  await vi.waitFor(() => expect(ui.captures.map(c => c.name)).toEqual(['核验甲单', '打开新订单']));
  ui.app.click('export');
  const removed = timing === '后发步骤被删';
  const failed = timing === '首张失败后另一张成功';
  const first = failed ? original : { ...original, shots: { open: saved, check: pending } };
  const second = order('核验甲单');
  second.steps[0].locator!.name = '打开新订单';
  second.shots = removed ? { check: pending } : failed ? { open: revised } : { open: revised, check: pending };
  if (timing === '先发先回' || failed) {
    if (failed) ui.captures[0].reject(new Error('核验甲单配图失败'));
    else await ui.reply(0, pending);
    await ui.checkDownloads(first);
    expect(ui.preview()).toBe(failed ? undefined : pending);
    await ui.reply(1, revised);
    await ui.checkDownloads(first, second);
    expect(ui.preview('open')).toBe(revised);
    return;
  }
  if (removed) {
    ui.select('open');
    ui.app.click('edit');
    ui.app.click('remove');
    expect(ui.card('open')).toBeNull();
  } else {
    await ui.reply(1, revised);
    expect(ui.preview('open')).toBe(revised);
  }
  await setImmediate();
  expect(ui.downloads, '两次导出都仍需核验甲单的配图').toHaveLength(0);
  await ui.reply(0, pending);
  // 两份文件可同时就绪，下载先后不影响各自内容。
  expect(await ui.readDownloads(2)).toEqual(expect.arrayContaining([first, second]));
  if (removed) {
    await ui.reply(1, revised);
    expect(ui.card('open')).toBeNull();
    expect(await ui.readDownloads(2)).toEqual(expect.arrayContaining([first, second]));
  }
});

it('点击时在途的补拍报错，下载仍保留已有图，随后修改可以再次补拍并导出', async () => {
  const ui = await workbench('编辑');
  ui.captures[0].reject(new Error('受控截图失败'));
  await ui.checkDownloads(original);
  expect(ui.preview()).toBeUndefined();
  ui.rename('核验乙单');
  await vi.waitFor(() => expect(ui.captures.map(c => c.name)).toEqual(['核验甲单', '核验乙单']));
  ui.app.click('export');
  await setImmediate();
  expect(ui.downloads).toHaveLength(1);
  await ui.reply(1, revised);
  await ui.checkDownloads(original, { ...order('核验乙单'), shots: { open: saved, check: revised } });
});

it.each(['旧图先回', '新图先回'] as const)('保存新定位后旧稿下载不等任一回包，第二次导出仅等新图，%s', async timing => {
  const ui = await workbench('编辑');
  ui.rename('核验乙单');
  await vi.waitFor(() => expect(ui.captures.map(c => c.name)).toEqual(['核验甲单', '核验乙单']));
  await ui.checkDownloads(original);
  ui.app.click('export');
  await setImmediate();
  expect(ui.downloads).toHaveLength(1);
  if (timing === '旧图先回') {
    await ui.reply(0, pending);
    expect(ui.preview()).toBeUndefined();
    expect(ui.downloads).toHaveLength(1);
  }
  await ui.reply(1, revised);
  const current = { ...order('核验乙单'), shots: { open: saved, check: revised } };
  await ui.checkDownloads(original, current);
  if (timing === '新图先回') await ui.reply(0, pending);
  expect(ui.preview()).toBe(revised);
  await ui.checkDownloads(original, current);
});

it.each(['网页失联', '软件掉线'] as const)('%s时保留原稿与已完成的图片，旧回包不能污染离线导出', async reason => {
  const ui = await workbench();
  await ui.offline(reason);
  await ui.checkDownloads(original);
  await ui.reply(0, pending);
  expect(ui.preview('open')).toBe(saved);
  expect(ui.preview()).toBeUndefined();
  await ui.checkDownloads(original);
  ui.app.click('export');
  await ui.checkDownloads(original, original);
  expect(ui.captures).toHaveLength(1);
});

it.each(['先导入', '先掉线'] as const)('点击导出后%s，同编号本地稿与原稿各自下载一次', async timing => {
  const ui = await workbench();
  async function replace() {
    ui.app.import(other);
    await vi.waitFor(() => expect(ui.card()?.textContent).toContain('核验乙单'));
  }
  if (timing === '先导入') await replace();
  await ui.offline('软件掉线');
  if (timing === '先掉线') await replace();
  await ui.checkDownloads(original);
  await ui.reply(0, pending);
  expect(ui.preview()).toBe(revised);
  expect(ui.preview('open')).toBe(imported);
  await ui.checkDownloads(original);
  ui.app.click('export');
  await ui.checkDownloads(original, other);
});
