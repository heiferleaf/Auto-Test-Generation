// Set ATG_RENDERED_TEXT_ELECTRON to a standalone Electron executable and run from the repo root.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs/promises')
const { createRequire } = require('node:module')
const os = require('node:os')
const path = require('node:path')

const root = path.resolve(process.argv[2] || process.cwd())
const scenarios = [
  { name: 'scoped-hidden-then-shown', scoped: true, delayed: true, shadow: false },
  { name: 'scoped-never-shown', scoped: true, delayed: false, shadow: false },
  { name: 'page-open-shadow', scoped: false, delayed: true, shadow: true },
  { name: 'scoped-open-shadow', scoped: true, delayed: true, shadow: true },
  { name: 'page-never-shown', scoped: false, delayed: false, shadow: false },
]

function replayScript(scenario, value, budget) {
  const assertion = { kind: 'textContains', value }
  if (scenario.scoped) assertion.locator = { css: '#counter' }
  return {
    schema: 'electron-auto-test/step/v2',
    app: { name: 'Handover desk' },
    steps: [
      { id: 'open', type: 'click', source: 'agent', locator: { role: 'button', name: 'Check handover' } },
      { id: 'wait-for-approval', type: 'waitUntil', source: 'agent', params: { assertion, timeoutMs: budget } },
      { id: 'handover', type: 'click', source: 'agent', locator: { role: 'button', name: 'Hand over' } },
    ],
  }
}

// Runs in the fixture renderer. Record how often the handover actually happened and what the clerk could see then.
function setupDesk({ scenario, value }) {
  const scope = document.querySelector('#counter')
  const other = document.querySelector('#adjacent')
  const area = scenario.shadow ? scope.attachShadow({ mode: 'open' }) : scope
  const label = document.createElement('span')
  area.append(label)
  if (!scenario.shadow) {
    label.textContent = value
    if (scenario.delayed) scope.hidden = true
    else label.hidden = true
  }
  if (!scenario.delayed) {
    const declarations = document.createElement('style')
    declarations.textContent = '/* ' + value + ' */'
    const model = document.createElement('script')
    model.type = 'application/json'
    model.textContent = JSON.stringify({ nextStatus: value })
    scope.append(declarations, model)
  }
  function visiblyApproved() {
    if (label.textContent !== value || !label.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
    const ink = document.createRange()
    ink.selectNodeContents(label)
    return [...ink.getClientRects()].some(box => box.width > 0 && box.height > 0)
  }
  const events = []
  function mark(name) {
    events.push({ name, time: Math.round(performance.now()), approvalVisible: visiblyApproved() })
  }
  document.querySelector('#check').addEventListener('click', () => {
    mark('opened')
    if (scenario.scoped) {
      other.textContent = value
      mark('adjacent-shown')
    }
    if (scenario.delayed) setTimeout(() => {
      if (scenario.shadow) label.textContent = value
      else scope.hidden = false
      mark('approval-shown')
    }, 1200)
  })
  document.querySelector('#handover').addEventListener('click', () => mark('handed-over'))
  window.inspectDesk = () => ({ events, now: Math.round(performance.now()) })
}

async function replay(port, scratch, script) {
  const file = path.join(scratch, 'shift.json')
  await fs.writeFile(file, JSON.stringify(script))
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', 'src/cli-main.ts', 'replay', '--port', port, '--script', file,
  ], { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 20000 })
  if (result.error) throw result.error
  return result
}

async function exercise(page, port, scratch, scenario) {
  await page.setContent('<!doctype html><title>Handover desk</title><button id="check">Check handover</button>' +
    '<p id="adjacent"></p><div id="counter"></div><button id="handover">Hand over</button>')
  const value = 'Approved at counter 17'
  const budget = scenario.delayed ? 6000 : 1600
  await page.evaluate(setupDesk, { scenario, value })
  const result = await replay(port, scratch, replayScript(scenario, value, budget))
  const { now, events } = await page.evaluate(() => window.inspectDesk())
  const observed = {
    name: scenario.name, cliCode: result.status, stderr: result.stderr.trim(), events,
    sinceOpenMs: events.length ? now - events[0].time : null,
    handovers: events.filter(e => e.name === 'handed-over').length,
  }
  try {
    const expected = ['opened']
    if (scenario.scoped) expected.push('adjacent-shown')
    if (scenario.delayed) expected.push('approval-shown', 'handed-over')
    assert.deepEqual(events.map(e => e.name), expected, 'wrong desk event sequence')
    assert.equal(events[0].approvalVisible, false, 'approval already visible before the wait')
    assert.equal(result.status, scenario.delayed ? 0 : 1, result.stderr)
    if (scenario.delayed) {
      assert.ok(events.slice(-2).every(e => e.approvalVisible), 'approval did not have visible text when handed over')
    } else {
      assert.match(result.stderr, /失败步骤: wait-for-approval(?:\r?\n|$)/)
      assert.ok(observed.sinceOpenMs >= budget - 250, 'condition failed before its wait budget')
    }
    observed.passed = true
  } catch (error) {
    observed.passed = false
    observed.reason = error.message
  }
  return observed
}

