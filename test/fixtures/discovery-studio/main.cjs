const { app, BrowserWindow } = require('electron')
const { join } = require('node:path')

let studio
app.whenReady().then(async () => {
  studio = new BrowserWindow({
    width: 1080, height: 760, show: false,
    webPreferences: {
      offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false,
    },
  })
  await studio.loadFile(join(__dirname, 'index.html'))
}).catch(error => { console.error(error); app.exit(1) })
app.on('window-all-closed', () => app.quit())
