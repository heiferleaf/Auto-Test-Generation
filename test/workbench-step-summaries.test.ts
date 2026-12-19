import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Script, Step } from '../src/types/step';
import { contractDom } from './helpers/independent-ui-contract';

type Workbench = Awaited<ReturnType<typeof contractDom>>;
let workbench: Workbench | undefined;

afterEach(async () => {
  await workbench?.close();
  workbench = undefined;
  vi.unstubAllGlobals();
});

const account = '报销说明' + '，业务归属与提交人资料'.repeat(80);
const memo = '交通票据' + '，往返地点、时段及收据编号'.repeat(80);
const decision = '审批已通过' + '，出差日期与原始票据均已核对'.repeat(80);
const groupName = '费用审核' + '，跨部门行程与审批流程'.repeat(80);
const css = '#ledger > ' + 'section[data-view="expense"] > '.repeat(40) + 'textarea';
const xpath = '//*[@id="ledger"]' + '/section[@data-view="expense"]'.repeat(40) + '/textarea';

async function importSteps(steps: Step[], schema: Script['schema'] = 'electron-auto-test/step/v2') {
  const app = workbench = await contractDom(1);
  await vi.waitFor(() => expect(app.document.querySelector('[data-conn-status]')?.textContent).toBe('已连接'));
  const script: Script = { schema, app: { name: '费用审批' }, steps };
  app.import(script);
  await vi.waitFor(() => expect(app.document.querySelector(`[data-cfg-node="${steps[0].id}"]`)).toBeTruthy());
  return app;
}

function node(app: Workbench, id: string) {
  const element = app.document.querySelector<HTMLElement>(`[data-cfg-node="${id}"]`);
  expect(element, `导入后可见步骤 ${id}`).toBeTruthy();
  return element!;
}

function checkCaption(app: Workbench, id: string, meanings: RegExp[]) {
  const step = node(app, id);
  // Only inspect this card/header. A child button must not supply a missing parameter for its parent.
  const label = step.querySelector(':scope > [data-cfg-anchor="head"]') ?? step;
  const text = label.textContent ?? '';
  // A generous ceiling for these cards with a few facts; the wording and individual clipping limits are free.
  expect.soft(Array.from(text).length, `${id} 的卡片摘要字数`).toBeLessThan(240);
  for (const meaning of meanings) {
    expect.soft(meaning.test(text), `${id} 的短摘要须能读出 ${meaning}`).toBe(true);
  }
}

function openDetails(app: Workbench, id: string) {
  node(app, id).click();
  app.click('edit');
  const details = app.document.querySelector<HTMLElement>('[data-detail-open="true"] [data-edit-area]');
  expect(details).toBeTruthy();
  for (const disclosure of details!.querySelectorAll<HTMLElement>('details:not([open]) > summary')) disclosure.click();
  return details!;
}

