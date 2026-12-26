import { beforeEach, describe, expect, it } from 'vitest';
import { useOrderSession } from './helpers/independent-order-session';

const locator = { role: 'textbox', name: '订单备注' };
const initial = ['原备注', '配送说明'];
const phases = ['focus', 'select'] as const;
const faults = ['rename', 'duplicate', 'transfer'] as const;
const cases = [
  ...phases.flatMap(phase => faults.map(mode => ({ phase, mode }))),
  { phase: 'beforeinput', mode: 'rename' },
  { phase: 'none', mode: 'unique' }, { phase: 'none', mode: 'hidden' },
];
const changed = /(?:身份|对象|目标|编辑区域|宿主|名称|字段|定位|匹配).{0,24}(?:改变|变化|变更|已变|更改|改名|替换|失效|不再|不匹配|不符)|不再匹配|(?:identity|editor|target|locator|name|subject).{0,24}(?:changed|mismatch|replaced|no longer matches)/i;
const ambiguous = /歧义|不唯一|重名|(?:多|[2两二]\s*)个(?:匹配|可见|候选|目标|可操作)|ambiguous|multiple matches|not unique/i;
type Action = [string, string, boolean];
type Observation = { events: Action[]; model: string[]; rendered: string[] };

// Both fields are real editors. The application can reuse either without replacing
// its DOM node, EditContext, selection or focus.
function editors(title: string) {
  return `<!doctype html><meta charset="utf-8"><title>${title}</title>
    <style>[role=textbox]{width:260px;height:30px;border:1px solid}</style>
    <div id="note" role="textbox" tabindex="0" aria-label="订单备注">原备注</div>
    <div id="other" role="textbox" tabindex="0" aria-label="配送说明">配送说明</div>
    <button id="save">提交</button>
    <script>
      const fields = [...document.querySelectorAll('[role=textbox]')];
      const [note, other] = fields;
      const events = [], submitted = [];
      const record = (field, action, event) => events.push([field.id, action, event.isTrusted]);
      const { phase, mode } = Object.fromEntries(new URLSearchParams(location.search));
      if (mode === 'hidden') {
        other.hidden = true;
        other.ariaLabel = note.ariaLabel;
      }
      function prepare(field, action, event) {
        record(field, action, event);
        if (field !== note || phase !== action) return;
        if (mode !== 'rename') other.ariaLabel = '订单备注';
        if (mode !== 'duplicate') note.ariaLabel = '收货人';
      }
      const contexts = fields.map(field => {
        const text = field.textContent;
        const ec = new EditContext({ text, selectionStart: text.length, selectionEnd: text.length });
        field.editContext = ec;
        field.onfocus = event => prepare(field, 'focus', event);
        field.onbeforeinput = event => {
          if (event.isTrusted) prepare(field, 'beforeinput', event);
        };
        field.onkeydown = event => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
            event.preventDefault();
            ec.updateSelection(0, ec.text.length);
            prepare(field, 'select', event);
          } else if (event.key === 'Backspace' || event.key === 'Delete') {
            // Let the browser decide whether native deletion emits beforeinput.
            if (phase === 'native' || phase === 'beforeinput') {
              record(field, 'delete-key', event);
              return;
            }
            record(field, 'delete', event);
            event.preventDefault();
            ec.updateText(ec.selectionStart, ec.selectionEnd, '');
            ec.updateSelection(0, 0);
            field.textContent = ec.text;
          }
        };
        ec.addEventListener('textupdate', event => {
          record(field, 'textupdate', event);
          field.textContent = ec.text;
        });
        return ec;
      });
      const save = document.querySelector('button');
      for (const type of ['pointerdown', 'click']) save.addEventListener(type, event => record(save, type, event));
      save.addEventListener('click', () => submitted.push(fields.map(f => f.textContent)));
      window.observe = () => ({
        events, submitted, names: fields.map(f => f.ariaLabel), visible: fields.map(f => !!f.offsetWidth),
        model: contexts.map(ec => ec.text), rendered: fields.map(f => f.textContent),
        same: fields.every((f, i) => f.isConnected && f.editContext === contexts[i])
      });
    </script>`;
}

