// Run with Node and installed Google Chrome, passing the repository's versioned-sample-room directory.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs/promises')
const { createRequire } = require('node:module')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const fixture = path.resolve(process.argv[2] || __dirname)
const root = path.resolve(fixture, '../../..')
const { chromium } = createRequire(path.join(root, 'package.json'))('playwright')

// Each failure must reach the intended check, including the ledger check when the extra line is hidden.
const scenarios = [
  { name: 'visible' },
  { name: 'first-hidden', selector: '#entries > li:first-child', step: 'first-reading-visible' },
  { name: 'last-hidden', selector: '#entries > li:last-child', step: 'second-reading-visible' },
  { name: 'list-hidden', selector: '#entries', step: 'first-reading-visible' },
  { name: 'extra-hidden', selector: '#entries > li:last-child', step: 'existing-shift-needs-two-rows' },
]

function checkCommand(args, expectedError) {
  const result = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 30000, windowsHide: true })
  if (result.error) throw result.error
  assert.equal(result.status, expectedError ? 1 : 0, [args.join(' '), result.stdout, result.stderr].join('\n'))
  if (expectedError) {
    const lines = result.stderr.trim().split(/\r?\n/)
    assert.ok(lines.includes(expectedError), 'Expected ' + expectedError + '\n' + result.stderr)
  }
}

async function enterTemperature(page) {
  await page.getByRole('spinbutton', { name: '冷藏温度（°C）', exact: true }).fill('4')
  await page.getByRole('button', { name: '登记冷藏温度', exact: true }).click()
}

async function seedShift(page, version) {
  await page.getByRole('textbox', { name: '来件编号' }).fill('A-17')
  await page.getByRole('button', { name: '登记来件' }).click()
  if (version === '1.0') {
    await page.getByRole('button', { name: '完成 A 架盘点' }).click()
    await page.getByRole('button', { name: '补发交接联' }).click()
  } else {
    await page.getByRole('button', { name: '打开盘点单' }).click()
    await page.getByRole('button', { name: '提交盘点单' }).click()
    await enterTemperature(page)
  }
}

async function checkCase(page, port, flow, scenario) {
  const version = flow === '1.0' ? '1.0' : '2.0'
  await page.goto(pathToFileURL(path.join(fixture, version === '1.0' ? 'v1.html' : 'v2.html')).href)
  const temperature = flow === 'temperature'
  if (temperature) {
    await enterTemperature(page)
    await enterTemperature(page)
  } else {
    await seedShift(page, version)
  }
  const extra = scenario.name === 'extra-hidden'
  if (extra) {
    if (version === '1.0') await page.getByRole('button', { name: '补发交接联' }).click()
    else await enterTemperature(page)
  }
  if (scenario.selector) await page.locator(scenario.selector).evaluate(row => { row.hidden = true })

  const count = temperature ? 2 : 3
  let visible = count
  if (scenario.name === 'list-hidden') visible = 0
  else if (scenario.selector && !extra) visible -= 1
  assert.equal(await page.getByRole('listitem').count(), visible)
  const journal = () => page.evaluate(() => JSON.parse(sessionStorage.getItem('yunting.shift.journal')))
  const before = await journal()
  assert.equal(before.length, count + Number(extra))
  const endpoint = 'http://127.0.0.1:' + port
  if (temperature) {
    checkCommand(['--import', 'tsx', 'src/cli-main.ts', 'replay', '--port', port,
      '--script', path.join(fixture, 'temperature-regression.script.json')],
    scenario.step && '❌ 执行失败，失败步骤: ' + scenario.step)
    const error = extra ? '实际提交次数、读数或顺序有误' : '班次行数、读数或顺序有误'
    checkCommand([path.join(fixture, 'verify-temperature.cjs'), endpoint, 'rerun', 'after'],
      scenario.selector && 'AssertionError [ERR_ASSERTION]: ' + error)
  } else {
    const error = extra ? '业务次数不符' : '班次可见记录数不符'
    checkCommand([path.join(fixture, 'verify.cjs'), endpoint, version], scenario.selector && error)
  }
  assert.deepEqual(await journal(), before, '核对已有班次时业务事件发生了变化')
  console.log(flow, scenario.name, 'passed')
}

async function main() {
  const context = await chromium.launchPersistentContext('', {
    channel: 'chrome', headless: true, args: ['--enable-automation', '--remote-debugging-port=0'],
  })
  try {
    // Chromium publishes its actual ephemeral port in this Playwright-owned temporary profile.
    const page = context.pages()[0]
    const session = await context.newCDPSession(page)
    const command = await session.send('Browser.getBrowserCommandLine')
    await session.detach()
    const profile = command.arguments.find(arg => arg.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
    const [port] = (await fs.readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/)
    for (const flow of ['temperature', '1.0', '2.0']) {
      for (const scenario of scenarios) await checkCase(page, port, flow, scenario)
    }
  } finally {
    await context.close()
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
