// The broker stays alive even when its browser exits. Only the test's private
// directory controls teardown, including when a rejected broker is terminated.
const { spawn } = require('node:child_process');
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createServer } = require('node:http');

const { HANDOFF_DIR: dir, HANDOFF_ROLE: role, HANDOFF_MODE: mode,
  HANDOFF_PORT: port, ATG_RENDERED_TEXT_ELECTRON: electron } = process.env;
const file = name => join(dir, name);
const mark = (name, value = true) => writeFileSync(file(name), JSON.stringify(value));
const args = process.argv.slice(2);
const finish = () => process.versions.electron ? require('electron').app.exit(0) : process.exit(0);
setTimeout(finish, 60_000);
setInterval(() => { if (existsSync(file('cleanup'))) finish(); }, 50);

if (role === 'launcher' || role === 'relay') {
  if (mode !== 'sibling') {
    if (role === 'relay') mark('relay.json', { pid: process.pid, parent: process.ppid, args });
    const childRole = mode === 'grandchild' && role === 'launcher' ? 'relay' : 'browser';
    const forwarded = args.map(arg => {
      if (mode === 'wrong-profile' && arg.startsWith('--user-data-dir=')) return arg + '-other';
      if (mode === 'wrong-port' && arg.startsWith('--remote-debugging-port=')) return '--remote-debugging-port=0';
      return arg;
    });
    // A broker exiting must not end its child via the broker's Windows job.
    const child = spawn(mode === 'electron' ? electron : process.execPath, [__filename, ...forwarded], {
      env: { ...process.env, HANDOFF_ROLE: childRole }, windowsHide: true, stdio: 'ignore', detached: true,
    });
    mark(childRole + '.pid', child.pid);
  }
} else {
  mark(role + '.json', { pid: process.pid, parent: process.ppid, args });
  if (process.versions.electron) {
    const { app, BrowserWindow } = require('electron');
    let window;
    app.on('window-all-closed', () => app.quit());
    app.whenReady().then(async () => {
      window = new BrowserWindow({ show: false });
      await window.loadURL('data:text/html,<title>Handoff specimen</title>');
    });
  } else {
    // A real Windows process with a controllable CDP peer. In particular it
    // can acknowledge Browser.close and lose its port without exiting.
    const { WebSocketServer } = require('ws');
    const endpoint = 'ws://127.0.0.1:' + port + '/devtools/';
    const server = createServer((request, response) => {
      response.setHeader('Connection', 'close');
      response.setHeader('Content-Type', 'application/json');
      response.end(JSON.stringify(request.url === '/json/version'
        ? { webSocketDebuggerUrl: endpoint + 'browser/' + role }
        : [{ type: 'page', id: role, webSocketDebuggerUrl: endpoint + 'page/' + role }]));
    });
    const sockets = new WebSocketServer({ server, path: '/devtools/browser/' + role });
    function release() {
      for (const socket of sockets.clients) socket.terminate();
      server.close(() => mark(role + '.released'));
    }
    let connections = 0;
    let closing = false;
    sockets.on('connection', socket => {
      const connection = ++connections;
      const log = event => appendFileSync(file(role + '.jsonl'), JSON.stringify({ connection, event }) + '\n');
      socket.on('message', message => {
        const { method, id } = JSON.parse(message.toString());
        if (method === 'SystemInfo.getProcessInfo') {
          // A pipelined close sent before the PID response must appear first in the trace.
          setTimeout(() => {
            if (socket.readyState !== socket.OPEN) return;
            const processInfo = [{ type: 'browser', id: process.pid }];
            socket.send(JSON.stringify({ id, result: { processInfo } }), error => {
              if (!error) log('identity-replied');
            });
          }, 20);
        } else if (method === 'Browser.close') {
          log('close');
          mark(role + '.close');
          socket.send(JSON.stringify({ id, result: {} }));
          if (!closing) {
            closing = true;
            setTimeout(mode === 'ack-only' ? release : finish, 50);
          }
        } else {
          socket.send(JSON.stringify({ id, error: { code: -32601, message: 'Unknown command' } }));
        }
      });
    });
    server.listen(Number(port), '127.0.0.1');
    if ((mode === 'replace' || mode === 'replace-after-exit') && role === 'browser') {
      const check = setInterval(() => {
        if (!existsSync(file('release'))) return;
        clearInterval(check);
        if (mode === 'replace-after-exit') finish();
        else release();
      }, 25);
    }
  }
}
