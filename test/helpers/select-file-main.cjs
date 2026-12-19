const { app, BrowserWindow } = require('electron');

// Keep the owned draft offscreen and disable network access. All previews are local File reads.
let draft;
app.whenReady().then(async () => {
  draft = new BrowserWindow({
    show: false,
    webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false },
  });
  draft.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] },
    (_details, callback) => callback({ cancel: true }));
  await draft.loadURL('about:blank');
}).catch(error => { console.error(error); app.exit(1); });
app.on('window-all-closed', () => app.quit());
