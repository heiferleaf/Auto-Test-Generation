const assert = require('node:assert/strict')
const { chromium } = require('playwright')

// Rows model what the operator sees. Events count successful writes independently.
const startingReadings = {
  fresh: [],
  rerun: ['4', '4'],
  partial: ['4'],
  mismatch: ['4', '14'],
  excess: ['4', '4', '4'],
}

async function readShift(page) {
  assert.equal(new URL(page.url()).pathname.split('/').pop(), 'v2.html')
  assert.equal(await page.title(), '云汀样品室 · 2.0')
  return page.evaluate(() => ({
    events: JSON.parse(sessionStorage.getItem('yunting.shift.journal')),
    rows: Array.from(document.querySelectorAll('#entries > *')).filter(row => {
      const { width, height } = row.getBoundingClientRect()
      return width > 0 && height > 0 && row.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
    }).map(row => row.innerText),
  }))
}

function verifyShift(name, phase, evidence) {
  assert.ok(Object.hasOwn(startingReadings, name), '需指定已登记的验收用例')
  assert.ok(['before', 'after'].includes(phase), '需指定 before 或 after')
  const values = name === 'fresh' && phase === 'after' ? ['4', '4'] : startingReadings[name]
  assert.deepEqual(evidence.rows, values.map(value => '已登记冷藏温度 ' + value + ' °C'), '班次行数、读数或顺序有误')
  assert.deepEqual(evidence.events, values.map(value => ({ operation: 'temperature', value })), '实际提交次数、读数或顺序有误')
}

async function main() {
  const [endpoint, name, phase] = process.argv.slice(2)
  assert.ok(endpoint && name && phase, 'node verify-temperature.cjs <专用 CDP URL> <fresh|rerun|partial|mismatch|excess> <before|after>')
  const browser = await chromium.connectOverCDP(endpoint)
  try {
    const pages = browser.contexts().flatMap(context => context.pages()).filter(page => {
      const url = new URL(page.url())
      return url.protocol === 'file:' && url.pathname.endsWith('/v2.html')
    })
    assert.equal(pages.length, 1, '专用端口须有唯一的 2.0 版样品室')
    const evidence = await readShift(pages[0])
    console.log(JSON.stringify({ name, phase, ...evidence }))
    verifyShift(name, phase, evidence)
  } finally {
    await browser.close()
  }
}

if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1 })
module.exports = { readShift, verifyShift, startingReadings }
