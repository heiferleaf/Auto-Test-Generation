import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';

const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON ?? process.env.INDEPENDENT_ORDER_ELECTRON;
const caseId = 'WB-REPLAY-642';
const title = '月报校对任务 642';
const file = caseId + '-样本室月报.docx';
const fixture = fileURLToPath(new URL('./fixtures/scoped-click/main.cjs', import.meta.url));

function row(id: string, caption: string) {
  return `<div role="button" data-row="${id}" style="width:560px;line-height:40px">
    <span data-probe="${id}-title">${caption}</span><span data-date>今天 12:45</span></div>`;
}
const hostHtml = row('prior', title + '旧') + row('current', title) + row('next', title + '副本') +
  '<button aria-label="复制链接" data-probe="host-copy">复制链接</button>';
const cloudHtml = `<style>button { width:auto; height:26px; margin:2px; }</style>
  <div>我的资料 / ${file}</div><button aria-label="在线版本">在线版本</button><button aria-label="分享">分享</button>
  <aside><button aria-label="复制链接" data-probe="outside">复制链接</button></aside>
  <div role="dialog">
    <div>分享</div><div>${file}</div><div>资料库 / 我的资料</div>
    <button aria-label="邀请协作者">邀请协作者</button>
    <div>访问权限</div><button aria-label="查看 1 位协作成员">查看 1 位协作成员</button>
    <button id="scope" aria-haspopup="menu" aria-expanded="false" aria-label="访问权限范围">互联网获得链接的人</button>
    <button aria-label="获得链接的人权限">可查看</button>
    <br><button data-probe="file-copy" aria-label="复制链接">复制链接</button><button aria-label="关闭">关闭</button>
  </div>`;

// The fixture implements only local business effects. No file service or clipboard is involved.
function install(html: string) {
  return `(() => {
    const main = document.createElement('main');
    document.querySelector('main').replaceWith(main);
    main.innerHTML = ${JSON.stringify(html)} + '<div id="receipt" style="min-height:24px"></div>';
    const receipt = main.querySelector('#receipt');
    main.events = [];
    for (const type of ['pointerdown', 'click']) main.addEventListener(type, event => {
      const owner = event.target.closest('[data-probe]');
      main.events.push([type, owner?.dataset.probe || event.target.tagName, event.isTrusted]);
    }, true);
    for (const row of main.querySelectorAll('[data-row]')) {
      row.addEventListener('mouseenter', event => {
        row.querySelector('[data-date]').remove();
        main.events.push(['hide-date', row.dataset.row, event.isTrusted]);
      }, { once: true });
      row.addEventListener('click', () => {
        main.events.push(['open', row.dataset.row]);
        receipt.innerHTML = '<button aria-label="查看所有产物 (2)">查看所有产物 (2)</button>';
      });
    }
    for (const button of main.querySelectorAll('[aria-label="复制链接"]')) {
      button.addEventListener('click', () => {
        main.events.push(['copy', button.dataset.probe]);
        receipt.innerHTML = '<div role="status">链接已复制</div>';
      });
    }
  })()`;
}

