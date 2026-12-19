const { app, BrowserWindow } = require('electron');

// The order suites serve both origins through Playwright's page.route.
let window;
app.whenReady().then(async () => {
  window = new BrowserWindow({
    width: 640, height: 360, useContentSize: true, show: false,
    webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false },
  });
  await window.loadURL('about:blank');
}).catch(error => { console.error(error); app.exit(1); });
app.on('window-all-closed', () => app.quit());
