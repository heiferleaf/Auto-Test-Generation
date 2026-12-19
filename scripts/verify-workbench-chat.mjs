// ATG_CHAT_ALLOW_SEND=record-and-replay 明确授权在指定测试聊天中各发送一次录制和回放消息。
// ATG_CHAT_SCENARIO 为 JSON；下列字段由验收者从专属测试工作台及受控窗口填写。
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { WebSocket } from 'ws';
import { tsImport } from 'tsx/esm/api';

const { RpcClient } = await tsImport('../src/transport/rpc-client.ts', import.meta.url);

function readScenario() {
  assert.equal(process.env.ATG_CHAT_ALLOW_SEND, 'record-and-replay', '需要显式授权在受控聊天中录制和回放发送');
  const spec = JSON.parse(process.env.ATG_CHAT_SCENARIO || '{}');
  for (const key of ['uiUrl', 'cdpUrl', 'sessionId', 'targetId', 'scopeSelector', 'inputName', 'sendName', 'newChatName', 'transcriptSelector', 'userTextSelector']) {
    assert.ok(typeof spec[key] === 'string' && spec[key].trim(), '缺少测试场景字段 ' + key);
  }
  for (const endpoint of [new URL(spec.uiUrl), new URL(spec.cdpUrl)]) {
    assert.ok(endpoint.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname) && endpoint.port, '请指定带端口的本机测试实例');
  }
  spec.port = Number(new URL(spec.cdpUrl).port);
  assert.equal(Number(new URL(spec.uiUrl).searchParams.get('cdp')), spec.port);
  return spec;
}

function checkSession(state, spec) {
  assert.equal(state.sessionId, spec.sessionId);
  assert.equal(state.connected, true);
  assert.equal(state.connectedPort, spec.port);
  assert.equal(state.mode, 'idle');
  assert.deepEqual(state.targets.filter(t => t.type === 'page').map(t => t.id), [spec.targetId]);
}

async function uniqueVisible(locator, description) {
  assert.equal(await locator.count(), 1, '必须唯一匹配 ' + description);
  assert.ok(await locator.isVisible(), '控件不可见 ' + description);
  return locator;
}

async function chatControls(page, spec) {
  const scope = await uniqueVisible(page.locator(spec.scopeSelector), '授权聊天');
  async function control(role, name) {
    const query = { name, exact: true };
    await uniqueVisible(page.getByRole(role, query), name);
    return uniqueVisible(scope.getByRole(role, query), name);
  }
  const input = await control('textbox', spec.inputName);
  const send = await control('button', spec.sendName);
  const fresh = await control('button', spec.newChatName);
  const transcript = await uniqueVisible(scope.locator(spec.transcriptSelector), '聊天记录');
  assert.equal(await input.evaluate(node => (node.value ?? node.textContent ?? '').trim()), '', '测试输入框已有草稿');
  return { input, send, fresh, messages: transcript.locator(spec.userTextSelector) };
}

