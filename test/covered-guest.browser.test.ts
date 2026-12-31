import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { httpToKernelWs } from '../src/mcp/bridge-rpc';
import type { SessionSnapshot } from '../src/session/shared-state';
import { RpcClient, type RpcSocket } from '../src/transport/rpc-client';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.INDEPENDENT_ORDER_ELECTRON;
const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));
const root = new URL('./fixtures/independent-png/', import.meta.url);
const attachment = 'red-2x1-stored.png';
const locator = { css: '#field' };
const blocked = /遮挡|遮住|挡住|阻挡|拦截|不可见|无法命中|(?:目标|对象|控件|元素).{0,16}(?:不可用|不可操作|不可写)|occluded|obstructed|covered|not visible|blocked by/i;
const changed = /(?:焦点|身份|目标|对象|编辑区).{0,16}(?:失效|变化|改变|变更|已变|丢失|不再|不匹配)|(?:focus|target|identity).{0,16}(?:changed|lost|mismatch)/i;
type Receipt = { ok: boolean; runId: string; error?: string; progress: Record<string, string> };
type State = { value: string; files: [string, number[]][]; hit: string; events: string[]; sent: string[] };

describe.runIf(process.env.GENERIC_OBSERVATION_LIVE === '1' && !!executablePath)('独立内嵌页内部的自绘面板', () => {
  const session = useOrderSession({ executablePath: executablePath!, fixture, fileRoot: fileURLToPath(root) });
  const { call } = session;
  const guest = <T = unknown>(source: string) => session.page.locator('webview').evaluate((el, code) =>
    (el as HTMLElement & { executeJavaScript(code: string): Promise<T> }).executeJavaScript(code), source);

  async function mount(type: 'fill' | 'select' | 'selectFile', phase = 'covered') {
    await session.page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    const targets = await call<{ id: string; type: string; title: string }[]>('app.list_targets');
    const matches = targets.filter(t => t.type === 'webview' && t.title === 'Scoped guest ledger');
    expect(matches).toHaveLength(1);
    const target = matches[0].id;
    const field = type === 'select' ? '<select id="field"><option>old</option><option>new</option></select>' :
      type === 'fill' ? '<input id="field" value="old">' : '<input id="field" type="file">';
    await guest(`(() => {
      const main = document.querySelector('main');
      main.innerHTML = '<style>#field{position:fixed;left:40px;top:60px;width:220px;height:40px;box-sizing:border-box;' +
        'border:0;background:#f7cf82}aside{position:fixed;left:20px;top:40px;width:260px;height:80px;background:#dfefcc;z-index:4}' +
        '#save{position:fixed;left:350px;top:60px}</style>${field}<aside id="panel"></aside><button id="save">提交</button>';
      const field = main.querySelector('#field'), panel = main.querySelector('aside'), events = [], sent = [];
      const value = () => field.files ? field.files[0]?.name ?? '' : field.value;
      panel.hidden = ${phase !== 'covered'};
      if (panel.hidden) field.addEventListener('${phase}', () => { panel.hidden = false; }, { once: true });
      for (const event of ['focus', 'beforeinput', 'input', 'change']) field.addEventListener(event, () => events.push(event));
      field.onclick = e => { if (field.files) e.preventDefault(); };
      main.querySelector('#save').onclick = () => sent.push(value());
      window.readOrder = async () => ({
        hit: document.elementFromPoint(150,80)?.id, value: value(), events, sent,
        files: await Promise.all(Array.from(field.files ?? [], async f => [f.name, Array.from(new Uint8Array(await f.arrayBuffer()))])),
      });
    })()`);
    const run = (...steps: object[]) => call<Receipt>('actions.execute_steps', {
      script: { schema: 'electron-auto-test/step/v2', app: { name: 'Scoped ledger' },
        steps: steps.map(step => ({ target, source: 'agent', ...step })) }, includeProgress: true,
    });
    const read = () => guest<State>('readOrder()');
    const initial = await read();
    expect(initial).toEqual({ hit: phase === 'covered' ? 'panel' : 'field', value: type === 'selectFile' ? '' : 'old', events: [], sent: [], files: [] });
    return { target, run, read, initial };
  }

  for (const [type, phase, existing = false] of [
    ['fill', 'covered'], ['fill', 'focus'], ['fill', 'beforeinput'], ['select', 'covered'], ['selectFile', 'covered'],
    ['selectFile', 'covered', true],
  ] as const) {
    it(`${type} / ${phase}${existing ? ' 已有同名附件' : ''} 拒绝写入和后继提交，恢复后原稿只交一次`, async () => {
      const form = await mount(type, phase);
      const file = type === 'selectFile';
      if (existing) {
        // A name-only check cannot distinguish replacement from preservation.
        await guest(`(() => {
          const previous = new DataTransfer();
          previous.items.add(new File([new Uint8Array([0, 255, 17, 0])], '${attachment}'));
          document.querySelector('#field').files = previous.files;
        })()`);
      }
      const initial = existing ? { ...form.initial, value: attachment, files: [[attachment, [0, 255, 17, 0]]] } : form.initial;
      expect(await form.read()).toEqual(initial);
      const replay = () => form.run({ id: 'write', type, locator, params: file ? { files: [attachment] } : { value: 'new' } },
        { id: 'submit', type: 'click', locator: { css: '#save' } });
      const failed = await replay();
      const events = phase === 'covered' ? [] : phase === 'focus' ? ['focus'] : ['focus', 'beforeinput'];
      expect.soft(await form.read()).toEqual({ ...initial, hit: 'panel', events });
      expect(failed).toMatchObject({ ok: false, failedStepId: 'write' });
      expect(failed.progress).toEqual({ write: 'fail' });
      expect(failed.error).not.toMatch(/已(?:经)?(?:派发|触发|提交|写入)|结果(?:未知|未确认|不确定)|超时|断开|参数错误|timeout|disconnected|protocol error|uncertain|unconfirmed|(?:was|already) dispatched|(?:result|outcome) unknown/i);
      if (phase === 'covered' || !changed.test(failed.error ?? '')) expect(failed.error).toMatch(blocked);
      await guest("document.querySelector('aside').hidden = true");
      const result = await replay();
      const after = await form.read(), value = file ? attachment : 'new';
      expect.soft(after).toMatchObject({ hit: 'field', value, sent: [value],
        files: file ? [[attachment, Array.from(await readFile(new URL(attachment, root)))]] : [] });
      const writes = after.events.filter(e => e === 'input' || e === 'change');
      expect.soft(writes).toEqual(['input', 'change']);
      expect(result, result.error).toMatchObject({ ok: true, progress: { write: 'pass', submit: 'pass' } });
    }, 30_000);
  }

  it('独立内嵌页原生颜色框接受大写十六进制，按小写结果只提交一次', async () => {
    const form = await mount('fill');
    await guest(`(() => {
      const field = document.querySelector('#field');
      field.type = 'color';
      field.value = '#123456';
      document.querySelector('aside').hidden = true;
    })()`);
    expect(await form.read()).toEqual({ ...form.initial, hit: 'field', value: '#123456' });
    const result = await form.run({ id: 'write', type: 'fill', locator, params: { value: '#ABCDEF' } },
      { id: 'submit', type: 'click', locator: { css: '#save' } });
    const after = await form.read();
    expect.soft(after).toMatchObject({ value: '#abcdef', sent: ['#abcdef'], files: [] });
    expect.soft(after.events.filter(e => e === 'input' || e === 'change')).toEqual(['input', 'change']);
    expect(result, result.error).toMatchObject({ ok: true, progress: { write: 'pass', submit: 'pass' } });
  }, 30_000);

  it('独立截图保留前景原图，存在性断言只在恢复后保存原控件的配图', async () => {
    const form = await mount('fill');
    const rpc = new RpcClient(httpToKernelWs(session.workbenchUrl), { createSocket: url => new WebSocket(url) as unknown as RpcSocket });
    const capture = async (highlight?: typeof locator) => {
      const image = await call<{ pngBase64: string }>('page.screenshot', { targetId: form.target, highlight });
      return PNG.sync.read(Buffer.from(image.pngBase64, 'base64'));
    };
    try {
      for (const covered of [true, false]) {
        if (!covered) await guest("document.querySelector('aside').hidden = true");
        const baseline = await capture();
        const center = 4 * (baseline.width * 80 + 150);
        expect([...baseline.data.subarray(center, center + 3)]).toEqual(covered ? [223, 239, 204] : [247, 207, 130]);
        const marked = await capture(locator);
        const result = await form.run({ id: 'check', type: 'assert', expect: { kind: 'exists', locator } });
        expect(result).toMatchObject({ ok: true, progress: { check: 'pass' } });
        const state = await rpc.call<SessionSnapshot>('session.state');
        expect(result.runId).toMatch(/\S/);
        expect(state.run?.id).toBe(result.runId);
        const shot = state.script?.shots?.check;
        if (covered) {
          expect.soft(marked.data.equals(baseline.data)).toBe(true);
          expect.soft(shot).toBeUndefined();
        } else {
          expect(shot).toMatch(/^data:image\/png;base64,/);
          for (const image of [marked, PNG.sync.read(Buffer.from(shot!.split(',')[1], 'base64'))]) {
            expect([image.width, image.height]).toEqual([baseline.width, baseline.height]);
            const stroke = (x: number, y: number) => {
              const i = 4 * (image.width * y + x);
              const middle = image.data.subarray(center, center + 3);
              return image.data.subarray(i, i + 3).some((c, k) => Math.abs(c - baseline.data[i + k]) > 32 && Math.abs(c - middle[k]) > 32);
            };
            // Ignore rounded corners and allow dashed outlines. A few isolated pixels are insufficient.
            const edge = (length: number, hit: (position: number, offset: number) => boolean) => {
              let count = 0;
              for (let p = 5; p < length - 5; p++) if ([-2, -1, 0, 1, 2].some(d => hit(p, d))) count++;
              expect(count).toBeGreaterThan((length - 10) / 3);
            };
            for (const x of [40, 259]) edge(40, (p, d) => stroke(x + d, 60 + p));
            for (const y of [60, 99]) edge(220, (p, d) => stroke(40 + p, y + d));
          }
        }
        expect(await form.read()).toEqual({ ...form.initial, hit: covered ? 'panel' : 'field' });
        expect((await capture()).data.equals(baseline.data)).toBe(true);
      }
    } finally { rpc.close(); }
  }, 30_000);
});
