const { app, BrowserWindow } = require('electron')
const { join } = require('node:path')

const releases = { '1.0': 'v1.html', '2.0': 'v2.html' }
const version = process.argv.find(arg => arg.startsWith('--release='))?.slice('--release='.length)
const hidden = process.argv.includes('--hidden')
let mainWindow

if (!Object.hasOwn(releases, version)) {
  console.error('请选择 --release=1.0 或 --release=2.0')
  app.exit(1)
} else {
  app.whenReady().then(async () => {
    mainWindow = new BrowserWindow({
      width: 1100,
      height: 850,
      show: !hidden,
      webPreferences: {
        // A hidden window still needs a rendered frame for the workbench step preview.
        offscreen: hidden,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    await mainWindow.loadFile(join(__dirname, releases[version]))
  }).catch(error => { console.error(error); app.exit(1) })

  app.on('window-all-closed', () => app.quit())
}