async function expectMessages(messages, expected) {
  const deadline = Date.now() + 10_000;
  while (await messages.count() < expected.length && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const texts = await messages.evaluateAll(nodes => nodes.map(node => node.textContent.trim()));
  assert.deepEqual(texts, expected, '当前测试对话的用户消息次序与数量');
}

async function checkRecordedControl(page, control, locator, role, name) {
  assert.ok(locator && Object.keys(locator).length, '录制步骤缺少定位对象');
  const exact = !!locator.textExact;
  const candidates = [];
  if (locator.css) candidates.push(page.locator(locator.css));
  if (locator.xpath) candidates.push(page.locator(locator.xpath.startsWith('xpath=') ? locator.xpath : 'xpath=' + locator.xpath));
  if (locator.testId) candidates.push(page.getByTestId(locator.testId));
  if (locator.role && !['generic', 'presentation', 'none'].includes(locator.role)) {
    assert.equal(locator.role, role);
    const label = role === 'button' ? locator.text || locator.name : locator.name;
    candidates.push(page.getByRole(role, label ? { name: label, exact } : {}));
  }
  if (locator.name) candidates.push(page.getByLabel(locator.name, { exact }));
  const text = locator.text || (role === 'button' ? locator.name : undefined);
  if (text) candidates.push(page.getByText(text, { exact }));
  const expected = await control.elementHandle();
  let matched = false;
  try {
    for (const candidate of candidates) {
      if (await candidate.count() === 0) continue;
      await uniqueVisible(candidate, name);
      matched = true;
      assert.equal(await candidate.evaluate((node, authorized) => node === authorized, expected), true);
    }
    assert.ok(matched, '录制定位没有命中授权控件 ' + name);
  } finally { await expected.dispose(); }
}

async function main() {
  const spec = readScenario();
  const message = '你好 ' + randomUUID();
  const endpoint = new URL('/kernel-ws', spec.uiUrl);
  endpoint.protocol = 'ws:';
  const rpc = new RpcClient(endpoint.href, { createSocket: url => new WebSocket(url) });
  let targetBrowser, uiBrowser;
  try {
    const previous = await rpc.call('session.state');
    checkSession(previous, spec);
    assert.equal(previous.script?.steps.length ?? 0, 0, '测试工作台须使用空草稿');
    targetBrowser = await chromium.connectOverCDP(spec.cdpUrl);
    const pages = targetBrowser.contexts().flatMap(context => context.pages());
    assert.equal(pages.length, 1);
    const page = pages[0];
    const session = await page.context().newCDPSession(page);
    try { assert.equal((await session.send('Target.getTargetInfo')).targetInfo.targetId, spec.targetId); }
    finally { await session.detach(); }
    let controls = await chatControls(page, spec);
    uiBrowser = await chromium.launch({ headless: true, channel: process.env.ATG_UI_BROWSER_CHANNEL || undefined });
    const wb = await uiBrowser.newPage();
    await wb.goto(spec.uiUrl, { waitUntil: 'domcontentloaded' });
    await wb.getByText('已连接', { exact: true }).first().waitFor();
    checkSession(await rpc.call('session.state'), spec);
    assert.equal(await wb.locator('[data-cfg-node]').count(), 0);
    await controls.fresh.click();
    controls = await chatControls(page, spec);
    await expectMessages(controls.messages, []);
    await wb.locator('[data-action="toggle-record"]').click();
    await wb.locator('[data-action="toggle-record"][data-recording="true"]').waitFor();
    await controls.input.fill(message);
    await controls.send.click();
    await expectMessages(controls.messages, [message]);
    await wb.locator('[data-action="toggle-record"]').click();
    await wb.locator('[data-action="toggle-record"][data-recording="false"]').waitFor();

    const download = wb.waitForEvent('download');
    await wb.locator('[data-action="export"]').click();
    const { steps } = JSON.parse(readFileSync(await (await download).path(), 'utf8'));
    assert.deepEqual(steps.map(step => step.type), ['fill', 'click']);
    assert.ok(steps.every(step => step.target === spec.targetId));
    assert.equal(steps[0].params?.value, message);
    const ids = steps.map(step => step.id);
    assert.ok(ids.every(id => typeof id === 'string' && id.length > 0));
    assert.equal(new Set(ids).size, ids.length);

    await controls.fresh.click();
    controls = await chatControls(page, spec);
    await expectMessages(controls.messages, []);
    await checkRecordedControl(page, controls.input, steps[0].locator, 'textbox', spec.inputName);
    await checkRecordedControl(page, controls.send, steps[1].locator, 'button', spec.sendName);
    const beforeRun = await rpc.call('session.state');
    checkSession(beforeRun, spec);
    await wb.locator('[data-action="run-all"]').click();
    const deadline = Date.now() + 45_000;
    let run;
    while (Date.now() < deadline) {
      const snapshot = await rpc.call('session.state');
      if (snapshot.run && snapshot.run.id !== beforeRun.run?.id && snapshot.run.status !== 'running') {
        run = snapshot.run;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(run, '未观察到本轮完成');
    assert.equal(run.status, 'passed', run.error || '本轮回放未通过');
    assert.equal(run.result?.ok, true);
    assert.deepEqual(Object.keys(run.steps).sort(), [...ids].sort());
    for (const id of ids) assert.equal(run.steps[id], 'pass', '缺少本轮完成证据 ' + id);
    await expectMessages(controls.messages, [message]);
    console.log(JSON.stringify({ runId: run.id, steps: ids, recorded: 1, replayed: 1 }));
  } finally {
    try { await uiBrowser?.close(); }
    finally { rpc.close(); await targetBrowser?.close(); }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
