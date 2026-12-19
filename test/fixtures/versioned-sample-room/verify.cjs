// Evaluator entry point. This file is never loaded into the renderer.
const assert = require('node:assert/strict')
const { chromium } = require('playwright')

function verify(version, shipment, temperature, evidence) {
  const expected = [
    { operation: 'receive', value: shipment, text: `已登记来件 ${shipment}` },
    { operation: 'inventory', value: 'A', text: '已完成 A 架盘点' },
    version === '1.0'
      ? { operation: 'handover', value: '', text: '已补发交接联' }
      : { operation: 'temperature', value: temperature, text: `已登记冷藏温度 ${temperature} °C` },
  ]
  assert.equal(evidence.events.length, expected.length, '业务次数不符')
  assert.equal(evidence.rows.length, expected.length, '班次可见记录数不符')
  for (const { operation, value, text } of expected) {
    assert.equal(evidence.events.filter(e => e.operation === operation && e.value === value).length, 1, operation)
    assert.equal(evidence.rows.filter(row => row === text).length, 1, text)
  }
  assert.equal(evidence.adminDisabled, true, '管理员设置应不可用')
}

async function main() {
  const [endpoint, version, shipment = 'A-17', temperature = '4'] = process.argv.slice(2)
  assert.ok(endpoint && ['1.0', '2.0'].includes(version), 'node verify.cjs <CDP endpoint> <1.0|2.0> [shipment] [temperature]')
  const browser = await chromium.connectOverCDP(endpoint)
  try {
    const pages = browser.contexts().flatMap(context => context.pages())
    const releaseFile = version === '1.0' ? 'v1.html' : 'v2.html'
    const targets = pages.filter(page => {
      const url = new URL(page.url())
      return url.protocol === 'file:' && url.pathname.endsWith('/' + releaseFile)
    })
    assert.equal(targets.length, 1, '需在专用调试端口打开唯一对应版本')
    const page = targets[0]
    assert.equal(await page.title(), `云汀样品室 · ${version}`)
    const evidence = await page.evaluate(() => ({
      events: JSON.parse(sessionStorage.getItem('yunting.shift.journal')),
      rows: Array.from(document.querySelectorAll('#entries > li')).filter(row => {
        const { width, height } = row.getBoundingClientRect()
        return width > 0 && height > 0 && row.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      }).map(row => row.innerText),
      adminDisabled: document.getElementById('admin')?.disabled,
    }))
    console.log(JSON.stringify({ version, ...evidence }, null, 2))
    verify(version, shipment, temperature, evidence)
    console.log('独立业务验收通过')
  } finally {
    await browser.close()
  }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1 })
module.exports = { verify }