// The same component exposes both the real projected text and text that should never appear.
async function checkComposedText(page, port, scratch) {
  await page.setContent('<!doctype html><div id="counter"><span slot="status">Confirmed here</span></div>' +
    '<section id="table-counter"><b>17</b></section>' +
    '<section id="reference"><table><tr><td>Desk</td><td><b>17</b></td></tr></table></section>' +
    '<button aria-label="Handover"><span hidden>Ready to proceed</span></button><button id="confirm">Hand over</button>')
  const geometry = await page.evaluate(() => {
    const host = document.querySelector('#counter')
    const root = host.attachShadow({ mode: 'open' })
    root.innerHTML = '<style>/* Palette marker */</style><script type="application/json">"Schema marker"</script>' +
      '<div><slot name="status"><span>Fallback status</span></slot></div>' +
      '<p><span>Aisle</span><span>17</span><br><span>Ready</span></p>'
    const slot = root.querySelector('slot')
    const lines = Array.from(root.querySelectorAll('p span'), el => el.getBoundingClientRect().top)
    const tableHost = document.querySelector('#table-counter')
    const tableRoot = tableHost.attachShadow({ mode: 'open' })
    tableRoot.innerHTML = '<table><tr><td>Desk</td><td><slot></slot></td></tr></table>'
    window.handoverCount = 0
    document.querySelector('#confirm').onclick = () => { window.handoverCount++ }
    return {
      assigned: slot.assignedElements()[0] === host.firstElementChild && host.firstElementChild.getBoundingClientRect().width > 0,
      fallbackHidden: slot.firstElementChild.getClientRects().length === 0,
      sourceNodesHidden: [...root.querySelectorAll('script, style')].every(el => el.getClientRects().length === 0),
      lineBreak: lines[0] === lines[1] && lines[2] > lines[1],
      tableAssigned: tableRoot.querySelector('slot').assignedElements()[0] === tableHost.firstElementChild,
      hiddenButtonText: document.querySelector('[aria-label="Handover"]').innerText === '',
    }
  })
  assert.ok(Object.values(geometry).every(Boolean), JSON.stringify(geometry))
  const tableText = await page.locator('#reference').innerText()
  assert.equal(tableText, 'Desk\t17', 'the ordinary reference must render a table cell separator')
  const tableLocator = { css: '#table-counter' }
  const checks = [
    { name: 'page-shadow-style', value: 'Palette marker', matches: false },
    { name: 'page-shadow-script', value: 'Schema marker', matches: false },
    { name: 'page-replaced-slot-fallback', value: 'Fallback status', matches: false },
    { name: 'scoped-assigned-slot', value: 'Confirmed here', matches: true, locator: { css: '#counter' } },
    { name: 'page-shadow-inline-and-br', value: 'Aisle17\nReady', matches: true },
    { name: 'missing-rendered-button-text', value: 'Ready to proceed', matches: false,
      locator: { role: 'button', text: 'Ready to proceed', textExact: true } },
    { name: 'projected-table-cell-separator', value: tableText, matches: true, locator: tableLocator },
    { name: 'no-joined-table-cells', value: 'Desk17', matches: false, locator: tableLocator },
  ]
  const results = []
  for (const check of checks) {
    const condition = { kind: 'textContains', value: check.value }
    if (check.locator) condition.locator = check.locator
    const script = { schema: 'electron-auto-test/step/v2', app: { name: 'Handover desk' }, steps: [
      { id: 'read-projection', type: 'assert', source: 'agent', expect: condition },
      { id: 'handover', type: 'click', source: 'agent', locator: { role: 'button', name: 'Hand over' } },
    ] }
    const before = await page.evaluate(() => window.handoverCount)
    const result = await replay(port, scratch, script)
    const handovers = (await page.evaluate(() => window.handoverCount)) - before
    const stderr = result.stderr.trim()
    const passed = check.matches ? result.status === 0 && handovers === 1 :
      result.status === 1 && /失败步骤: read-projection$/.test(stderr) && handovers === 0
    results.push({ name: check.name, cliCode: result.status, stderr, handovers, passed })
  }
  return results
}

async function main() {
  const executablePath = process.env.ATG_RENDERED_TEXT_ELECTRON
  if (!executablePath) {
    console.log('Skipped. Set ATG_RENDERED_TEXT_ELECTRON to run the isolated Electron replay.')
    return
  }
  const { _electron } = createRequire(path.join(root, 'package.json'))('playwright')
  const tempRoot = await fs.realpath(os.tmpdir())
  const scratch = await fs.mkdtemp(path.join(tempRoot, 'atg-rendered-text-'))
  let app
  try {
    const profile = path.join(scratch, 'profile')
    app = await _electron.launch({
      executablePath, args: [path.join(root, 'test/fixtures/versioned-sample-room/main.cjs'),
        '--release=2.0', '--hidden', '--user-data-dir=' + profile], timeout: 20000,
    })
    const page = await app.firstWindow()
    await page.waitForURL('**/v2.html')
    const product = await app.evaluate(() => process.versions.electron)
    const [port] = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/)
    assert.match(port, /^\d+$/)
    const results = []
    for (const scenario of scenarios) {
      results.push(await exercise(page, port, scratch, scenario))
    }
    results.push(...await checkComposedText(page, port, scratch))
    console.log(JSON.stringify({ electron: product, results }, null, 2))
    if (results.some(result => !result.passed)) process.exitCode = 1
  } finally {
    if (app) await app.close()
    if (path.dirname(scratch) === tempRoot && path.basename(scratch).startsWith('atg-rendered-text-')) {
      await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