function installSearch(withBackup: boolean) {
  const option = (name: string, label = '') => `<div role="option" data-probe="${name}"
    ${label ? `aria-label="${label}"` : ''}>
    <div>${name}</div><div>今天 12:45</div><div>我的资料</div><div>样本室月报 ## 代号：${caseId}</div>
  </div>`;
  const backup = file + '.bak';
  const html = `<button role="tab" data-probe="tab" aria-selected="false">资料库</button>
    <section hidden data-testid="library-file-drop-surface">
      <a href="#personal">我的资料</a><button aria-label="搜索" data-probe="search">搜索</button>
      <aside role="listbox">${withBackup ? option(backup, backup) : ''}</aside>
    </section>
    <div role="dialog" hidden>
      <input type="text" placeholder="搜索文件" data-probe="query">
      <button aria-label="关闭窗口">关闭窗口</button>
      <div id="results">最近浏览</div>
    </div>`;
  const results = `<div>搜索结果 (1)</div><div role="listbox">${option(file, withBackup ? '打开文档' : '')}</div>`;
  return install(html) + `;(() => {
    const main = document.querySelector('main');
    const dialog = main.querySelector('[role="dialog"]');
    main.querySelector('[role="tab"]').onclick = event => {
      event.currentTarget.setAttribute('aria-selected', 'true');
      main.querySelector('section').hidden = false;
    };
    main.querySelector('[aria-label="搜索"]').onclick = () => { dialog.hidden = false; };
    dialog.querySelector('input').oninput = event => {
      if (event.target.value === ${JSON.stringify(file)}) {
        main.events.push(['query', event.target.value]);
        dialog.querySelector('#results').innerHTML = ${JSON.stringify(results)};
      }
    };
    main.addEventListener('click', event => {
      const option = event.target.closest('[role="option"]');
      if (!option) return;
      main.events.push(['open', option.dataset.probe]);
      main.querySelector('#receipt').textContent = '已打开 ' + option.dataset.probe;
      dialog.remove();
    });
  })()`;
}

