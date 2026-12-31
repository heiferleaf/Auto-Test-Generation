import { importScript, parseShotsMap, readScriptText, shotToBase64 } from '../script/io';
import { hasShotTarget, type Step } from '../types/step';
import { CfgView } from './cfg-view';
import { describeStepBrief } from './step-label';
import { WORDMARK_TEXT } from './wordmark';

const expired = '预览链接已失效，请选择本地脚本或重新生成预览。';

async function readPreview(id: string): Promise<string> {
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error(expired);
  const reply = await fetch('/preview/' + id, { cache: 'no-store' });
  if (!reply.ok) throw new Error(reply.status === 404 ? expired : '暂时无法读取预览，请重新打开文件。');
  return reply.text();
}

function hint(message: string): HTMLElement {
  const node = document.createElement('div');
  node.className = 'ui-shell-frame';
  node.dataset.frame = '';
  node.textContent = message;
  return node;
}

/** The saved PNG already contains the frame. No coordinate guessing or live capture here. */
function showPicture(stage: HTMLElement, step: Step, image?: string): void {
  stage.dataset.previewStep = step.id;
  if (!hasShotTarget(step)) {
    stage.replaceChildren(hint('该步骤没有单一目标元素，高亮不适用。'));
    return;
  }
  if (!image) {
    stage.replaceChildren(hint('这份脚本未保存该步骤的截图。'));
    return;
  }
  const img = document.createElement('img');
  img.className = 'ui-shell-frame-img';
  img.alt = describeStepBrief(step) + ' · 文件中的步骤截图';
  img.addEventListener('error', () => {
    // A previous image can still fail to decode after another step or file has been selected.
    if (img.parentNode === stage) stage.replaceChildren(hint('该步骤截图损坏或无法显示。'));
  }, { once: true });
  stage.replaceChildren(img);
  img.src = 'data:image/png;base64,' + shotToBase64(image);
}

/** Standalone reader. It cannot construct an execution session, even when the online tab has one. */
export function openScriptPreview(mount: HTMLElement, id: string): void {
  document.title = WORDMARK_TEXT;
  mount.classList.add('ui-shell-app');
  mount.dataset.layout = 'shot';
  mount.innerHTML = `
    <header class="ui-shell-header">
      <div class="ui-shell-header-brand">
        <span class="ui-shell-wordmark-label" data-product-title="true"></span>
        <span class="ui-shell-conn">离线查看</span>
      </div>
      <div class="ui-shell-actions">
        <button type="button" data-action="import">打开脚本</button>
        <input type="file" hidden data-import-file accept=".json,application/json">
        <span role="status" aria-live="polite"></span>
      </div>
    </header>
    <main class="ui-shell-body">
      <section class="ui-shell-cfg" data-cfg>
        <div class="ui-shell-pane-title">步骤流图<span class="ui-shell-pane-subtitle">选择步骤查看保存的画面</span></div>
        <div class="ui-shell-cfg-canvas"></div>
      </section>
      <section class="ui-shell-stage-wrap">
        <div class="ui-shell-pane-title">步骤截图<span class="ui-shell-pane-subtitle">来自脚本文件，仅供查阅</span></div>
        <div class="ui-shell-preview-context" data-preview-context></div>
        <div class="ui-shell-stage" data-stage></div>
      </section>
    </main>`;
  mount.querySelector('.ui-shell-wordmark-label')!.textContent = WORDMARK_TEXT;
  const status = mount.querySelector('[role="status"]')!;
  const stage = mount.querySelector<HTMLElement>('[data-stage]')!;
  const context = mount.querySelector<HTMLElement>('[data-preview-context]')!;
  const picker = mount.querySelector<HTMLInputElement>('[data-import-file]')!;
  let pictures: Record<string, string> = Object.create(null);
  let revision = 0;
  const clear = () => {
    graph.setSelected();
    delete stage.dataset.previewStep;
    context.textContent = '未选择步骤';
    context.removeAttribute('title');
    stage.replaceChildren(hint('选择左侧步骤查看截图。'));
  };
  const graph = new CfgView({
    mount: mount.querySelector<HTMLElement>('.ui-shell-cfg-canvas')!,
    previewOnly: true,
    onRebuild() {
      for (const key of graph.visibleStepIds()) {
        if (!Object.hasOwn(pictures, key)) continue;
        const step = graph.stepById(key);
        if (step && hasShotTarget(step)) graph.setShot(key, true);
      }
    },
    onBlank: clear,
    onSelect(key) {
      const step = graph.stepById(key);
      if (!step) return;
      graph.setSelected(key);
      context.textContent = describeStepBrief(step);
      context.title = describeStepBrief(step, text => text);
      showPicture(stage, step, pictures[key]);
    },
  });
  const load = async (source: Promise<string>, local: boolean) => {
    const current = ++revision;
    status.textContent = '正在读取脚本…';
    try {
      const json = await source;
      if (current !== revision || !mount.isConnected) return;
      const script = importScript(json);
      // A reload after choosing a different file must not silently restore the linked draft.
      if (local && location.hash) history.replaceState(history.state, '', location.pathname + location.search);
      clear();
      graph.resetDocument();
      pictures = parseShotsMap(script);
      graph.update(script);
      status.textContent = script.note || script.app.name;
    } catch (error) {
      if (current !== revision) return;
      status.textContent = '打开失败，' + (error instanceof Error ? error.message : '请检查脚本文件。');
    }
  };
  mount.querySelector('[data-action="import"]')!.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    const file = picker.files?.[0];
    picker.value = '';
    if (file) void load(readScriptText(file), true);
  });
  const visit = (key: string) => {
    // Fragment navigation does not rerun app.boot. Retire the previous document immediately,
    // including while the replacement is loading or if its link has expired.
    ++revision;
    graph.resetDocument();
    clear();
    pictures = Object.create(null);
    if (key) void load(readPreview(key), false);
    else status.textContent = '请选择本地 JSON 文件。';
  };
  const navigate = () => {
    if (!mount.isConnected) {
      window.removeEventListener('hashchange', navigate);
      return;
    }
    visit(location.hash.slice(1));
  };
  window.addEventListener('hashchange', navigate);
  visit(id);
}
