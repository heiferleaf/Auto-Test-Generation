// Keep input history in the main process so reloading the page cannot erase a duplicate click.
if (process.type === 'renderer') {
  const { ipcRenderer } = require('electron');
  for (const event of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
    document.addEventListener(event, e => {
      ipcRenderer.send('input-event', { event, control: e.target.tagName, trusted: e.isTrusted });
    }, true);
  }
} else {
  const { app, BrowserWindow, ipcMain, screen } = require('electron');
  const { appendFileSync } = require('node:fs');
  const { join } = require('node:path');
  let win;
  setTimeout(() => app.exit(1), 85_000);
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(async () => {
    const log = join(app.getPath('userData'), 'native-events.jsonl');
    const area = screen.getPrimaryDisplay().workArea;
    win = new BrowserWindow({
      x: area.x + area.width - 232, y: area.y + area.height - 86, width: 224, height: 78,
      frame: false, show: false, skipTaskbar: true, webPreferences: { sandbox: true, preload: __filename },
    });
    function record(entry) {
      const state = { pid: process.pid, visible: win.isVisible(), minimized: win.isMinimized(), focused: win.isFocused() };
      appendFileSync(log, JSON.stringify({ ...state, ...entry }) + '\n');
    }
    for (const event of ['focus', 'minimize', 'hide']) win.on(event, () => record({ event }));
    ipcMain.on('input-event', ({ sender }, entry) => {
      if (sender === win.webContents) record(entry);
    });
    const html = '<title>Desktop intake</title><button>Register</button> <output>Pending</output>' +
      '<script>let count=0;document.querySelector("button").onclick=e=>{' +
      'if(e.isTrusted)document.querySelector("output").textContent="Registered "+(++count)}</script>';
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
    // Physical pointer input passes through this small window to the user's desktop.
    win.setIgnoreMouseEvents(true);
    win.showInactive();
    record({ event: 'ready' });
  }).catch(error => { console.error(error); app.exit(1); });
}
