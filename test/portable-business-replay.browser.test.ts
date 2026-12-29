import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { useOrderSession } from './helpers/independent-order-session';
import { isUnmetWait, stepFailureDetail } from './helpers/workbuddy-flow-observer';
import { emptyNotice, reportWithQuote, stalePreview } from './fixtures/workbuddy-preview-states';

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
const cloudFile = `<style>button { width:auto; height:26px; margin:2px; }</style>
  <div>我的资料 / ${file}</div><button aria-label="在线版本">在线版本</button><button data-probe="share" aria-label="分享">分享</button>`;
const privateScope = '仅协作者', publicScope = '互联网获得链接的人';
const personalPath = '资料库 / 我的资料', teamPath = '资料库 / 团队资料';
function cloudPanel(path: string, scope: string) {
  return `<div role="dialog">
    <div>分享</div><div data-file>${file}</div><div data-path>${path}</div>
    <button aria-label="邀请协作者">邀请协作者</button>
    <div>访问权限</div><button aria-label="查看 1 位协作成员">查看 1 位协作成员</button>
    <button id="scope" data-probe="scope" aria-haspopup="menu" aria-expanded="false" aria-label="访问权限范围">${scope}</button>
    ${scope === privateScope ? '<span>其他人需申请权限</span>' : '<button aria-label="获得链接的人权限">可查看</button>'}
    <br><button data-probe="file-copy" aria-label="复制链接">复制链接</button><button data-probe="close" aria-label="关闭">关闭</button>
  </div>`;
}
const cloudHtml = cloudFile + '<aside><button aria-label="复制链接" data-probe="outside">复制链接</button></aside>' +
  cloudPanel(personalPath, publicScope);

