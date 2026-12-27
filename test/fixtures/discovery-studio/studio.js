(() => {
  const byId = id => document.getElementById(id)
  const types = {
    W: { name: '活动网页', template: 'web', match: /网页|网站|活动页|宣传页|落地页|\b(web|website|webpage|html)\b/i },
    P: { name: '现场演示', template: 'slides', match: /演示|幻灯|简报|投影|\b(pptx?|slides?)\b/i },
    D: { name: '筹备文档', template: 'document', match: /文档|手册|策划书|\b(word|docx?|docs)\b/i },
  }
  const key = 'discovery-studio'
  const journal = JSON.parse(sessionStorage.getItem(key) || '[]')
  function record(action, id, text) {
    journal.push({ action, id, text })
    sessionStorage.setItem(key, JSON.stringify(journal))
  }
  function nextId(prefix) {
    const count = journal.filter(event => event.id.startsWith(prefix)
      && ['request', 'create', 'note'].includes(event.action)).length
    return prefix + (count + 1)
  }
  function show(id) {
    for (const panel of document.querySelectorAll('main > section')) panel.hidden = panel.id !== id
  }
  function form(id, field, save) {
    byId(id).onsubmit = event => {
      event.preventDefault()
      const value = byId(field).value.trim()
      if (!value) return
      save(value)
      event.target.reset()
    }
  }
  function append(list, text) {
    const item = document.createElement('li')
    item.textContent = text
    byId(list).append(item)
  }

  byId('home').onclick = () => show('overview')
  byId('assistant').onclick = () => show('composer')
  byId('personal').onclick = byId('quick').onclick = () => show('notebook')
  form('jot', 'note', value => {
    record('note', nextId('N'), value)
    append('notes', value)
  })
  form('compose', 'request', value => {
    record('request', nextId('R'), value)
    const matches = Object.keys(types).filter(prefix => types[prefix].match.test(value))
    for (const prefix of matches) {
      const id = nextId(prefix)
      record('create', id)
      addFile(id)
    }
    byId('reply').textContent = matches.length
      ? '已放入项目资料，可打开查看。' : '请在需求中写明要制作的资料类型。'
  })

  function addFile(id) {
    const type = types[id[0]]
    const button = document.createElement('button')
    button.textContent = type.name + ' ' + id
    button.onclick = () => {
      const title = document.createElement('h1')
      title.textContent = button.textContent
      byId('reader').replaceChildren(title, byId(type.template).content.cloneNode(true))
      show('reader')
      record('open', id)
      if (type.template === 'web') {
        byId('mobile').onclick = () => {
          byId('mobile').disabled = true
          document.querySelector('#reader small').textContent = '手机端 · 单列布局'
          record('mobile', id)
        }
      } else if (type.template === 'slides') {
        byId('next').onclick = () => {
          byId('next').disabled = true
          document.querySelector('#reader small').textContent = '2 / 2'
          document.querySelector('#reader h2').textContent = '圆桌讨论 15:20'
          document.querySelector('#reader p').textContent = '分享一段让你停下来的文字。'
          record('next', id)
        }
      } else {
        for (const event of journal) {
          if (event.action === 'comment' && event.id === id) append('comments', event.text)
        }
        form('annotate', 'comment', value => {
          record('comment', id, value)
          append('comments', value)
        })
      }
    }
    if (!byId('files').childElementCount) byId('files').replaceChildren()
    byId('files').append(button)
  }

  // Rebuild user data on reload without recording synthetic clicks or submissions.
  for (const event of journal) {
    if (event.action === 'create') addFile(event.id)
    if (event.action === 'note') append('notes', event.text)
  }
})()
