import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { afterEach, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';
import { main } from '../src/cli-main';
import { prepareTransportConnection } from './helpers/independent-default-operation-context-transport';
import { temporaryReports } from './helpers/temporary-reports';

const folder = temporaryReports();
const field = '订单\uFFFD备注';
const value = '前\uFFFD后，保留中文';

function draft(count = '2.0') {
  const click = (id: string) => ({ id, type: 'click', source: 'agent', locator: { testId: id } });
  const fill = { id: '备注', type: 'fill', source: 'agent', locator: { testId: field }, params: { value } };
  // 原文保留转义键与十进制小数，避免测试在命令行读取前就将其舍入。
  const repeat = '{"id":"批次","type":"repeat","source":"agent","control":{"kind":"while","loop\\u0043ount":'
    + count + '},"children":[' + JSON.stringify(fill) + ']}';
  return '{"schema":"electron-auto-test/step/v2","app":{"name":"工单"},"steps":['
    + [JSON.stringify(click('开始')), repeat, JSON.stringify(click('确认'))].join(',') + ']}';
}

afterEach(() => { vi.restoreAllMocks(); });

async function replay(bytes: Buffer) {
  const path = join(folder, '工单.json');
  await writeFile(path, bytes);
  prepareTransportConnection();
  vi.mocked(chromium.connectOverCDP).mockRejectedValue(new Error('Unexpected extra connection'));
  const prototype = PlaywrightCdpAdapter.prototype;
  const connect = vi.spyOn(prototype, 'connect');
  const writes: string[][] = [];
  vi.spyOn(prototype, 'click').mockImplementation(async locator => { writes.push(['点击', locator.testId!]); });
  vi.spyOn(prototype, 'fill').mockImplementation(async (locator, text) => { writes.push(['填写', locator.testId!, text]); });
  const messages = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
  const code = await main(['replay', '--script', path, '--port', '9222']);
  expect(await readFile(path)).toEqual(bytes);
  const diagnostic = messages.flatMap(spy => spy.mock.calls).flat().join(' ');
  return { code, diagnostic, connect, writes };
}

it.each(['定位', '输入'])('命令行在连接与首步之前拒绝%s中的非法 UTF-8，保留读取失败退出码', async where => {
  const json = draft();
  const at = where === '定位' ? json.indexOf('\uFFFD') : json.lastIndexOf('\uFFFD');
  const broken = Buffer.concat([Buffer.from(json.slice(0, at)), Buffer.from([0xff]), Buffer.from(json.slice(at + 1))]);
  // 只要宽松解码就会得到完全合法、可执行的对照稿。
  expect(broken.toString('utf8')).toBe(json);
  const { code, diagnostic, connect, writes } = await replay(broken);
  expect.soft(code, diagnostic).toBe(2);
  expect.soft(diagnostic).toMatch(/UTF-?8/i);
  expect.soft(diagnostic).toMatch(/无效|非法|不是|不合法|解码失败|invalid|not valid|decode/i);
  expect.soft(connect).not.toHaveBeenCalled();
  expect.soft(chromium.connectOverCDP).not.toHaveBeenCalled();
  expect.soft(writes).toEqual([]);
});

it.each([false, true])('命令行保留合法 U+FFFD、中文定位和填写顺序（BOM=%s）', async bom => {
  const { code, diagnostic, writes } = await replay(Buffer.from((bom ? '\uFEFF' : '') + draft()));
  expect(code, diagnostic).toBe(0);
  expect(chromium.connectOverCDP).toHaveBeenCalledOnce();
  expect(writes).toEqual([['点击', '开始'], ['填写', field, value], ['填写', field, value], ['点击', '确认']]);
});

it.each(['1e-400', '1.00000000000000001'])('命令行读取 BOM 稿时在连接前拒绝被舍入为整数的次数 %s', async token => {
  expect(Number.isSafeInteger(Number(token))).toBe(true);
  const { code, diagnostic, connect, writes } = await replay(Buffer.from('\uFEFF' + draft(token)));
  expect.soft(code).not.toBe(0);
  expect.soft(diagnostic).toMatch(/loopCount|循环次数/);
  expect.soft(connect).not.toHaveBeenCalled();
  expect.soft(chromium.connectOverCDP).not.toHaveBeenCalled();
  expect.soft(writes).toEqual([]);
});