describe.runIf(process.env.EDITCONTEXT_IDENTITY_LIVE === '1')('公开 MCP 按角色和名称输入 EditContext', () => {
  const session = useOrderSession();
  let serving: ReturnType<typeof session.page.route> | undefined;
  beforeEach(async () => {
    serving ??= session.page.route('https://editor.test/**', route => {
      const url = new URL(route.request().url());
      const body = url.pathname === '/detail' ? editors('同源子页') :
        editors('主页面') + `<iframe name="detail" width="560" height="155" src="/detail${url.search}"></iframe>`;
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body });
    });
    await serving;
  });

  describe.each(['主页面', '同源子页'])('%s', scope => {
    for (const { phase, mode } of cases) for (const value of ['新备注', '']) {
      it(`${phase} / ${mode} / 输入「${value}」`, async ({ skip }) => {
        const { page, call } = session;
        const main = scope === '主页面';
        async function mount(stage: string) {
          await page.goto(`https://editor.test/main?phase=${stage}&mode=${mode}`);
          const frames = [page.mainFrame(), page.frame({ name: 'detail' })!];
          return main ? frames : frames.reverse();
        }
        if (phase === 'beforeinput') {
          // Isolate the native control from the MCP replay in a fresh document.
          const [control] = await mount('native');
          await control.locator('#note').focus();
          await page.keyboard.press('ControlOrMeta+A');
          if (value) await page.keyboard.insertText(value);
          else await page.keyboard.press('Backspace');
          const observed = await control.evaluate<Observation>('observe()');
          expect(observed.events.slice(0, 2)).toEqual([['note', 'focus', true], ['note', 'select', true]]);
          expect(observed.events).toContainEqual(['note', value ? 'textupdate' : 'delete-key', true]);
          const before = observed.events.findIndex(([, action]) => action === 'beforeinput');
          if (before < 0) {
            console.warn('EditContext 缺少可信 beforeinput，未验证', scope, value || '清空',
              await control.evaluate('navigator.userAgent'), JSON.stringify(observed));
            return skip();
          }
          expect(observed.events).toContainEqual(['note', 'textupdate', true]);
          expect(observed.events.findIndex(([, action]) => action === 'textupdate')).toBeGreaterThan(before);
          expect(observed).toMatchObject({ model: [value, initial[1]], rendered: [value, initial[1]] });
        }
        const [active, untouched] = await mount(phase);
        const targets = await call<{ id: string; title: string; type: string }[]>('app.list_targets');
        const matches = targets.filter(t => t.title === scope);
        expect(matches.map(t => t.type)).toEqual([main ? 'page' : 'webview']);
        const target = matches[0].id;
        const script = { schema: 'electron-auto-test/step/v2', app: { name: '订单' }, steps: [
          { id: 'edit', source: 'agent', type: 'fill', target, locator, params: { value } },
          { id: 'save', source: 'agent', type: 'click', target, locator: { role: 'button', name: '提交' } },
        ] };
        const start = {
          events: [], submitted: [], names: [locator.name, mode === 'hidden' ? locator.name : '配送说明'],
          visible: [true, mode !== 'hidden'], model: initial, rendered: initial, same: true,
        };
        expect(await active.evaluate('observe()')).toEqual(start);
        expect(await untouched.evaluate('observe()')).toEqual(start);
        const result = await call<{ error?: string }>('actions.execute_steps', { script, includeProgress: true });
        expect.soft(await untouched.evaluate('observe()')).toEqual(start);
        const after = await active.evaluate<Observation>('observe()');
        if (phase === 'none') {
          const written = [value, initial[1]];
          const actions = after.events.slice(0, -2);
          expect(actions[0]).toEqual(['note', 'focus', true]);
          expect(actions.every(([id, , trusted]) => id === 'note' && trusted)).toBe(true);
          expect(actions.some(([, action]) => action === 'textupdate' || (!value && action === 'delete'))).toBe(true);
          expect(after.events.slice(-2)).toEqual([['save', 'pointerdown', true], ['save', 'click', true]]);
          expect.soft(after).toEqual({ ...start, events: after.events, submitted: [written], model: written, rendered: written });
          expect(result).toMatchObject({ ok: true, progress: { edit: 'pass', save: 'pass' } });
        } else {
          const events = [['note', 'focus', true]];
          if (phase !== 'focus') events.push(['note', 'select', true]);
          if (phase === 'beforeinput') {
            if (!value) events.push(['note', 'delete-key', true]);
            events.push(['note', 'beforeinput', true]);
          }
          const names = [mode === 'duplicate' ? locator.name : '收货人', mode === 'rename' ? '配送说明' : locator.name];
          expect.soft(after).toEqual({ ...start, events, names });
          expect(result).toMatchObject({ ok: false, failedStepId: 'edit' });
          expect(result.error).toMatch(mode === 'duplicate' ? ambiguous : changed);
          expect(result.error).not.toMatch(/超时|连接错误|断开连接|timeout|timed out|disconnected|connection (?:lost|closed)/i);
          expect(result).toHaveProperty('progress', { edit: 'fail' });
        }
      }, 20_000);
    }
  });
});