describe.runIf(!!executablePath)('资料库示例经公开 MCP 在隔离 Electron 中分组回放', () => {
  const session = useOrderSession({ executablePath: executablePath!, fixture });
  const { call } = session;
  let host: string, cloud: string, script: Script;

  function guest(code: string) {
    return session.page.locator('webview').evaluate((node, code) =>
      (node as HTMLElement & { executeJavaScript(code: string): Promise<unknown> }).executeJavaScript(code), code);
  }

  function receipt(targetId: string) {
    return call('page.read_text', { targetId, locator: { css: '#receipt' } });
  }

  beforeEach(async () => {
    const { page } = session;
    await page.waitForFunction(() => document.body?.dataset.guestReady === 'yes');
    await page.mouse.move(825, 680);
    await page.evaluate(install(hostHtml));
    await guest(install(cloudHtml));
    const targets = await call<Array<{ id: string; type: string; title: string }>>('app.list_targets');
    const id = (type: string, title: string) => {
      const hits = targets.filter(t => t.type === type && t.title === title);
      expect(hits).toHaveLength(1);
      return hits[0].id;
    };
    host = id('page', 'Scoped ledger');
    cloud = id('webview', 'Scoped guest ledger');
    expect(host).not.toBe(cloud);
    const json = readFileSync(new URL('../examples/workbuddy-library-access.script.json', import.meta.url), 'utf8')
      .replaceAll('{{HOST_TARGET_ID}}', host).replaceAll('{{CLOUD_FILE_TARGET_ID}}', cloud)
      .replaceAll('{{CASE_ID}}', caseId).replaceAll('{{TASK_TITLE}}', title);
    script = await call<Script>('script.import', { json });
    expect(script.steps).toHaveLength(7);
  }, 30_000);

  async function run(group: Step) {
    const stage = { ...script, steps: [group] };
    expect(await call('script.open', { script: stage })).toMatchObject({ opened: true });
    return call<{ ok: boolean; error?: string; failedStepId?: string; progress: Record<string, string> }>(
      'actions.execute_steps', { script: stage, includeProgress: true });
  }

  async function replay(group: Step, target: string) {
    const clicks = group.children!.filter(step => !step.control && step.type === 'click');
    expect(clicks).toHaveLength(1);
    expect(clicks[0].target).toBe(target);
    const result = await run(group);
    expect.soft(result, result.error).toMatchObject({ ok: true, progress: { [clicks[0].id]: 'pass' } });
  }

  const events = "document.querySelector('main').events";
  it.each([false, true])('只打开已核实的搜索项，遇到含糊身份可拒绝，背景有备份 %s', async withBackup => {
    await session.page.evaluate(installSearch(withBackup));
    expect(await receipt(host)).toEqual({ text: '', truncated: false });
    const find = script.steps[2];
    const result = await run(find);
    const trace = await session.page.evaluate<Array<[string, string, boolean?]>>(events);
    const navigation = [
      ['pointerdown', 'tab', true], ['click', 'tab', true],
      ['pointerdown', 'search', true], ['click', 'search', true], ['query', file],
    ];
    // Focusing the query can itself generate pointer events, never an open action.
    const actions = trace.filter(([type, target]) => target !== 'query' || (type !== 'pointerdown' && type !== 'click'));
    expect(await guest(events)).toEqual([]);
    if (withBackup && !result.ok) {
      expect(actions).toEqual(navigation);
      expect(await receipt(host)).toEqual({ text: '', truncated: false });
      const steps = find.children!;
      const fill = steps.findIndex(step => step.type === 'fill');
      expect(fill).toBeGreaterThanOrEqual(0);
      expect(steps.slice(fill + 1).map(step => step.id)).toContain(result.failedStepId);
      expect(result).toMatchObject({
        error: expect.stringMatching(/\S/),
        progress: { [steps[fill].id]: 'pass', [result.failedStepId!]: 'fail' },
      });
      return;
    }
    expect.soft(result, result.error).toMatchObject({ ok: true });
    expect(actions).toEqual([...navigation, ['pointerdown', file, true], ['click', file, true], ['open', file]]);
    expect(await receipt(host)).toEqual({ text: '已打开 ' + file, truncated: false });
  }, 30_000);

  it('移入使日期消失后只按下一次确切标题，点击冒泡到原任务行', async () => {
    const upload = script.steps[1];
    const steps = upload.children!;
    const first = steps.findIndex(step => !step.control && step.type === 'click');
    expect(first).toBeGreaterThanOrEqual(0);
    expect(await receipt(host)).toEqual({ text: '', truncated: false });
    // Retain the original title step and all preconditions. Stop before opening any artifact.
    await replay({ ...upload, children: steps.slice(0, first + 1) }, host);
    expect(await session.page.evaluate(events)).toEqual([
      ['hide-date', 'current', true], ['pointerdown', 'current-title', true],
      ['click', 'current-title', true], ['open', 'current'],
    ]);
    expect(await guest(events)).toEqual([]);
    expect(await receipt(host)).toEqual({ text: '查看所有产物 (2)', truncated: false });
  }, 30_000);

  it('只复制云端文件对话框内的链接，核对本次出现的合成回执', async () => {
    expect(await receipt(cloud)).toEqual({ text: '', truncated: false });
    await replay(script.steps[4], cloud);
    expect(await guest(events)).toEqual([
      ['pointerdown', 'file-copy', true], ['click', 'file-copy', true], ['copy', 'file-copy'],
    ]);
    expect(await session.page.evaluate(events)).toEqual([]);
    expect(await receipt(cloud)).toEqual({ text: '链接已复制', truncated: false });
  }, 30_000);

  it.each([
    ['备份文件', `<div>我的资料 / ${file}.bak</div>`],
    ['正文中的路径', `<div>我的资料 / 上月报告.docx</div><p>请复核我的资料 / ${file}，然后归档。</p>`],
    ['正文独立一行的完整路径', `<div>我的资料 / 上月报告.docx</div><article>引用文件<div>我的资料 / ${file}</div>请复核。</article>`],
  ])('%s 无法证明当前文件身份，即使分享面板仍在也不得复制', async (_, heading) => {
    await guest(install(cloudHtml.replace(`<div>我的资料 / ${file}</div>`, heading)));
    expect(await receipt(cloud)).toEqual({ text: '', truncated: false });
    const result = await run(script.steps[4]);
    expect(await guest(events)).toEqual([]);
    expect(await session.page.evaluate(events)).toEqual([]);
    expect(await receipt(cloud)).toEqual({ text: '', truncated: false });
    expect(result).toMatchObject({ ok: false, failedStepId: expect.any(String), error: expect.stringMatching(/\S/) });
  }, 30_000);
});
