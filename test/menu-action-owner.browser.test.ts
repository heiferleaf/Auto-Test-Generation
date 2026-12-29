import { describe, expect, it, onTestFinished } from 'vitest';
import type { RunResultWithProgress } from '../src/types/run';
import { SCRIPT_SCHEMA, type Locator, type Script } from '../src/types/step';
import { expectReadFailure } from './helpers/read-text-failure';
import { surfaces, useScopedClickSession } from './helpers/scoped-click-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON;
const scenes = [
  '原按钮稳定', '仅有文字标题', '仅改乙的提示', '隐藏按钮', '原按钮透明', '换同名同 ID 按钮',
  '改由乙发起', '仅改菜单标注为乙', '原按钮改指摘要',
] as const;
type Scene = typeof scenes[number];
const locators: [string, Locator][] = [
  ['角色及名称', { role: 'menuitem', name: '归档', textExact: true }],
  ['XPath 指向子文案', { xpath: '//div[@role="menuitem"]/span' }],
];

function prepare(scene: Scene) {
  const panel = scene === '仅有文字标题' ? '<h3 id="title">操作</h3>' : `
    甲<button id="a" aria-expanded="true" aria-controls="choices">操作</button>
    乙<button id="b" aria-expanded="false">操作</button>`;
  const html = `
    <style>
      main {height:140px}
      main button {width:80px;height:36px}
      #choices {position:fixed;left:340px;top:48px;width:160px;line-height:40px;background:#eee}
      #choices span {display:block;text-align:center}
    </style>
    <section>${panel}<div id="info">摘要</div></section>
    <div role="menu" id="choices" aria-labelledby="${scene === '仅有文字标题' ? 'title' : 'a'}">
      <div role="menuitem" tabindex="0"><span>归档</span></div>
    </div>
    <output>待处理</output>`;
  return `(() => {
    const main = document.querySelector('main');
    main.innerHTML = ${JSON.stringify(html)};
    const menu = main.querySelector('#choices'), item = menu.firstElementChild, span = item.firstElementChild;
    const label = () => document.getElementById(menu.getAttribute('aria-labelledby'));
    const original = label(), other = main.querySelector('#b'), output = main.querySelector('output');
    const events = [], controller = new AbortController();
    window.stopMenu = () => controller.abort();
    // 同名同 ID 的替代件操作的是另一份记录。业务回执按对象引用区分接收方。
    const recipient = () => label() === original ? (other ? '甲' : '全部') : label() === other ? '乙' : '丙';
    item.addEventListener('click', () => { output.value += '/归档-' + recipient(); }, { signal:controller.signal });
    item.addEventListener('pointerenter', event => {
      events.push([event.type, event.isTrusted, event.pointerType, event.buttons, label() === original]);
      switch ('${scene}') {
        case '仅改乙的提示': other.title = '查看乙'; break;
        case '隐藏按钮': original.hidden = true; break;
        case '原按钮透明': original.style.opacity = '0'; break;
        case '换同名同 ID 按钮': original.replaceWith(original.cloneNode(true)); break;
        case '仅改菜单标注为乙': menu.setAttribute('aria-labelledby', other.id); break;
        case '改由乙发起':
          original.removeAttribute('aria-controls');
          original.setAttribute('aria-expanded', 'false');
          other.setAttribute('aria-controls', menu.id);
          other.setAttribute('aria-expanded', 'true');
          menu.setAttribute('aria-labelledby', other.id);
          break;
        case '原按钮改指摘要': original.setAttribute('aria-controls', 'info'); break;
      }
    }, { once:true, signal:controller.signal });
    for (const type of ['pointerdown', 'mousedown', 'click']) {
      document.addEventListener(type, event => {
        const archive = event.composedPath().includes(item);
        events.push([type, event.isTrusted, archive, label().id]);
      }, { capture:true, signal:controller.signal });
    }
    const box = node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return [x, y, width, height];
    };
    window.readMenu = () => {
      const owner = label();
      return {
        label:[owner.id, owner.tagName, owner.textContent, owner === original, owner.offsetWidth > 0 && owner.offsetHeight > 0,
          owner.getAttribute('aria-controls'), owner.getAttribute('aria-expanded')],
        opacity:getComputedStyle(owner).opacity, otherTitle:other?.title ?? '', recipient:recipient(),
        originalLinks:[original.getAttribute('aria-controls'), original.getAttribute('aria-expanded')],
        originalConnected:original.isConnected,
        sameMenu:main.querySelector('[role=menu]') === menu && menu.querySelector('[role=menuitem]') === item,
        sameText:item.firstElementChild === span && span.innerText === '归档',
        boxes:[box(menu), box(item)], hit:document.elementFromPoint(420, 68) === span,
        events, result:output.value,
      };
    };
  })()`;
}

