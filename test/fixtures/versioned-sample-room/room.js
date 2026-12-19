(() => {
  const journalKey = 'yunting.shift.journal'
  const journal = []
  sessionStorage.setItem(journalKey, JSON.stringify(journal))
  const entries = document.getElementById('entries')
  const emptyMessage = document.getElementById('empty')

  function wireForm(id, operation, defaultValue, summary) {
    const form = document.getElementById(id)
    if (!form) return
    form.addEventListener('submit', event => {
      event.preventDefault()
      const field = form.elements.namedItem('value')
      const value = field ? field.value.trim() : defaultValue
      if (field && !value) {
        field.focus()
        return
      }
      journal.push({ operation, value })
      sessionStorage.setItem(journalKey, JSON.stringify(journal))
      const entry = document.createElement('li')
      entry.textContent = summary(value)
      entries.append(entry)
      emptyMessage.hidden = true
      form.reset()
      form.closest('dialog')?.close()
    })
  }

  wireForm('receive', 'receive', '', value => `已登记来件 ${value}`)
  wireForm('inventory', 'inventory', 'A', () => '已完成 A 架盘点')
  wireForm('handover', 'handover', '', () => '已补发交接联')
  wireForm('temperature-log', 'temperature', '', value => `已登记冷藏温度 ${value} °C`)

  const sheet = document.getElementById('stock-sheet')
  if (sheet) {
    document.getElementById('open-stock').addEventListener('click', () => sheet.showModal())
    document.getElementById('cancel-stock').addEventListener('click', () => sheet.close())
  }
})()