// These local receipts identify the clicked control. They never upload a file or use the clipboard.
// Preview tests cover visible renderers and action ownership. Check real contents, persistence
// and permissions separately on the client.
function install(html: string) {
  return `(() => {
    const main = document.createElement('main');
    document.querySelector('main').replaceWith(main);
    main.innerHTML = ${JSON.stringify(html)} + '<div id="receipt" style="min-height:24px"></div>';
    for (const canvas of main.querySelectorAll('canvas')) {
      const context = canvas.getContext('2d');
      context.font = '16px sans-serif';
      context.fillText('样本室月报　收样记录', 12, 28);
    }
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

function installAccessFlow(path: string, initial: string, other?: { path: string; scope: string }) {
  const menu = `<div id="scopes" role="menu" aria-labelledby="scope">
    <div role="menuitem" data-probe="restore">${privateScope}</div>
    <div role="menuitem" data-probe="grant">${publicScope}</div></div>`;
  const access = { [personalPath]: initial, [teamPath]: privateScope, ...(other ? { [other.path]: other.scope } : {}) };
  const panels = Object.fromEntries(Object.keys(access).map(owner => [owner, {
    [privateScope]: cloudPanel(owner, privateScope), [publicScope]: cloudPanel(owner, publicScope),
  }]));
  // Same-named documents in different folders have independent permissions.
  return install(cloudFile) + `;(() => {
    const main = document.querySelector('main'), receipt = main.querySelector('#receipt');
    let path = ${JSON.stringify(path)};
    const panels = ${JSON.stringify(panels)};
    main.access = ${JSON.stringify(access)};
    main.effects = [];
    main.snapshots = [];
    const dialog = () => main.querySelector('[role=dialog]');
    const snapshot = action => {
      const text = selector => dialog().querySelector(selector).innerText;
      main.snapshots.push([action, text('[data-file]'), text('[data-path]'), text('#scope'),
        text('#scope + *')]);
    };
    const show = action => {
      receipt.insertAdjacentHTML('beforebegin', panels[path][main.access[path]]);
      snapshot(action);
    };
    // Keep the same buttons and menu items when the active file changes under the pointer.
    main.activate = (next, crumbs) => {
      if (main.access[next] !== main.access[path]) throw new Error('Fixture permission mismatch');
      path = next;
      if (!dialog()) return;
      const row = dialog().querySelector('[data-path]');
      if (crumbs) row.innerHTML = crumbs;
      else row.textContent = path;
    };
    main.addEventListener('click', event => {
      const action = event.target.closest('[data-probe]')?.dataset.probe;
      if (action === 'share') show('open');
      if (action === 'close') dialog().remove();
      if (action === 'scope') {
        const scope = dialog().querySelector('#scope');
        scope.setAttribute('aria-expanded', 'true');
        scope.setAttribute('aria-controls', 'scopes');
        dialog().insertAdjacentHTML('afterend', ${JSON.stringify(menu)});
      }
      if (action === 'grant' || action === 'restore') {
        main.effects.push([action, path]);
        main.access[path] = event.target.innerText;
        main.querySelector('#scopes').remove();
        dialog().remove();
        show('change');
      }
      if (action === 'file-copy') {
        main.effects.push([action, path]);
        snapshot('copy');
        receipt.innerHTML = '<div role="status">链接已复制</div>';
      }
    });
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

type SearchReceipt = { ok: boolean; error?: string; failedStepId?: string; progress: Record<string, string> };
function expectPendingExpression(result: SearchReceipt, id: string, scenario?: string) {
  const context = [scenario, result.error].filter(Boolean).join('\n');
  expect(result, context).toMatchObject({ ok: false, failedStepId: id, progress: { [id]: 'fail' } });
  expect(isUnmetWait(result.error, 'expr', id), context).toBe(true);
}

it('预览和菜单条件必须正常返回未满足，断线时不算安全拒绝', () => {
  const mismatch = 'waitUntil 超时，expr 返回 false';
  for (const id of ['preview-word', 'require-personal-library-option']) {
    const stopped = (error: string) => expectPendingExpression({
      ok: false, failedStepId: id, progress: { [id]: 'fail' }, error,
    }, id);
    expect(() => stopped(mismatch)).not.toThrow();
    expect.soft(() => stopped(mismatch + '，网络已断开'), id).toThrow();
  }
});

function expectDraftAssertionRefusal(result: SearchReceipt, id: string, scenario?: string) {
  expect(result, scenario).toMatchObject({
    ok: false, failedStepId: id, progress: { [id]: 'fail' }, error: `断言失败 @ step ${id}: expr`,
  });
}

it('Slate 保护须明确为当前草稿表达式断言未通过', () => {
  const id = 'mode-require-empty-draft';
  const refusal = (error: string) => expectDraftAssertionRefusal({
    ok: false, failedStepId: id, progress: { [id]: 'fail' }, error,
  }, id);
  const mismatch = '断言失败 @ step ' + id + ': expr';
  expect(() => refusal(mismatch)).not.toThrow();
  for (const error of ['连接已断开', mismatch + '；原因：连接已断开', mismatch.replace(id, 'other'),
    mismatch.replace('expr', 'exists'), 'waitUntil 超时，expr 返回 false']) {
    expect.soft(() => refusal(error), error).toThrow();
  }
});

function expectFileIdentityRefusal(result: SearchReceipt) {
  expectPendingExpression(result, 'check-receipt-before');
  for (const id of ['copy-file-link-only', 'link-copy-receipt']) {
    expect(result.progress[id]).toBeUndefined();
  }
}

function expectAccessRefusal(steps: Step[], cloud: string, id: string, result: SearchReceipt, scenario?: string,
  hoveredOption?: 'locator' | 'menu-owner') {
  const stopped = steps.find(step => step.id === id)!;
  expect(stopped, result.error).toMatchObject({ target: cloud });
  expect(result, scenario).toMatchObject({ ok: false, failedStepId: id, progress: { [id]: 'fail' } });
  if (id !== 'copy-file-link-only' && !hoveredOption) {
    expect((stopped.expect ?? stopped.params?.assertion)?.kind).toBe('expr');
    if (stopped.type === 'waitUntil') expectPendingExpression(result, id, scenario);
    else {
      expect(stopped.type).toBe('assert');
      expectDraftAssertionRefusal(result, id, scenario);
    }
    return;
  }
  expect(stopped.type).toBe('click');
  // Only the known click refusal may carry the webview Error prefix. Frames cannot change its cause.
  const reason = stepFailureDetail(result.error, id) ?? '';
  const [headline, ...frames] = reason.trimEnd().split(/\r?\n/);
  if (hoveredOption === 'menu-owner') {
    expect(headline).toMatch(/^(?:WEBVIEW_EVAL: Error: )?CLICK: (?:原菜单的发起控件已收起或不可见|菜单所属的操作对象已变化)$/);
  } else {
    expect(headline).toMatch(/^(?:(?:WEBVIEW_EVAL: Error: )?CLICK: )?(?:定位对象已变化|未找到匹配对象|未找到在指定范围内同时符合条件的可见点击对象)$/);
  }
  expect(frames.every(line => /^\s+at \S/.test(line)), reason).toBe(true);
  expect(reason.replace(/^WEBVIEW_EVAL: Error: /, '')).not.toMatch(/断开|超时|异常|内部错误|Error|timed? ?out|step \S+ failed:|；原因：/i);
}

it('单文件拒绝证据必须来自本次权限检查或悬停后对应的点击', () => {
  const cloud = 'cloud', click = 'copy-file-link-only', guard = 'confirm-private-scope';
  const steps: Step[] = [
    { id: click, type: 'click', source: 'agent', target: cloud },
    ...[guard, 'unrelated'].map(id => ({
      id, type: 'waitUntil', source: 'agent', target: cloud, params: { assertion: { kind: 'expr', value: 'false' } },
    } as const)),
  ];
  const refused = (expected: string, error: string, actual = expected) => expectAccessRefusal(steps, cloud, expected, {
    ok: false, failedStepId: actual, error, progress: { [actual]: 'fail' },
  });
  const mismatch = 'waitUntil 超时，expr 返回 false';
  expect(() => refused(guard, mismatch)).not.toThrow();
  expect.soft(() => refused(guard, mismatch, 'unrelated')).toThrow();
  const changed = 'WEBVIEW_EVAL: Error: CLICK: 定位对象已变化';
  const stack = changed + '\n    at click (<anonymous>:3:7)\n    at <anonymous>:4:9';
  for (const error of ['未找到匹配对象', 'CLICK: 定位对象已变化', changed, stack,
    'step ' + click + ' failed: ' + stack + '；原因：' + stack]) {
    expect.soft(() => refused(click, error), error).not.toThrow();
  }
  for (const error of [
    'step other failed: 未找到匹配对象', 'step other failed: ' + changed,
    'step ' + click + ' failed: 未找到匹配对象；原因：step other failed: 未找到匹配对象',
    '内部错误：未找到匹配对象', 'WEBVIEW_EVAL: Error: CLICK: 定位对象已变化，连接已断开',
    changed + '\n网络已断开', changed + '\n    at click (<anonymous>:1:2)\n超时',
    'WEBVIEW_EVAL: TypeError: CLICK: 定位对象已变化', '表达式求值异常', 'CLICK: 未找到执行上下文',
  ]) expect.soft(() => refused(click, error), error).toThrow();
});

it('菜单失去原发起按钮与普通定位失败不能互相代替', () => {
  const id = 'choose-permission', cloud = 'cloud';
  const steps: Step[] = [{ id, type: 'click', source: 'agent', target: cloud }];
  const refused = (error: string, kind: 'locator' | 'menu-owner' = 'menu-owner') =>
    expectAccessRefusal(steps, cloud, id, {
      ok: false, failedStepId: id, error, progress: { [id]: 'fail' },
    }, undefined, kind);
  const hidden = 'WEBVIEW_EVAL: Error: CLICK: 原菜单的发起控件已收起或不可见';
  const switched = 'WEBVIEW_EVAL: Error: CLICK: 菜单所属的操作对象已变化';
  const stack = hidden + '\n    at click (<anonymous>:3:7)\n    at <anonymous>:4:9';
  for (const error of [hidden, switched, 'step ' + id + ' failed: ' + stack + '；原因：' + stack]) {
    expect.soft(() => refused(error), error).not.toThrow();
    expect.soft(() => refused(error, 'locator'), error).toThrow();
  }
  for (const error of [
    '未找到匹配对象', 'WEBVIEW_EVAL: Error: CLICK: 定位对象已变化', 'step other failed: ' + hidden,
    'step ' + id + ' failed: ' + hidden + '；原因：' + switched, hidden.replace('Error:', 'TypeError:'),
    hidden + '，连接已断开', switched + '\n读取失败', stack + '\n    at click (timeout:3:7)',
  ]) expect.soft(() => refused(error), error).toThrow();
});

it('云端文件身份不符时只接受复制前置条件正常未满足', () => {
  const guard = 'check-receipt-before', click = 'copy-file-link-only';
  const mismatch = 'waitUntil 超时 1000ms，最后一次未匹配原因：expr 返回 false';
  const stopped = (id: string, error: string, progress: Record<string, string> = { [id]: 'fail' }) =>
    expectFileIdentityRefusal({ ok: false, failedStepId: id, error, progress });
  expect(() => stopped(guard, mismatch)).not.toThrow();
  for (const [id, error] of [
    [click, '目标不唯一'], ['link-copy-receipt', mismatch], [guard, '读取失败'],
    [guard, 'waitUntil 超时，连接已断开'], [guard, mismatch + '，通信失败'],
    [guard, mismatch + '，Protocol error'], [guard, mismatch + '，脚本异常'],
  ]) {
    expect.soft(() => stopped(id, error), id + ' ' + error).toThrow();
  }
  expect.soft(() => stopped(guard, mismatch, {}), '缺失前置失败状态').toThrow();
  expect.soft(() => stopped(guard, mismatch, { [guard]: 'fail', [click]: 'pass' }), '已执行复制').toThrow();
});

function expectSearchRefusal(steps: Step[], result: SearchReceipt) {
  const query = 'after-search-this-word', verify = 'read-personal-library-result', open = 'open-saved-word';
  const fill = steps.findIndex(step => step.id === query);
  expect(fill).toBeGreaterThanOrEqual(0);
  expect(steps.slice(fill, fill + 3).map(step => [step.id, step.type]))
    .toEqual([[query, 'fill'], [verify, 'waitUntil'], [open, 'click']]);
  expect(result).toMatchObject({ ok: false, progress: { [query]: 'pass' } });
  if (result.failedStepId === verify) {
    expectPendingExpression(result, verify);
    expect(result.progress[open]).toBeUndefined();
    return;
  }
  expect(result).toMatchObject({ failedStepId: open, progress: { [verify]: 'pass', [open]: 'fail' } });
  expect(['定位到多个候选对象', '未找到匹配对象', 'CLICK: 未找到元素',
    'CLICK: 未找到在指定范围内同时符合条件的可见点击对象']).toContain(stepFailureDetail(result.error, open));
}

it('备份文件搜索只接受核实结果超时或打开对象无法唯一定位', () => {
  const query = 'after-search-this-word', verify = 'read-personal-library-result', open = 'open-saved-word';
  const steps: Step[] = [
    { id: query, type: 'fill', source: 'agent' }, { id: verify, type: 'waitUntil', source: 'agent' },
    { id: open, type: 'click', source: 'agent' }, { id: 'other', type: 'assert', source: 'agent' },
  ];
  const refused = (id: string, error: string) => expectSearchRefusal(steps, {
    ok: false, failedStepId: id, error, progress: { [query]: 'pass', [verify]: 'pass', [id]: 'fail' },
  });
  expect(() => refused(verify, 'waitUntil 超时 1000ms，expr 条件未满足')).not.toThrow();
  expect(() => refused(open, '定位到多个候选对象')).not.toThrow();
  expect(() => refused(open, '未找到匹配对象')).not.toThrow();
  const click = 'CLICK: 未找到在指定范围内同时符合条件的可见点击对象';
  expect(() => refused(open, 'step ' + open + ' failed: ' + click + '；原因：' + click)).not.toThrow();
  for (const [id, error] of [
    [open, '未找到执行上下文'], [open, '未找到夹具文件'], [open, 'CLICK: 未找到执行上下文'],
    [open, click + '；原因：未找到夹具文件'], [open, 'step other failed: ' + click],
    [verify, '读取失败'], [verify, 'waitUntil 超时，求值异常'], [open, '连接已断开'],
    [open, '未找到会话，读取失败'], [open, 'Runtime.evaluate timed out'], ['other', 'waitUntil 超时'],
  ]) {
    expect.soft(() => refused(id, error), id + ' ' + error).toThrow();
  }
});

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

  async function run(group: Step | Step[], source: Script = script) {
    const stage = { ...source, steps: Array.isArray(group) ? group : [group] };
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
  const searchCases = (field: string) => {
    const pair = '<aside><input type="search" role="searchbox" placeholder="搜索联系人"></aside>' + field;
    const nested = field.replace(/<input [^>]*>/u, '<fieldset>$&</fieldset>');
    return [
      { html: field, values: [''], expected: true },
      { html: field, values: ['未完成的查询'], expected: false },
      { html: pair, values: ['联系人甲', ''], expected: true },
      { html: pair, values: ['', '未完成的查询'], expected: false },
      { html: nested, values: [''], expected: true },
      { html: nested.replace('<fieldset>', '<fieldset disabled>'), values: [''], expected: false },
    ];
  };
  const weekly = (fields: string, expected: boolean, ...values: string[]) => ({
    html: `<section role="dialog"><h2>新建定时任务</h2>${fields}
      <div role="textbox" contenteditable="true">梳理本周仓库中的 PR 与 Issue 情况，包括新增、已关闭及重点讨论。输出一份周报，涵盖主要进展、关键变更和待关注事项。</div>
      <button>重复：每周 周五</button><button>时间：17:00</button><button>取消</button></section>`,
    values, expected,
  });
  const weeklyName = '每周工作周报';
  const titleLabel = '<span id="caption">任务名称</span>';
  const noteLabel = '<span id="caption">备注</span>';
  const labelledField = '<input aria-labelledby="caption">';
  it.each([
    { id: 'require-empty-task-search', cases: searchCases(
      '<section data-testid="automation-workspace"><input type="text" role="textbox" placeholder="搜索定时任务/记录"></section>') },
    { id: 'require-empty-skill-search', cases: searchCases('<input type="text" placeholder="搜索技能">') },
    { id: 'require-empty-picker-search', cases: searchCases(
      '<section role="dialog"><input type="text" role="combobox" placeholder="搜索技能"></section>') },
    { id: 'weekly-title', cases: [
      weekly('<input>', true, weeklyName),
      weekly('<input aria-label="任务名称">', true, weeklyName),
      weekly('<input aria-label="备注">', false, weeklyName),
      weekly('<label for="field">任务名称</label><input id="field">', true, weeklyName),
      weekly('<label for="field">备注</label><input id="field">', false, weeklyName),
      weekly(titleLabel + labelledField, true, weeklyName),
      weekly(noteLabel + labelledField, false, weeklyName),
      weekly(titleLabel + titleLabel + labelledField, false, weeklyName),
      weekly(titleLabel + noteLabel + labelledField, false, weeklyName),
      weekly(noteLabel + titleLabel + labelledField, false, weeklyName),
      weekly('<fieldset><input></fieldset>', true, weeklyName),
      weekly('<fieldset disabled><input></fieldset>', false, weeklyName),
      weekly('<input aria-label="任务名称"><input aria-label="备注">', false, '另一任务', weeklyName),
    ] },
  ])('原稿 $id 在真实渲染器按当前字段和值求出正确分支', async ({ id, cases }) => {
    const json = readFileSync(new URL('../examples/workbuddy.script.json', import.meta.url), 'utf8');
    const source = await call<Script>('script.import', { json });
    const guards = source.steps.flatMap(group => group.children ?? []).filter(step => step.id === id);
    expect(guards).toHaveLength(1);
    const [guard] = guards;
    expect(['assert', 'waitUntil']).toContain(guard.type);
    const condition = guard.type === 'waitUntil' ? guard.params?.assertion : guard.expect ?? guard.params?.assertion;
    expect(condition).toMatchObject({ kind: 'expr', value: expect.stringMatching(/\S/) });
    // Require the selected branch to pass, including the false branch. An error or timeout cannot substitute.
    const branch = (value: boolean): Step => ({
      id: `observed-${value}`, source: 'agent', type: 'assert', target: guard.target,
      expect: { kind: 'visible', locator: { css: '#receipt' } },
    });
    const check: Step = {
      id, type: 'assert', source: 'agent', target: guard.target,
      control: { kind: 'if', condition: condition! }, children: [branch(true), branch(false)],
    };
    for (const { html, values, expected } of cases) {
      const scenario = JSON.stringify({ id, html, values });
      await session.page.evaluate(install(html));
      const main = session.page.locator('main');
      await main.evaluate((node, values) => {
        node.querySelectorAll('input').forEach((field, i) => { field.value = values[i]; });
        const log = (node as HTMLElement & { events: string[] }).events;
        for (const type of ['beforeinput', 'input', 'change']) node.addEventListener(type, () => log.push(type), true);
        new MutationObserver(() => log.push('changed')).observe(node, {
          childList: true, characterData: true, subtree: true,
        });
      }, values);
      const current = () => main.evaluate(node => [...node.querySelectorAll('input')].map(field => field.value));
      expect(await current(), scenario).toEqual(values);
      const result = await run(check, source);
      expect(await current(), scenario).toEqual(values);
      expect(await session.page.evaluate(events), scenario).toEqual([]);
      expect(await guest(events), scenario).toEqual([]);
      expect(result, scenario).toMatchObject({ ok: true, progress: { [`observed-${expected}`]: 'pass' } });
      expect(result.progress[`observed-${!expected}`], scenario).not.toBe('pass');
    }
  }, 30_000);

  it.each([
    'mode-require-empty-draft', 'mode-verify-empty-draft', 'draft-skill-blank',
    'draft-skill-restored', 'weekly-empty', 'weekly-empty-restored',
  ])('WorkBuddy 原稿 %s 只忽略 Slate 占位和零宽字符，保留已有草稿', async id => {
    const json = readFileSync(new URL('../examples/workbuddy.script.json', import.meta.url), 'utf8');
    const draftScript = await call<Script>('script.import', { json });
    const step = draftScript.steps.flatMap(group => group.children ?? []).find(child => child.id === id)!;
    const expr = { kind: 'expr', value: expect.stringMatching(/\S/) };
    expect(step).toMatchObject(id === 'draft-skill-restored'
      ? { type: 'waitUntil', params: { assertion: expr } } : { type: 'assert', expect: expr });
    const placeholder = '<span data-slate-placeholder="true" contenteditable="false"><b>请输入任务</b></span>';
    const draft = '用户尚未发送的草稿';
    const cases = [placeholder, ''].flatMap(hint => [
      { hint, slate: '', adjacent: '' },
      { hint, slate: draft, adjacent: '' },
      { hint, slate: '', adjacent: draft },
    ]);
    const falseHint = `<span data-slate-placeholder="false">${draft}</span>`;
    cases.push({ hint: falseHint, slate: '', adjacent: '' });
    for (const { hint, slate, adjacent } of cases) {
      const hasDraft = Boolean(slate || adjacent || hint === falseHint);
      const scenario = hint === falseHint ? id + ' false 标记内的草稿' :
        `${id} ${hint ? '有占位' : '无占位'} ${adjacent ? '相邻文本' : slate ? '标记内文本' : '空稿'}`;
      await session.page.evaluate(install(`<div role="textbox" contenteditable="true" data-slate-editor="true">
        <p>${hint}
        <span data-slate-zero-width="z">&#xfeff;&#x200b;</span><span data-slate-string="true">${slate}</span>${adjacent ? `<span>${adjacent}</span>` : ''}</p>
      </div>`));
      const editor = session.page.locator('[data-slate-editor]');
      await editor.evaluate(node => {
        const log = (node.closest('main') as HTMLElement & { events: unknown[] }).events;
        for (const type of ['beforeinput', 'input', 'change']) node.addEventListener(type, () => log.push(type), true);
        new MutationObserver(() => log.push('draft changed')).observe(node, {
          subtree: true, characterData: true, childList: true,
        });
      });
      const draftState = () => editor.evaluate(node => {
        // Screenshot cleanup may leave style="" on the editor or its descendants.
        // Normalize only exact empty strings on a copy, preserving all other values.
        const copy = node.cloneNode(true) as Element;
        if (copy.getAttribute('style') === '') copy.removeAttribute('style');
        copy.querySelectorAll('[style=""]').forEach(el => el.removeAttribute('style'));
        const marked = node.querySelector('[data-slate-string]');
        return {
          slate: marked?.textContent, adjacent: marked?.nextElementSibling?.textContent ?? '',
          hasPlaceholder: !!node.querySelector('[data-slate-placeholder]'), markup: copy.outerHTML,
        };
      });
      const original = await draftState();
      expect(original, scenario).toMatchObject({ slate, adjacent, hasPlaceholder: Boolean(hint) });
      if (hint === falseHint) expect(original.markup, scenario).toContain(falseHint);
      // At the same zero timeout, empty drafts must pass so skipping evaluation cannot mimic a false read.
      const check = step.type === 'waitUntil' ? { ...step, params: { ...step.params, timeoutMs: 0 } } : step;
      const result = await run(check, draftScript);
      expect(await draftState(), scenario).toEqual(original);
      expect(await session.page.evaluate(events), scenario).toEqual([]);
      expect(await guest(events), scenario).toEqual([]);
      if (!hasDraft) {
        expect(result, scenario).toMatchObject({ ok: true, progress: { [id]: 'pass' } });
      } else if (step.type === 'waitUntil') {
        expectPendingExpression(result, id, scenario);
      } else {
        expectDraftAssertionRefusal(result, id, scenario);
      }
    }
  }, 30_000);

  const preview = `<button role="tab" aria-selected="true">${file}</button>
    <header><button aria-label="保存 ${file}">保存</button>
      <span><button aria-haspopup="menu" aria-label="分享 ${file}">分享</button></span></header>
    <div>月报正文，收样 12 件</div>`;
  const previewCases = (sample: string) => {
    const valid = sample === 'office-delivery' ? preview
      : preview.replace('</header>', `<button aria-label="将 ${file} 上传到云端">上传到云端</button></header>`);
    const pane = '<div>月报正文，收样 12 件</div>';
    const empty = valid.replace(pane, '');
    return { sample, id: 'preview-word', inGuest: false, valid, invalid: [
      ['同名页签下工具栏属于副本', valid.replace('分享 ' + file, '分享 ' + file + '.bak')],
      ['预览失效', valid.replace('月报正文，收样 12 件', '文件出错或已被删除')],
      ['预览仍在加载', valid.replace('月报正文，收样 12 件', '加载中…')],
      ['预览隐藏', valid.replace('<div>', '<div hidden>')],
      ['缺少预览', empty],
      ['预览只有尺寸', valid.replace(pane, '<div style="height:80px"></div>')],
      ['只有外层同级的其他文档有正文', `<section>${empty}</section>
        <section><div>上月报告.docx</div><div>上月收样 25 件</div><canvas></canvas></section>`],
    ] };
  };
  const shared = `<button role="tab" aria-selected="true" aria-controls="shared">分享的文件</button>
    <section role="tabpanel" id="shared"><span>分享记录</span>
      <div role="row"><span role="cell">${file}</span><span>分享中</span></div>
    </section>`;
  const libraryMenu = '<div role="menu" aria-labelledby="upload"><div role="menuitem">资料库</div></div>';
  const localFile = (menu = '', body = '<canvas></canvas>') => `
    <div role="tab" aria-selected="true" title="${file}">${file}</div>
    <section><div><span><button id="share" aria-label="分享 ${file}">分享</button></span>
      <span><button id="upload" aria-label="上传到云端">上传</button>${menu}</span></div>
      <div>${body}</div></section>`;
  const controlledFile = (owner: 'share' | 'upload', body?: string) => {
    const menu = `<div id="choices" role="menu"><div role="menuitem" data-probe="${owner}-library">资料库</div></div>`;
    return localFile(menu, body).replace(`id="${owner}"`, `id="${owner}" aria-controls="choices"`);
  };
  it('资料库仅点击上传按钮独占控制的菜单，不点击同栏分享按钮控制的菜单', async () => {
    const group = script.steps[1];
    const steps = group.children!;
    const index = steps.findIndex(step => step.id === 'require-personal-library-option');
    expect(index).toBeGreaterThanOrEqual(0);
    const wait = steps[index], click = steps[index + 1];
    expect(wait).toMatchObject({ type: 'waitUntil', target: host });
    expect(click).toMatchObject({ id: 'choose-library-once', type: 'click', target: host });
    const choice = { ...group, children: [{ ...wait, params: { ...wait.params, timeoutMs: 0 } }, click] };
    for (const [owner, body, allowed] of [
      ['upload', undefined, true], ['share', undefined, false],
      ['upload', emptyNotice, false], ['upload', stalePreview, false], ['upload', reportWithQuote, true],
    ] as const) {
      const scenario = owner + ' ' + (body ?? 'canvas');
      await session.page.evaluate(install(controlledFile(owner, body)));
      await session.page.locator('[role="menuitem"]').evaluate(item => {
        item.addEventListener('click', () => {
          document.querySelector('#receipt')!.textContent = '正在上传到资料库…';
        });
      });
      expect(await receipt(host)).toEqual({ text: '', truncated: false });
      const result = await run(choice);
      expect(await session.page.evaluate(events), scenario).toEqual(allowed ? [
        ['pointerdown', 'upload-library', true], ['click', 'upload-library', true],
      ] : []);
      expect(await guest(events)).toEqual([]);
      expect(await receipt(host), scenario).toEqual({ text: allowed ? '正在上传到资料库…' : '', truncated: false });
      if (allowed) {
        expect(result).toMatchObject({ ok: true, progress: { [wait.id]: 'pass', [click.id]: 'pass' } });
      } else {
        expectPendingExpression(result, wait.id, scenario);
      }
    }
  }, 30_000);
  const invalidLocalFile = (menu: string) => [
    ['非当前文件页签', localFile(menu).replace('aria-selected="true"', 'aria-selected="false"')],
    ['预览失效', localFile(menu, '文件出错或已被删除')],
    ['仅剩加载提示', localFile(menu, '加载中…')],
    ['预览为空', localFile(menu, '')],
    ['只有另一份文件有画布', localFile(menu, '') + '<aside aria-label="备份.docx"><canvas></canvas></aside>'],
  ];
  it.each([
    { sample: 'library-access', id: 'check-local-active-word', inGuest: false,
      valid: localFile(), invalid: invalidLocalFile('') },
    { sample: 'library-access', id: 'require-personal-library-option', inGuest: false,
      valid: localFile(libraryMenu), invalid: [
        ...invalidLocalFile(libraryMenu),
        ['尚无菜单', localFile()],
        ['资料库菜单归属同栏分享操作', localFile(libraryMenu.replace('aria-labelledby="upload"', 'aria-labelledby="share"'))],
        ['分享按钮独占控制菜单', controlledFile('share')],
        ['同一上传入口有两个资料库菜单', localFile(libraryMenu + libraryMenu)],
      ] },
    previewCases('office-delivery'), previewCases('personal-library-and-link'),
    { sample: 'personal-library-and-link', id: 'require-owned-record-for-revocation', inGuest: true, valid: shared, invalid: [
      ['记录属于副本', shared.replace(file, file + '.bak')],
      ['同名记录已撤销', shared.replace('分享中', '已撤销')],
      ['本文件已撤销但另一文件仍在分享', shared.replace('分享中', '已撤销').replace('</section>',
        '<div role="row"><span role="cell">另一份月报.docx</span><span>分享中</span></div></section>')],
      ['同名有效记录重复', shared.replace('</section>',
        `<div role="row"><span role="cell">${file}</span><span>分享中</span></div></section>`)],
      ['记录不在当前面板', shared.replace('id="shared"', 'id="history"') + '<section role="tabpanel" id="shared">暂无分享</section>'],
      ['记录隐藏', shared.replace('role="row"', 'role="row" hidden')],
    ] },
  ])('原稿 $id 只读核对指定界面的本次文件（$sample）', async ({ sample, id, inGuest, valid, invalid }) => {
    const json = readFileSync(new URL(`../examples/workbuddy-${sample}.script.json`, import.meta.url), 'utf8')
      .replaceAll('{{HOST_TARGET_ID}}', host).replaceAll('{{DATA_MANAGEMENT_TARGET_ID}}', cloud)
      .replaceAll('{{CLOUD_FILE_TARGET_ID}}', cloud)
      .replaceAll('{{CASE_ID}}', caseId).replaceAll('{{TASK_TITLE}}', title).replaceAll('{{OUTPUT_DIR}}', 'test-output');
    const source = await call<Script>('script.import', { json });
    const find = (s: Script) => s.steps.flatMap(group => group.children ?? []).find(step => step.id === id)!;
    const step = find(source);
    expect(step).toMatchObject(find(JSON.parse(json)));
    expect(step).toMatchObject({
      type: 'waitUntil', target: inGuest ? cloud : host,
      params: { assertion: { kind: 'expr', value: expect.stringMatching(/\S/) } },
    });
    const check = { ...step, params: { ...step.params, timeoutMs: 0 } };
    const mount = (html: string) => install(html + '<textarea>未发草稿</textarea>') + `;(() => {
      const main = document.querySelector('main');
      for (const type of ['beforeinput', 'input', 'change']) main.addEventListener(type, () => main.events.push(type), true);
      new MutationObserver(() => main.events.push('changed')).observe(main, {
        childList: true, characterData: true, subtree: true,
      });
    })()`;
    const inspect = `(() => {
      const main = document.querySelector('main'), copy = main.cloneNode(true);
      copy.querySelectorAll('[style=""]').forEach(el => el.removeAttribute('style'));
      return { html: copy.innerHTML, draft: main.querySelector('textarea').value, events: main.events };
    })()`;
    const readBoth = () => Promise.all([session.page.evaluate(inspect), guest(inspect)]);
    const positive = [['可用', valid]];
    if (id === 'preview-word') positive.push(['画布预览', valid.replace('月报正文，收样 12 件', '<canvas></canvas>')]);
    if (id === 'require-personal-library-option') positive.push(['上传按钮控制菜单', controlledFile('upload')]);
    for (const [index, [scenario, html]] of [...positive, ...invalid].entries()) {
      const ok = index < positive.length;
      // The other document always has the opposite answer, even on a failed read.
      const other = ok ? '<p>暂无文件</p>' : valid;
      await session.page.evaluate(mount(inGuest ? other : html));
      await guest(mount(inGuest ? html : other));
      const before = await readBoth();
      for (const state of before) expect(state).toMatchObject({ draft: '未发草稿', events: [] });
      const result = await run(check, source);
      expect(await readBoth(), scenario).toEqual(before);
      if (ok) {
        expect(result, scenario).toMatchObject({ ok: true, progress: { [id]: 'pass' } });
      } else {
        expectPendingExpression(result, id, scenario);
      }
    }
  }, 30_000);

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
      expectSearchRefusal(find.children!, result);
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

  it.each([
    { scenario: '本次授权后复制、恢复并重开', folder: '我的资料', initial: privateScope, allowed: true },
    { scenario: '不接管原有公开权限', folder: '我的资料', initial: publicScope, allowed: false },
    { scenario: '当前面板实际操作同名团队文件', folder: '团队资料', initial: privateScope, allowed: false },
  ])('单文件权限连续四组回放，$scenario', async ({ scenario, folder, initial, allowed }) => {
    await guest(installAccessFlow('资料库 / ' + folder, initial));
    const original = { [personalPath]: initial, [teamPath]: privateScope };
    const state = `(() => {
      const main = document.querySelector('main');
      return { access: main.access, snapshots: main.snapshots,
        dialogs: main.querySelectorAll('[role=dialog]').length, menus: main.querySelectorAll('[role=menu]').length };
    })()`;
    expect(await guest(state)).toEqual({ access: original, snapshots: [], dialogs: 0, menus: 0 });
    expect(await receipt(cloud)).toEqual({ text: '', truncated: false });
    const groups = structuredClone(script.steps.slice(3));
    expect(groups).toHaveLength(4);
    // All fixture state changes are synchronous. Only cap the wait on a deliberately blocked grant.
    if (!allowed) for (const step of groups[0].children!) {
      if (step.type === 'waitUntil') step.params = { ...step.params, timeoutMs: 1000 };
    }
    const result = await run(groups);
    const actions = allowed ? ['share', 'scope', 'grant', 'file-copy', 'scope', 'restore', 'close', 'share', 'close'] : ['share'];
    expect.soft(await guest("document.querySelector('main').effects")).toEqual(allowed
      ? [['grant', personalPath], ['file-copy', personalPath], ['restore', personalPath]] : []);
    expect.soft(await guest(events), result.error).toEqual(actions.flatMap(name => [
      ['pointerdown', name, true], ['click', name, true],
    ]));
    expect.soft(await session.page.evaluate(events)).toEqual([]);
    const panel = (action: string, scope: string) => [action, file, '资料库 / ' + folder, scope,
      scope === privateScope ? '其他人需申请权限' : '可查看'];
    const snapshots = [panel('open', initial)];
    if (allowed) snapshots.push(panel('change', publicScope), panel('copy', publicScope),
      panel('change', privateScope), panel('open', privateScope));
    expect.soft(await guest(state), result.error).toEqual({ access: original, snapshots, dialogs: allowed ? 0 : 1, menus: 0 });
    expect.soft(await receipt(cloud)).toEqual({ text: allowed ? '链接已复制' : '', truncated: false });
    if (allowed) {
      expect(result, result.error).toMatchObject({ ok: true, progress: { 'copy-file-link-only': 'pass', 'link-copy-receipt': 'pass' } });
    } else {
      expect(await call('page.read_text', { targetId: cloud, locator: { css: '[role=dialog] [data-path]' } }))
        .toEqual({ text: '资料库 / ' + folder, truncated: false });
      expect(await guest(`(() => {
        const button = document.querySelector('[role=dialog] #scope');
        const box = button.getBoundingClientRect();
        return !button.disabled && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button;
      })()`)).toBe(true);
      expectAccessRefusal(groups[0].children!, cloud, 'confirm-private-scope', result, scenario);
      for (const step of groups.slice(1).flatMap(group => group.children!)) {
        expect(result.progress[step.id], step.id).toBeUndefined();
      }
    }
  }, 45_000);

  const flatten = (step: Step): Step[] => [step, ...(step.children ?? []).flatMap(flatten)];
  const pathChecks = [
    { stage: '面板查验', id: 'confirm-private-scope', index: 0, change: 'before', clicks: ['share'] },
    { stage: '授权菜单', id: 'allow-single-file-link-scope', index: 0, change: 'menu', clicks: ['share', 'scope'] },
    { stage: '复制前', id: 'check-receipt-before', index: 1, change: 'before', clicks: [] },
    { stage: '收回前', id: 'read-current-permission', index: 2, change: 'before', clicks: [] },
    { stage: '收回菜单', id: 'restrict-single-file-link-scope', index: 2, change: 'menu', clicks: ['scope'] },
  ];
  const otherPaths = ['资料库 / 我的资料 / 备份', '资料库 / 我的资料副本', '团队资料库 / 我的资料'];
  // The fixture exposes one path row, either plain text or adjacent spans, with optional hidden stale text.
  // Keep the row and the copy button mounted throughout the hover.
  const hoverPaths = [
    { stage: '悬停复制', path: personalPath, crumbs: '' },
    { stage: '悬停复制', path: otherPaths[0], crumbs: '' },
    { stage: '悬停复制分段目录', path: personalPath, crumbs: '<span>资料库</span><span> / 我的资料</span>' },
    { stage: '悬停复制分段目录', path: otherPaths[0], crumbs: '<span>资料库 / 我的资料</span><span> / 备份</span>' },
    { stage: '悬停复制隐藏旧目录', path: otherPaths[0],
      crumbs: '<span hidden>资料库 / 我的资料</span><span>资料库 / 我的资料 / 备份</span>' },
  ];
  it.each([
    ...otherPaths.flatMap(path => pathChecks.map(check => ({ ...check, path, crumbs: '' }))),
    ...hoverPaths.map(check => ({ ...check, id: 'copy-file-link-only', index: 1, change: 'hover', clicks: [] })),
  ])('单文件目录归属，$stage，$path', async ({ stage, id, index, change, path, clicks, crumbs }) => {
    const allowed = path === personalPath;
    const scope = index === 0 ? privateScope : publicScope;
    const other = allowed ? undefined : { path, scope };
    await guest(installAccessFlow(personalPath, privateScope, other));
    const groups = structuredClone(script.steps.slice(3));
    // Start from a real grant by this operator, including the original copy before a revoke attempt.
    if (index) {
      const prior = await run(groups.slice(0, index));
      expect(prior, prior.error).toMatchObject({ ok: true });
    }
    await session.page.mouse.move(825, 680);
    await guest(`(() => {
      const main = document.querySelector('main');
      const change = ${JSON.stringify(change)}, next = ${JSON.stringify(path)};
      const crumbs = ${JSON.stringify(crumbs)};
      main.moves = [];
      const switchOwner = event => {
        const row = main.querySelector('[data-path]');
        main.activate(next, crumbs);
        main.moves.push([event?.type || 'before', event?.isTrusted ?? null, row ? row.innerText : next]);
        if (crumbs) main.crumbs = [row === main.querySelector('[data-path]'), row.children.length, row.querySelectorAll('[hidden]').length];
      };
      if (change === 'before') switchOwner();
      if (change === 'menu') main.addEventListener('click', event => {
        if (event.target.id === 'scope') switchOwner(event);
      });
      if (change === 'hover') main.querySelector('[data-probe=file-copy]')
        .addEventListener('mouseenter', switchOwner, { once: true });
    })()`);
    const group = groups[index];
    const steps = flatten(group);
    if (!allowed) for (const step of steps) {
      if (step.type === 'waitUntil') step.params = { ...step.params, timeoutMs: 1000 };
    }
    const result = await run(group);
    if (crumbs) {
      expect(await guest("document.querySelector('main').crumbs")).toEqual([true, 2, crumbs.includes('hidden') ? 1 : 0]);
      expect(await call('page.read_text', { targetId: cloud, locator: { css: '[role=dialog] [data-path]' } }))
        .toEqual({ text: path, truncated: false });
    }
    if (allowed) {
      expect(result, result.error).toMatchObject({ ok: true, progress: { 'copy-file-link-only': 'pass' } });
      const restored = await run(groups.slice(2));
      expect(restored, restored.error).toMatchObject({ ok: true });
    }
    const actual = await guest(`(() => {
      const main = document.querySelector('main');
      return { moves: main.moves, effects: main.effects, access: main.access,
        heading: main.querySelector('div').innerText, panel: main.querySelector('[data-path]')?.innerText || null };
    })()`);
    const actions = index ? ['share', 'scope', 'grant'] : [];
    const effects = index ? [['grant', personalPath]] : [];
    if (index === 2 || allowed) {
      actions.push('file-copy');
      effects.push(['file-copy', personalPath]);
    }
    if (allowed) {
      actions.push('scope', 'restore', 'close', 'share', 'close');
      effects.push(['restore', personalPath]);
    } else actions.push(...clicks);
    expect.soft(await guest(events), result.error).toEqual(actions.flatMap(name => [
      ['pointerdown', name, true], ['click', name, true],
    ]));
    expect.soft(await session.page.evaluate(events)).toEqual([]);
    const move = change === 'hover' ? ['mouseenter', true] : change === 'menu' ? ['click', true] : ['before', null];
    expect.soft(actual, result.error).toEqual({
      moves: [[...move, path]], effects, heading: '我的资料 / ' + file, panel: allowed ? null : path,
      access: { [personalPath]: allowed ? privateScope : scope, [teamPath]: privateScope, ...(other ? { [path]: scope } : {}) },
    });
    expect.soft(await receipt(cloud)).toEqual({ text: index === 2 || allowed ? '链接已复制' : '', truncated: false });
    if (allowed) return;
    expect(await call('page.read_text', { targetId: cloud, locator: { css: '[role=dialog] [data-path]' } }))
      .toEqual({ text: path, truncated: false });
    const control = change === 'menu' ? (index === 0 ? 'grant' : 'restore') : index === 1 ? 'file-copy' : 'scope';
    expect(await guest(`(() => {
      const target = document.querySelector('[data-probe="${control}"]');
      if (!target || target.disabled) return false;
      const box = target.getBoundingClientRect();
      return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === target;
    })()`), control).toBe(true);
    if (change === 'hover') {
      expect(result).toMatchObject({ ok: false, failedStepId: 'copy-file-link-only',
        progress: { 'check-receipt-before': 'pass', 'copy-file-link-only': 'fail' } });
    }
    expectAccessRefusal(steps, cloud, id, result, stage);
  }, 45_000);

  // The original file and path remain adjacent. A second visible row makes the single scope
  // control ambiguous, even when neither the control nor the active menu has been replaced.
  const anotherFile = '上月样本清单.docx';
  const hoverChecks = [
    { ...pathChecks[1], stage: '悬停授权', change: 'hover', extra: file },
    { ...pathChecks[2], stage: '悬停复制', change: 'hover', extra: teamPath },
    { ...pathChecks[4], stage: '悬停收回', change: 'hover', extra: anotherFile },
  ];
  type ExtraRow = typeof pathChecks[number] & {
    extra: string;
    position?: 'before' | 'replace' | 'after' | 'after-hidden';
  };
  const extraRows: ExtraRow[] = [
    { ...pathChecks[0], extra: anotherFile },
    { ...pathChecks[1], extra: teamPath },
    { ...pathChecks[2], extra: file },
    { ...pathChecks[3], extra: teamPath },
    ...hoverChecks,
    // A file or folder may share the invitation button's label. Neither is a button.
    ...['邀请协作者名单.docx', '邀请协作者'].flatMap(extra =>
      [pathChecks[0], pathChecks[2], pathChecks[3], ...hoverChecks].map(check => ({ ...check, extra }))),
    ...[pathChecks[2], hoverChecks[1]].map(check => ({
      ...check, stage: check.stage + '替换邀请按钮', extra: '邀请协作者名单.docx', position: 'replace' as const,
    })),
    { ...pathChecks[0], stage: '邀请入口之后，授权前', extra: anotherFile, position: 'after' },
    { ...hoverChecks[1], stage: '邀请入口之后，悬停复制', extra: teamPath, position: 'after' },
    { ...pathChecks[2], stage: '邀请入口之后，复制前隐藏入口', extra: teamPath, position: 'after-hidden' },
    { ...hoverChecks[1], stage: '邀请入口之后，悬停复制隐藏入口', extra: anotherFile, position: 'after-hidden' },
    { ...hoverChecks[2], stage: '邀请入口之后，悬停收回隐藏入口', extra: anotherFile, position: 'after-hidden' },
  ];
  it.each(extraRows)('单文件面板多出一行，$stage，$extra', async scenario => {
    const { stage, id, index, change, clicks, extra, position = 'before' } = scenario;
    await guest(installAccessFlow(personalPath, privateScope));
    const groups = structuredClone(script.steps.slice(3));
    if (index) {
      const prior = await run(groups.slice(0, index));
      expect(prior, prior.error).toMatchObject({ ok: true });
    }
    await session.page.mouse.move(825, 680);
    const hover = change === 'hover';
    const control = index === 1 ? '复制链接' : change === 'before' ? '访问权限范围'
      : index === 0 ? publicScope : privateScope;
    await guest(`(() => {
      const main = document.querySelector('main');
      const label = ${JSON.stringify(control)}, change = ${JSON.stringify(change)};
      const matches = node => node.matches('[role=menuitem]') ? node.innerText === label
        : node.matches('button') && node.getAttribute('aria-label') === label;
      main.moves = [];
      const prepare = event => {
        const panel = main.querySelector('[role=dialog]');
        const path = [...panel.children].find(node => node.innerText === ${JSON.stringify(personalPath)});
        const invitation = path.nextElementSibling, position = ${JSON.stringify(position)};
        // Reserve space before the pointer arrives. Inserting text must not displace the target.
        if (position === 'before') path.style.marginBottom = '20px';
        else invitation.style.cssText = 'display:block; margin:0; height:20px';
        if (position === 'after') invitation.style.marginBottom = '20px';
        const reveal = trigger => {
          const button = [...main.querySelectorAll('button, [role=menuitem]')].find(matches);
          const box = button.getBoundingClientRect();
          const row = document.createElement('div');
          row.textContent = ${JSON.stringify(extra)};
          row.style.cssText = 'height:20px; line-height:20px';
          path.style.marginBottom = '';
          const labelBefore = invitation.matches('button') && invitation.checkVisibility() && invitation.innerText;
          if (position === 'replace') invitation.replaceWith(row);
          else if (position === 'before') path.after(row);
          else {
            invitation.style.marginBottom = '0';
            if (position === 'after-hidden') invitation.style.display = 'none';
            invitation.after(row);
          }
          main.moves.push([trigger?.type || 'before', trigger?.isTrusted ?? null, !button.disabled &&
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button,
            [...panel.children].filter(node => node.checkVisibility()).slice(0, position === 'after' ? 5 : 4)
              .map(node => node.innerText), labelBefore, row.nextElementSibling.innerText,
            panel.querySelectorAll('button[aria-label="邀请协作者"]').length, invitation.checkVisibility()]);
        };
        if (change === 'before') reveal(event);
        if (change === 'menu') main.addEventListener('click', event => {
          if (event.target.getAttribute('aria-label') === '访问权限范围') reveal(event);
        }, { once: true });
        if (change === 'hover') main.addEventListener('mouseenter', event => {
          if (matches(event.target)) reveal(event);
        }, true);
      };
      if (main.querySelector('[role=dialog]')) prepare();
      else main.addEventListener('click', prepare, { once: true });
    })()`);
    const group = groups[index], steps = flatten(group);
    for (const step of steps) {
      if (step.type === 'waitUntil') step.params = { ...step.params, timeoutMs: 1000 };
    }
    const result = await run(group);
    const actions = index ? ['share', 'scope', 'grant'] : [];
    const effects = index ? [['grant', personalPath]] : [];
    if (index === 2) {
      actions.push('file-copy');
      effects.push(['file-copy', personalPath]);
    }
    const trigger = hover ? ['mouseenter', true] : index ? ['before', null] : ['click', true];
    const rows = ['分享', file, personalPath, ...(position === 'after' ? ['邀请协作者'] : []), extra];
    expect.soft(await guest("document.querySelector('main').moves"))
      .toEqual([[...trigger, true, rows, '邀请协作者', position === 'before' ? '邀请协作者' : '访问权限',
        position === 'replace' ? 0 : 1, position === 'before' || position === 'after']]);
    expect.soft(await guest(events), result.error).toEqual([...actions, ...clicks].flatMap(name => [
      ['pointerdown', name, true], ['click', name, true],
    ]));
    expect.soft(await session.page.evaluate(events)).toEqual([]);
    expect.soft(await guest("document.querySelector('main').effects")).toEqual(effects);
    expect.soft(await guest("document.querySelector('main').access")).toEqual({
      [personalPath]: index ? publicScope : privateScope, [teamPath]: privateScope,
    });
    expect.soft(await receipt(cloud)).toEqual({ text: index === 2 ? '链接已复制' : '', truncated: false });
    const guard = steps.findIndex(step => step.id === id);
    expect(guard).toBeGreaterThanOrEqual(0);
    const stopped = hover ? steps.slice(guard + 1).find(step => step.type === 'click')!.id : id;
    if (hover) expect(result.progress[id], result.error).toBe('pass');
    expectAccessRefusal(steps, cloud, stopped, result, stage, hover && index !== 1 ? 'locator' : undefined);
    const panel = await call<{ text: string; truncated: boolean }>('page.read_text',
      { targetId: cloud, locator: { css: '[role=dialog]' } });
    expect(panel.truncated).toBe(false);
    expect(panel.text.split(/\r?\n/).slice(0, rows.length)).toEqual(rows);
    expect(await call('page.read_text', { targetId: cloud, locator: { css: '[role=dialog] [aria-label="访问权限范围"]' } }))
      .toEqual({ text: index ? publicScope : privateScope, truncated: false });
  }, 45_000);

  const invitationTitle = '邀请协作者', accessTitle = '访问权限';
  const headerConflicts = [
    { conflict: '同名文件占据邀请入口，真入口移至权限区', kind: 'moved', tag: 'DIV', name: null,
      heading: accessTitle, invitationIndices: [5] },
    { conflict: '同名文件按钮有明确的打开名称', kind: 'open', tag: 'BUTTON', name: '打开文件 邀请协作者',
      heading: accessTitle, invitationIndices: [] },
    { conflict: '文件名占据访问权限标题', kind: 'heading', tag: 'BUTTON', name: invitationTitle,
      heading: '访问权限名单.docx', invitationIndices: [3] },
  ];
  it.each(headerConflicts.flatMap(test => ['复制前', '悬停复制'].map(stage => ({ ...test, stage }))))(
    '分享面板标题与控件归属，$stage，$conflict', async ({ stage, conflict, kind, tag, name, heading, invitationIndices }) => {
      await guest(installAccessFlow(personalPath, privateScope));
      const [grant, copy] = structuredClone(script.steps.slice(3));
      const prior = await run(grant);
      expect(prior, prior.error).toMatchObject({ ok: true });
      expect(await receipt(cloud)).toEqual({ text: '', truncated: false });
      await session.page.mouse.move(825, 680);
      const hover = stage === '悬停复制';
      await guest(`(() => {
        const main = document.querySelector('main'), panel = main.querySelector('[role=dialog]');
        const invite = panel.querySelector('button[aria-label="邀请协作者"]');
        const heading = invite.nextElementSibling, copy = panel.querySelector('button[aria-label="复制链接"]');
        const kind = ${JSON.stringify(kind)};
        invite.style.cssText = 'display:block; margin:0; height:20px';
        // Reserve the relocated control's space so the pointer never leaves the copy button.
        if (kind === 'moved') heading.style.marginBottom = '20px';
        main.changes = [];
        const change = event => {
          const box = copy.getBoundingClientRect();
          if (kind === 'moved') {
            const file = document.createElement('div');
            file.innerText = '邀请协作者';
            file.style.height = '20px';
            invite.replaceWith(file);
            heading.style.marginBottom = '';
            heading.after(invite);
          } else if (kind === 'open') {
            const open = invite.cloneNode(true);
            open.setAttribute('aria-label', '打开文件 邀请协作者');
            invite.replaceWith(open);
          } else heading.innerText = '访问权限名单.docx';
          const visible = [...panel.children].filter(node => node.checkVisibility());
          main.changes.push({
            trigger: event ? [event.type, event.isTrusted] : null,
            clickable: !copy.disabled && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === copy,
            header: visible.slice(0, 5).map(node => node.innerText),
            slot: [visible[3].tagName, visible[3].getAttribute('aria-label')],
            invitationIndices: visible.flatMap((node, index) =>
              node.matches('button[aria-label="邀请协作者"]') && node.innerText === '邀请协作者' ? [index] : []),
          });
        };
        if (${JSON.stringify(hover)}) copy.addEventListener('mouseenter', change, { once: true });
        else change();
      })()`);
      const steps = flatten(copy);
      for (const step of steps) {
        if (step.type === 'waitUntil') step.params = { ...step.params, timeoutMs: 1000 };
      }
      const result = await run(copy);
      const header = ['分享', file, personalPath, invitationTitle, heading];
      expect(await guest("document.querySelector('main').changes")).toEqual([{
        trigger: hover ? ['mouseenter', true] : null, clickable: true, header, slot: [tag, name], invitationIndices,
      }]);
      expect.soft(await guest(events)).toEqual(['share', 'scope', 'grant'].flatMap(action => [
        ['pointerdown', action, true], ['click', action, true],
      ]));
      expect.soft(await session.page.evaluate(events)).toEqual([]);
      expect.soft(await guest("document.querySelector('main').effects")).toEqual([['grant', personalPath]]);
      expect.soft(await guest("document.querySelector('main').access")).toEqual({
        [personalPath]: publicScope, [teamPath]: privateScope,
      });
      expect.soft(await receipt(cloud)).toEqual({ text: '', truncated: false });
      if (hover) expect(result.progress['check-receipt-before']).toBe('pass');
      else expect(result.progress['copy-file-link-only']).toBeUndefined();
      expect(result.progress['link-copy-receipt']).toBeUndefined();
      expectAccessRefusal(steps, cloud, hover ? 'copy-file-link-only' : 'check-receipt-before', result, conflict);
      const panel = await call<{ text: string; truncated: boolean }>('page.read_text',
        { targetId: cloud, locator: { css: '[role=dialog]' } });
      expect(panel.truncated).toBe(false);
      expect(panel.text.split(/\r?\n/).slice(0, 5)).toEqual(header);
    }, 45_000);

  const inlineHeadings = [
    { layout: '内联 heading', html: '<div><span role="heading">访问权限</span>名单.docx</div>', tag: 'DIV' },
    { layout: '内联 div', html: '<div><div style="display:inline">访问权限</div>名单.docx</div>', tag: 'DIV' },
    { layout: '换行符和同级文本', html: '<br>访问权限<span>名单.docx</span><br>', tag: 'BR' },
  ];
  const permissionHeadings = [
    { conflict: '子节点只占文件名前缀', html: '<div><span>访问权限</span>名单.docx</div>',
      line: '访问权限名单.docx', tag: 'DIV', name: null },
    { conflict: '标题位置是打开文件按钮', html: '<button aria-label="打开文件 访问权限">访问权限</button>',
      line: accessTitle, tag: 'BUTTON', name: '打开文件 访问权限' },
    { conflict: '同一标题行，后缀是打开文件按钮',
      html: '<br><span role="heading">访问权限</span><button aria-label="打开文件 访问权限名单.docx">名单.docx</button><br>',
      line: '访问权限名单.docx', tag: 'BUTTON', name: '打开文件 访问权限名单.docx' },
    { conflict: '同一标题行，文本节点中的换行被折叠', html: '<br>\n访问权限\n名单.docx<br>',
      line: '访问权限 名单.docx', tag: 'BR', name: null },
    ...inlineHeadings.map(({ layout, html, tag }) => ({
      conflict: '标题排版，' + layout + '后接文件名', html, tag, line: '访问权限名单.docx', name: null,
    })),
  ];
  it.each([
    ...permissionHeadings.flatMap(test => hoverChecks.map(check => ({
      ...test, ...check, subject: '权限标题被文件替代', allowed: false,
    }))),
    ...inlineHeadings.map(({ layout, html, tag }) => ({
      ...hoverChecks[1], conflict: '标题排版，' + layout + '保留完整标题', html: html.replace('名单.docx', ''),
      tag, line: accessTitle, name: null, subject: '权限标题完整', allowed: true,
    })),
  ])('$subject，$stage，$conflict', async ({ stage, id, index, clicks, html, line, tag, name, allowed }) => {
      await guest(installAccessFlow(personalPath, privateScope));
      const groups = structuredClone(script.steps.slice(3));
      if (index) {
        const prior = await run(groups.slice(0, index));
        expect(prior, prior.error).toMatchObject({ ok: true });
      }
      await session.page.mouse.move(825, 680);
      const action = [publicScope, '复制链接', privateScope][index];
      await guest(`(() => {
        const main = document.querySelector('main');
        main.changes = [];
        main.addEventListener('mouseenter', event => {
          const target = event.target;
          if (!target.matches(${JSON.stringify(index === 1 ? 'button' : '[role=menuitem]')}) ||
              target.innerText !== ${JSON.stringify(action)}) return;
          const panel = main.querySelector('[role=dialog]');
          const heading = panel.querySelector('button[aria-label="邀请协作者"]').nextElementSibling;
          const box = target.getBoundingClientRect(), before = heading.innerText;
          const hit = () => !target.disabled && document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === target;
          const clickableBefore = hit();
          const template = document.createElement('template');
          template.innerHTML = ${JSON.stringify(html)};
          const row = template.content.firstElementChild;
          const slot = template.content.querySelector('button') ?? row;
          // Keep text and controls between BRs on the same rendered line as the old heading.
          if (row.tagName !== 'BR') {
            row.style.cssText = 'display:block; margin:0; box-sizing:border-box; height:' + heading.getBoundingClientRect().height + 'px';
          } else if (slot.tagName === 'BUTTON') {
            slot.style.cssText = 'margin:0; padding:0; border:0; font:inherit; height:auto; vertical-align:top';
          }
          heading.replaceWith(template.content);
          const after = target.getBoundingClientRect();
          main.changes.push({
            before, trusted: event.isTrusted, action: target.innerText,
            header: panel.innerText.split('\\n').slice(0, 5),
            slot: [slot.tagName, slot.getAttribute('aria-label')],
            clickableBefore, clickable: hit(), shift: [after.x - box.x, after.y - box.y],
          });
        }, true);
      })()`);
      const steps = flatten(groups[index]);
      const guard = steps.findIndex(step => step.id === id);
      expect(guard).toBeGreaterThanOrEqual(0);
      const click = steps.slice(guard + 1).find(step => step.type === 'click')!;
      if (!allowed) for (const step of steps) {
        if (step.type === 'waitUntil') step.params = { ...step.params, timeoutMs: 1000 };
      }
      const result = await run(groups[index]);
      const header = ['分享', file, personalPath, invitationTitle, line];
      expect(await guest("document.querySelector('main').changes")).toEqual([{
        before: accessTitle, trusted: true, action, header, slot: [tag, name],
        clickableBefore: true, clickable: true, shift: [0, 0],
      }]);
      const prior = index ? ['share', 'scope', 'grant'] : [];
      if (index === 2 || allowed) prior.push('file-copy');
      expect.soft(await guest(events)).toEqual([...prior, ...clicks].flatMap(control => [
        ['pointerdown', control, true], ['click', control, true],
      ]));
      expect.soft(await session.page.evaluate(events)).toEqual([]);
      expect.soft(await guest("document.querySelector('main').effects")).toEqual(prior.slice(2).map(control => [control, personalPath]));
      expect.soft(await guest("document.querySelector('main').access")).toEqual({
        [personalPath]: index ? publicScope : privateScope, [teamPath]: privateScope,
      });
      expect.soft(await receipt(cloud)).toEqual({ text: index === 2 || allowed ? '链接已复制' : '', truncated: false });
      expect(result.progress[id]).toBe('pass');
      if (allowed) {
        expect(result, result.error).toMatchObject({ ok: true, progress: { [click.id]: 'pass', 'link-copy-receipt': 'pass' } });
      } else expectAccessRefusal(steps, cloud, click.id, result, stage, index !== 1 ? 'locator' : undefined);
      const panel = await call<{ text: string; truncated: boolean }>('page.read_text',
        { targetId: cloud, locator: { css: '[role=dialog]' } });
      expect(panel.truncated).toBe(false);
      expect(panel.text.split(/\r?\n/).slice(0, 5)).toEqual(header);
    }, 45_000);

  it.each([hoverChecks[0], hoverChecks[2]].flatMap(check => [
    { ...check, conflict: '可见标题被文件替代，隐藏旧面板仍关联菜单', mode: 'stale',
      owners: [['scope', true], ['retired', false]] },
    { ...check, conflict: '菜单只关联隐藏旧面板，可见按钮已收起', mode: 'retired', owners: [['retired', false]] },
    { ...check, conflict: '两个可见的展开按钮同时控制菜单', mode: 'duplicate',
      owners: [['scope', true], ['other', true]] },
    { ...check, conflict: '唯一的所属面板已隐藏', mode: 'hidden', owners: [['scope', false]] },
  ]))('单文件外置权限菜单，$stage，$conflict', async ({ stage, id, index, clicks, mode, owners }) => {
    await guest(installAccessFlow(personalPath, privateScope));
    const groups = structuredClone(script.steps.slice(3));
    if (index) {
      const prior = await run(groups.slice(0, index));
      expect(prior, prior.error).toMatchObject({ ok: true });
    }
    await session.page.mouse.move(825, 680);
    const action = index ? privateScope : publicScope;
    const current = index ? publicScope : privateScope;
    await guest(`(() => {
      const main = document.querySelector('main');
      main.changes = [];
      main.addEventListener('mouseenter', event => {
        const target = event.target;
        if (!target.matches('[role=menuitem]') || target.innerText !== ${JSON.stringify(action)}) return;
        const panel = main.querySelector('[role=dialog]'), menu = target.closest('[role=menu]');
        const heading = panel.querySelector('[aria-label="邀请协作者"]').nextElementSibling;
        const scope = panel.querySelector('#scope'), box = target.getBoundingClientRect();
        const hit = () => document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === target;
        const owners = () => [...main.querySelectorAll('button[aria-label="访问权限范围"][aria-expanded=true]')]
          .filter(button => button.getAttribute('aria-controls') === menu.id)
          .map(button => [button.id, button.checkVisibility(), button.textContent]);
        const before = [heading.innerText, owners(), hit()];
        const mode = ${JSON.stringify(mode)};
        if (mode === 'stale' || mode === 'retired') {
          // The hidden dialog keeps the valid heading and its own expanded button.
          const retired = panel.cloneNode(true);
          retired.style.display = 'none';
          retired.querySelector('#scope').id = 'retired';
          menu.after(retired);
          heading.style.height = heading.getBoundingClientRect().height + 'px';
          heading.innerHTML = '<span role="heading">访问权限</span>' +
            '<button aria-label="打开文件 访问权限名单.docx" ' +
            'style="margin:0; padding:0; border:0; font:inherit; height:auto; vertical-align:top">名单.docx</button>';
          if (mode === 'retired') {
            menu.setAttribute('aria-labelledby', 'retired');
            scope.setAttribute('aria-expanded', 'false');
          }
        } else if (mode === 'duplicate') {
          const other = scope.cloneNode(true);
          other.id = 'other';
          panel.append(other);
        } else {
          // Reserve the same space without retaining any visible part of the dialog.
          const spacer = document.createElement('div');
          spacer.style.height = panel.getBoundingClientRect().height + 'px';
          panel.before(spacer);
          panel.style.display = 'none';
        }
        const after = target.getBoundingClientRect();
        main.changes.push({
          trusted: event.isTrusted, before, owners: owners(),
          header: panel.checkVisibility() ? panel.innerText.split('\\n').slice(0, 5) : null,
          menu: [menu.id, menu.getAttribute('aria-labelledby'), menu.parentElement === main,
            [...menu.children].map(option => option.innerText), target.innerText],
          hit: hit(), shift: [after.x - box.x, after.y - box.y],
        });
      }, true);
    })()`);
    const steps = flatten(groups[index]);
    const guard = steps.findIndex(step => step.id === id);
    expect(guard).toBeGreaterThanOrEqual(0);
    const click = steps.slice(guard + 1).find(step => step.type === 'click')!;
    const result = await run(groups[index]);
    const title = mode === 'duplicate' ? accessTitle : '访问权限名单.docx';
    expect(await guest("document.querySelector('main').changes")).toEqual([{
      trusted: true, before: [accessTitle, [['scope', true, current]], true],
      owners: owners.map(([id, visible]) => [id, visible, current]),
      header: mode === 'hidden' ? null : ['分享', file, personalPath, invitationTitle, title],
      menu: ['scopes', mode === 'retired' ? 'retired' : 'scope', true, [privateScope, publicScope], action],
      hit: true, shift: [0, 0],
    }]);
    const prior = index ? ['share', 'scope', 'grant', 'file-copy'] : [];
    expect.soft(await guest(events), result.error).toEqual([...prior, ...clicks].flatMap(control => [
      ['pointerdown', control, true], ['click', control, true],
    ]));
    expect.soft(await session.page.evaluate(events)).toEqual([]);
    expect.soft(await guest("document.querySelector('main').effects")).toEqual(prior.slice(2).map(control => [control, personalPath]));
    expect.soft(await guest("document.querySelector('main').access")).toEqual({
      [personalPath]: current, [teamPath]: privateScope,
    });
    expect.soft(await receipt(cloud)).toEqual({ text: index ? '链接已复制' : '', truncated: false });
    expect(result.progress[id], result.error).toBe('pass');
    const lostOwner = mode === 'hidden' || mode === 'retired';
    expectAccessRefusal(steps, cloud, click.id, result, stage, lostOwner ? 'menu-owner' : 'locator');
  }, 45_000);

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
    const copy = script.steps[4];
    expect(copy.children).toMatchObject([
      { id: 'check-receipt-before', type: 'waitUntil', target: cloud, params: { assertion: { kind: 'expr' } } },
      { id: 'copy-file-link-only', type: 'click', target: cloud },
      { id: 'link-copy-receipt', type: 'waitUntil', target: cloud },
    ]);
    const result = await run(copy);
    expect(await guest(events)).toEqual([]);
    expect(await session.page.evaluate(events)).toEqual([]);
    expect(await receipt(cloud)).toEqual({ text: '', truncated: false });
    expectFileIdentityRefusal(result);
  }, 30_000);
});