describe.runIf(!!executablePath)('选择面板外的菜单项前核对发起按钮', () => {
  const { session, call, inspect, mount } = useScopedClickSession(executablePath!);
  let mounted: ReturnType<typeof mount> | undefined;
  describe.each(surfaces)('%s', surface => {
    for (const scene of scenes) {
      it.each(locators)('%s，鼠标移入时' + scene, async (_, locator) => {
        const target = (await (mounted ??= mount()))[surface];
        const script: Script = { schema: SCRIPT_SCHEMA, app: { name: '归档' }, steps: [
          { id: 'archive', source: 'agent', type: 'click', target, locator },
        ] };
        await session.page.mouse.move(820, 680);
        // The guest has its own input stream and can retain the previous hover position.
        await session.page.locator('webview').evaluate(el =>
          (el as HTMLElement & { sendInputEvent(event: object): Promise<void> })
            .sendInputEvent({ type: 'mouseMove', x: 720, y: 270 }));
        onTestFinished(async () => { await Promise.all(surfaces.map(s => inspect(s, 'window.stopMenu?.()'))); });
        await Promise.all(surfaces.map(s => inspect(s, prepare(scene))));
        expect(await call('script.open', { script })).toMatchObject({ opened: true });
        const title = scene === '仅有文字标题';
        const allowed = title || scene === '原按钮稳定' || scene === '仅改乙的提示';
        const box = [340, 48, 160, 40];
        const before = {
          label: title ? ['title', 'H3', '操作', true, true, null, null] : ['a', 'BUTTON', '操作', true, true, 'choices', 'true'],
          opacity: '1', otherTitle: '', recipient: title ? '全部' : '甲',
          originalLinks: title ? [null, null] : ['choices', 'true'],
          originalConnected: true, sameMenu: true, sameText: true, boxes: [box, box], hit: true,
          events: [], result: '待处理',
        };
        const receipt = () => call('page.read_text', { targetId: target, locator: { css: 'output' } });
        expect(await receipt()).toEqual({ text: before.result, truncated: false });
        for (const s of surfaces) expect(await inspect(s, 'window.readMenu()'), s).toEqual(before);
        const result = await call<RunResultWithProgress>('actions.execute_steps', { script, includeProgress: true });
        const relabelled = scene === '仅改菜单标注为乙', replaced = scene === '换同名同 ID 按钮';
        const switched = scene === '改由乙发起' || relabelled;
        const owner = title ? 'title' : switched ? 'b' : 'a';
        const after = {
          ...before,
          label: title ? before.label : [owner, 'BUTTON', '操作', !switched && !replaced, scene !== '隐藏按钮',
            relabelled ? null : scene === '原按钮改指摘要' ? 'info' : 'choices', relabelled ? 'false' : 'true'],
          opacity: scene === '原按钮透明' ? '0' : '1', otherTitle: scene === '仅改乙的提示' ? '查看乙' : '',
          recipient: replaced ? '丙' : switched ? '乙' : before.recipient,
          originalLinks: scene === '改由乙发起' ? [null, 'false'] : scene === '原按钮改指摘要' ? ['info', 'true'] : before.originalLinks,
          originalConnected: !replaced,
          events: [['pointerenter', true, 'mouse', 0, true],
            ...(allowed ? ['pointerdown', 'mousedown', 'click'].map(type => [type, true, true, owner]) : [])],
          result: allowed ? '待处理/归档-' + before.recipient : '待处理',
        };
        expect.soft(await receipt()).toEqual({ text: after.result, truncated: false });
        for (const s of surfaces) expect.soft(await inspect(s, 'window.readMenu()'), s).toEqual(s === surface ? after : before);
        expect.soft(result, result.error).toMatchObject(allowed ? { ok: true } : {
          ok: false, failedStepId: 'archive',
          error: expect.stringMatching(/变化|改变|已变|变更|替换|不一致|失效|不可见|隐藏|不再|冲突|消失|脱离|切换|changed|stale|mismatch|replaced|hidden|detached/i),
        });
        expect.soft(result.progress).toEqual({ archive: allowed ? 'pass' : 'fail' });
        if (!allowed && result.error) {
          expect.soft(result.error).not.toMatch(/超时|内部错误|timeout|timed? out|(?:Type|Syntax|Reference|Range)Error/i);
          expectReadFailure({ isError: !result.ok, content: [{ type: 'text', text: result.error }] });
        }
      }, 30_000);
    }
  });
});
