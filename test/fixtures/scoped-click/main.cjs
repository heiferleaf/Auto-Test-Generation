const { app, BrowserWindow } = require('electron');
const { join } = require('node:path');

let window;
app.whenReady().then(async () => {
  window = new BrowserWindow({
    width: 860, height: 720, show: false, useContentSize: true,
    webPreferences: { offscreen: true, webviewTag: true, sandbox: true, backgroundThrottling: false },
  });
  await window.loadFile(join(__dirname, 'ledger.html'));
}).catch(error => { console.error(error); app.exit(1); });
app.on('window-all-closed', () => app.quit());