function editableValue(details: HTMLElement, field: string) {
  const control = details.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-edit-field="${field}"]`);
  expect(control, `编辑区可读取 ${field}`).toBeTruthy();
  return control!.value;
}

describe('导入脚本后从流图读步骤，再进入详情和导出', () => {
  it('顺序组内同时读到动作、对象及必要参数，短标题和等待时限清楚可辨', async () => {
    const steps: Step[] = [{
      id: 'review', type: 'repeat', source: 'agent', control: { kind: 'sequence', name: '录入凭据' },
      children: [
        { id: 'fill', type: 'fill', source: 'agent', locator: { role: 'textbox', name: account, css, xpath }, params: { value: memo } },
        { id: 'select', type: 'select', source: 'agent', locator: { name: '报销类别' }, params: { optionText: '差旅费' + memo } },
        { id: 'wait', type: 'waitUntil', source: 'agent', params: { timeoutMs: 7319, assertion: {
          kind: 'textContains', locator: { role: 'status', name: '票据状态' }, value: decision,
        } } },
        { id: 'confirm', type: 'click', source: 'agent', locator: { role: 'button', name: '确认提交' } },
      ],
    }];
    const app = await importSteps(steps);
    checkCaption(app, 'review', [/录入凭据/]);
    checkCaption(app, 'fill', [/填充|输入/, /报销说明/, /交通票据/]);
    checkCaption(app, 'select', [/选择/, /报销类别/, /差旅费/]);
    checkCaption(app, 'wait', [/等待/, /票据状态/, /包含/, /审批已通过/, /7319\s*(ms|毫秒)|7\.319\s*(s|秒)/i]);
    checkCaption(app, 'confirm', [/点击/, /确认提交/]);
    expect((await app.exported()).steps).toEqual(steps);
  });

  it('分支标题保留组名和判断，循环标题保留次数，分支下的操作仍可辨认', async () => {
    const steps: Step[] = [{
      id: 'branch', type: 'repeat', source: 'agent',
      control: { kind: 'if', name: groupName, condition: { kind: 'textContains', value: decision } },
      children: [
        { id: 'loop', type: 'repeat', source: 'agent', control: { kind: 'while', name: '核对附件' + groupName, loopCount: 17 },
          children: [{ id: 'open', type: 'click', source: 'agent', locator: { name: '查看凭证' } }] },
        { id: 'reject', type: 'click', source: 'agent', locator: { name: '退回补件' } },
      ],
    }];
    const app = await importSteps(steps);
    checkCaption(app, 'branch', [/费用审核/, /整页|全页|页面/, /包含/, /审批已通过/]);
    checkCaption(app, 'loop', [/核对附件/, /[×x]\s*17|17\s*次/]);
    checkCaption(app, 'open', [/点击/, /查看凭证/]);
    checkCaption(app, 'reject', [/点击/, /退回补件/]);
    expect((await app.exported()).steps).toEqual(steps);
  });

  it('完整定位可展开核对；只修改对象名后，多行输入及其它原始定位字段按原样导出', async () => {
    const text = '可见票据文字' + '；请核对发票编号及审批信息'.repeat(64);
    const testId = 'expense-entry-' + 'travel-receipt-'.repeat(64);
    const locator = { role: 'textbox', name: account, text, textExact: true, testId, css, xpath };
    const value = ' 交通票据\r\n' + memo + '\r\n收件人已核对 ';
    const step: Step = { id: 'memo', type: 'fill', source: 'agent', locator, params: { value } };
    const app = await importSteps([step]);
    const details = openDetails(app, 'memo');
    const available = [details.textContent ?? '', ...Array.from(
      details.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea'), field => field.value,
    )];
    for (const [field, raw] of Object.entries({ name: account, text, testId, css, xpath })) {
      expect.soft(available.some(display => display.includes(raw)), `展开详情可完整读取 locator.${field}`).toBe(true);
    }
    // Native multiline controls present CRLF as LF. Downloaded Script JSON must retain the original line endings.
    expect.soft(editableValue(details, 'params.value').replace(/\r\n?/g, '\n') === value.replace(/\r\n/g, '\n'),
      '打开表单仍可逐行读到完整输入').toBe(true);
    app.set('locator.name', '新报销说明');
    app.click('save-edit');
    const [saved] = (await app.exported() as Script).steps;
    expect.soft(saved.locator).toEqual({ ...locator, name: '新报销说明' });
    expect.soft(saved.params?.value === value, '编辑定位后导出的业务文字保留原始 CRLF、空格和尾句').toBe(true);
  });

  it('只改组名时完整保留多行判断，再把用户编辑的多行条件交回同一份脚本', async () => {
    const value = ' 初审通过\r\n' + decision + '\r\n复核结束 ';
    const condition = { kind: 'textContains' as const, locator: { role: 'status', name: '审核状态', css, xpath }, value };
    const children: Step[] = [{ id: 'archive', type: 'click', source: 'agent', locator: { name: '归档' } }];
    const step: Step = { id: 'decision', type: 'repeat', source: 'agent', control: { kind: 'if', name: groupName, condition }, children };
    const app = await importSteps([step]);
    const details = openDetails(app, 'decision');
    expect.soft(editableValue(details, 'control.name')).toBe(groupName);
    expect.soft(editableValue(details, 'condition.value').replace(/\r\n?/g, '\n') === value.replace(/\r\n/g, '\n'),
      '详情保留原判断中的两处换行').toBe(true);
    expect.soft(editableValue(details, 'condition.locator.css')).toBe(css);
    expect.soft(editableValue(details, 'condition.locator.xpath')).toBe(xpath);
    app.set('control.name', '归档判断');
    app.click('save-edit');
    const [renamed] = (await app.exported() as Script).steps;
    expect.soft(renamed.control?.name).toBe('归档判断');
    expect.soft(renamed.control?.condition?.value === value, '只改组名应保留原始条件和 CRLF').toBe(true);
    const revised = ' 新的第一行\n新的第二行 ';
    app.set('condition.value', revised);
    app.click('save-edit');
    const [edited] = (await app.exported() as Script).steps;
    expect(edited).toEqual({ ...step, control: { kind: 'if', name: '归档判断', condition: { ...condition, value: revised } } });
  });
});

function detailContains(details: HTMLElement, raw: string) {
  const controls = details.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea');
  const entries = [details.textContent ?? '', ...Array.from(controls, control => control.value)];
  const visibleLines = (value: string) => value.replace(/\r\n?/g, '\n');
  return entries.some(entry => visibleLines(entry).includes(visibleLines(raw)));
}

describe('重新打开 v1 旧稿中的原文和未填写的字段', () => {
  it('同角色的两个 XPath 点击可区分；仅用步骤 ID 命名的快照可在详情读回原标识', async () => {
    const parent = '//main/section[@aria-label="expense-review"]' + '/div'.repeat(48);
    const approvePath = parent + '//button[.="同意报销"]';
    const returnPath = parent + '//button[.="退回报销"]';
    const id = 'monthly-expense-receipt-' + 'classification-record-'.repeat(15) + 'batch-final-proof';
    const steps: Step[] = [
      { id: 'approve', type: 'click', source: 'agent', locator: { role: 'button', xpath: approvePath } },
      { id: 'send-back', type: 'click', source: 'agent', locator: { role: 'button', xpath: returnPath } },
      { id, type: 'snapshot', source: 'agent' },
    ];
    const app = await importSteps(steps, 'electron-auto-test/step/v1');
    checkCaption(app, 'approve', [/点击/, /同意/]);
    checkCaption(app, 'send-back', [/点击/, /退回/]);
    checkCaption(app, id, [/快照/, /monthly/]);
    expect.soft(detailContains(openDetails(app, 'approve'), approvePath), '第一步完整 XPath').toBe(true);
    app.click('close-inspector');
    expect.soft(detailContains(openDetails(app, 'send-back'), returnPath), '第二步完整 XPath').toBe(true);
    app.click('close-inspector');
    expect.soft(detailContains(openDetails(app, id), id), '展开快照详情可见完整步骤 ID').toBe(true);
    expect((await app.exported()).steps).toEqual(steps);
  });

  it('等待后的校验可与主条件区分，改等待时限后重新打开仍能读取后置条件全文', async () => {
    const primary = { kind: 'textContains' as const, value: '收件完成\r\n' + memo };
    const post = { kind: 'textContains' as const, value: '回执已核准\r\n' + decision, waitMs: 183,
      locator: { name: '审核结论', css: '#expense\r\n .receipt', xpath: '//section[\r\n@data-approved="true"]/output' } };
    const step: Step = { id: 'receipt', type: 'waitUntil', source: 'agent',
      params: { assertion: primary, timeoutMs: 1111 }, expect: post };
    const app = await importSteps([step], 'electron-auto-test/step/v1');
    checkCaption(app, 'receipt', [/等待/, /收件完成/, /1111\s*(ms|毫秒)|1\.111\s*(s|秒)/i,
      /后置|随后.*校验|之后.*验证/, /回执已核准/]);
    const details = openDetails(app, 'receipt');
    expect.soft(detailContains(details, primary.value), '主等待条件原文').toBe(true);
    expect.soft(detailContains(details, post.value), '后置条件的完整多行原文').toBe(true);
    expect.soft(detailContains(details, post.locator.css), '后置条件的完整定位').toBe(true);
    app.set('params.timeoutMs', '1551');
    app.click('save-edit');
    app.click('close-inspector');
    expect.soft(detailContains(openDetails(app, 'receipt'), post.value), '重新打开仍可完整核对后置结果').toBe(true);
    expect((await app.exported()).steps).toEqual([{ ...step, params: { assertion: primary, timeoutMs: 1551 } }]);
    expect(app.requests.some(request => request.method === 'playback')).toBe(false);
  });

  it('旧执行步骤的多行源码可在详情里读取，仅修改名称后逐字导出', async () => {
    const code = 'const title = document.title;\r\n' + '// 逐项核对显示标题和票据记录\r\n'.repeat(60) + 'title.trim();';
    const step: Step = { id: 'read-title', type: 'eval', source: 'agent', params: { code },
      control: { kind: 'sequence', name: '读取窗口标题' } };
    const app = await importSteps([step], 'electron-auto-test/step/v1');
    checkCaption(app, 'read-title', [/执行/]);
    expect.soft(detailContains(openDetails(app, 'read-title'), code), '实际执行的源码全文').toBe(true);
    app.set('control.name', '复核窗口标题');
    app.click('save-edit');
    app.click('close-inspector');
    expect.soft(detailContains(openDetails(app, 'read-title'), code), '更新名称后再次展开的完整源码').toBe(true);
    expect((await app.exported()).steps).toEqual([{ ...step, control: { kind: 'sequence', name: '复核窗口标题' } }]);
    expect(app.requests.some(request => request.method === 'playback')).toBe(false);
  });

  it('无期望标题的草稿仅打开保留缺值，用户输入后明确清空则可保存空标题', async () => {
    const step: Step = { id: 'empty-title', type: 'assert', source: 'agent', expect: { kind: 'titleIs' } };
    const app = await importSteps([step], 'electron-auto-test/step/v1');
    openDetails(app, 'empty-title');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([step]);
    app.click('close-inspector');
    openDetails(app, 'empty-title');
    app.set('assertion.value', '暂存标题');
    app.set('assertion.value', '');
    app.click('save-edit');
    expect((await app.exported()).steps).toEqual([{ ...step, expect: { kind: 'titleIs', value: '' } }]);
  });

  it('条件尚未填写的分支只改组名再保存，导出仍保留空草稿', async () => {
    const step: Step = { id: 'draft-branch', type: 'repeat', source: 'agent', control: { kind: 'if', name: '待设置' },
      children: [{ id: 'snapshot', type: 'snapshot', source: 'agent' }] };
    const app = await importSteps([step], 'electron-auto-test/step/v1');
    openDetails(app, 'draft-branch');
    app.set('control.name', '待确认的分支');
    app.click('save-edit');
    const expected = { ...step, control: { kind: 'if', name: '待确认的分支' } };
    expect.soft((await app.exported()).steps).toEqual([expected]);
    app.click('close-inspector');
    expect(editableValue(openDetails(app, 'draft-branch'), 'control.name')).toBe('待确认的分支');
    expect((await app.exported()).steps).toEqual([expected]);
  });
});

describe('节点摘要与脚本实际接受的选项、标题和截图范围一致', () => {
  const missing = /未设置|未填写|未提供|未配置|未指定|未选择|待填写|待设置|缺少|缺失/;
  const empty = /""|“”|''|「」|空/;

  it('缺期望标题的草稿与校验空标题的步骤可区分', async () => {
    const steps: Step[] = [
      { id: 'title-draft', type: 'assert', source: 'agent', expect: { kind: 'titleIs' } },
      { id: 'title-blank', type: 'assert', source: 'agent', expect: { kind: 'titleIs', value: '' } },
    ];
    const app = await importSteps(steps);
    checkCaption(app, 'title-draft', [/标题/, missing]);
    checkCaption(app, 'title-blank', [/标题/, empty]);
    expect.soft(node(app, 'title-blank').textContent).not.toMatch(missing);
    expect((await app.exported()).steps).toEqual(steps);
  });

  it('选择选项缺失与按空显示文字、空实际值选择各自可辨', async () => {
    const locator = { role: 'combobox', name: '报销类别' };
    const steps: Step[] = [
      { id: 'choice-draft', type: 'select', source: 'agent', locator },
      { id: 'blank-label', type: 'select', source: 'agent', locator, params: { optionText: '' } },
      { id: 'blank-value', type: 'select', source: 'agent', locator, params: { value: '' } },
    ];
    const app = await importSteps(steps);
    checkCaption(app, 'choice-draft', [/报销类别/, missing]);
    checkCaption(app, 'blank-label', [/报销类别/, /文字|文本|标签/, empty]);
    checkCaption(app, 'blank-value', [/报销类别/, /实际值|选项值|按值/, empty]);
    for (const id of ['blank-label', 'blank-value']) expect.soft(node(app, id).textContent).not.toMatch(missing);
    expect((await app.exported()).steps).toEqual(steps);
  });

  it('同一默认截图基线分别核对窗口视口与指定元素，原稿继续省略基线名', async () => {
    const steps: Step[] = [
      { id: 'viewport', type: 'assert', source: 'agent', expect: { kind: 'screenshotMatches' } },
      { id: 'receipt-region', type: 'assert', source: 'agent', expect: { kind: 'screenshotMatches',
        locator: { role: 'region', name: '费用明细' } } },
    ];
    const app = await importSteps(steps);
    checkCaption(app, 'viewport', [/截图/, /default/i, /视口|(?:当前|可见|可视)(?:窗口|页面|界面|画面|区域)|整窗|窗口截图/]);
    checkCaption(app, 'receipt-region', [/截图/, /default/i, /费用明细/]);
    expect((await app.exported()).steps).toEqual(steps);
  });
});
