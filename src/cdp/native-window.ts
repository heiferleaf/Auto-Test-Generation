import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { probeIdentity } from './targets';
import { promisify } from 'node:util';
import type { Browser } from 'playwright';
import { listeningProcesses } from './launch-process';
import type { WindowState } from './window-restore';

const exec = promisify(execFile);

// Stay on the local interactive desktop. Enumerating by title or foreground
// focus can select a different application or a second copy of the same one.
const inspectWindow = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class ElectronWindow {
  private delegate bool Visit(IntPtr hwnd, IntPtr state);
  [DllImport("user32.dll")] private static extern bool EnumWindows(Visit callback, IntPtr state);
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint process);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder result, int size);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int command);
  public static IntPtr Find(uint process) {
    int count = 0;
    IntPtr found = IntPtr.Zero;
    bool complete = EnumWindows((hwnd, state) => {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      // An owned BrowserWindow can hold the only page even when its parent is a visible BaseWindow.
      if (owner != process) return true;
      var name = new StringBuilder(128);
      GetClassName(hwnd, name, name.Capacity);
      if (name.ToString() == "Chrome_WidgetWin_1") { count++; found = hwnd; }
      return true;
    }, IntPtr.Zero);
    return complete && count == 1 && IsWindowVisible(found) ? found : IntPtr.Zero;
  }
}
'@
$proc = [Diagnostics.Process]::GetProcessById($browserProcess)
try {
  $null = $proc.Handle
  if ($proc.HasExited -or $proc.StartTime.ToUniversalTime().Ticks -gt $startedBefore) { return }
  $window = [ElectronWindow]::Find($browserProcess)
  if ($window -eq [IntPtr]::Zero) { return }
  [Console]::WriteLine('READY')
  if ([Console]::ReadLine() -ne 'CONFIRM') { return }
  $minimized = [ElectronWindow]::IsIconic($window)
  $zoomed = [ElectronWindow]::IsZoomed($window)
  $changed = $minimized -or ($maximize -and -not $zoomed)
  if ($changed) {
    # SW_SHOWNOACTIVATE preserves the user's focus during a background restore.
    $command = if ($maximize) { 3 } else { 4 }
    if ($proc.HasExited -or [ElectronWindow]::Find($browserProcess) -ne $window) { return }
    if (-not [ElectronWindow]::ShowWindowAsync($window, $command)) { return }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ([ElectronWindow]::IsIconic($window) -or ($maximize -and -not [ElectronWindow]::IsZoomed($window))) {
      if ($proc.HasExited -or $timer.ElapsedMilliseconds -ge 2000) { return }
      Start-Sleep -Milliseconds 40
    }
  }
  if ($proc.HasExited -or [ElectronWindow]::Find($browserProcess) -ne $window -or [ElectronWindow]::IsIconic($window)) { return }
  $state = if ([ElectronWindow]::IsZoomed($window)) { 'maximized' } else { 'normal' }
  @{ state=$state; changed=$changed } | ConvertTo-Json -Compress
} finally { $proc.Dispose() }
`;

export async function restoreNativeWindow(
  browser: Browser, port: number, maximize: boolean, stillUnique: () => Promise<boolean>,
): Promise<WindowState> {
  if (process.platform !== 'win32') throw new Error('当前仅支持在 Windows 恢复窗口');
  const before = Date.now();
  const [id, owners] = await Promise.all([
    probeIdentity(() => browser.newBrowserCDPSession(), async session => {
      const { processInfo } = await session.send('SystemInfo.getProcessInfo');
      const processes = processInfo.filter(p => p.type === 'browser');
      return processes.length === 1 ? String(processes[0].id) : undefined;
    }, 2500),
    listeningProcesses(port),
  ]);
  const pid = Number(id);
  if (!Number.isSafeInteger(pid) || pid <= 0 || owners.length !== 1 || owners[0] !== pid) {
    throw new Error('无法确认唯一的本地窗口进程');
  }
  // Only validated numbers and a boolean enter the helper. Its HWND must be
  // pinned BEFORE the last CDP identity check, even if shell startup is slow.
  const ticks = (BigInt(before + 1) + 62135596800000n) * 10000n;
  const args = `$browserProcess=${pid};$startedBefore=${ticks}L;$maximize=$${maximize};`;
  // PowerShell 7 can compile the helper in process. Fall back only when no such binary was started.
  const inspect = (shell: string) => {
    const task = exec(shell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', args + inspectWindow],
      { windowsHide: true, timeout: 8000, encoding: 'utf8' });
    const { stdin, stdout } = task.child;
    // No acknowledgement means no change. A broken pipe is handled via the
    // process result, including a timeout during the second identity check.
    stdin?.on('error', () => undefined);
    const lines = createInterface({ input: stdout! });
    lines.once('line', line => {
      if (line !== 'READY') { stdin?.end(); return; }
      void stillUnique().then(confirmed => {
        const allowed = confirmed && browser.isConnected() && Date.now() - before < 14_000;
        stdin?.end(allowed ? 'CONFIRM\n' : '');
      }, () => stdin?.end());
    });
    return task;
  };
  const result = await inspect('pwsh.exe').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return inspect('powershell.exe');
    throw error;
  }).catch(error => {
    throw new Error('未能核实窗口状态，请重新观察后再操作', { cause: error });
  });
  const response = result.stdout.trim().split(/\r?\n/);
  if (response.length !== 2 || response[0] !== 'READY' || !await stillUnique()) {
    throw new Error('无法确认唯一可见窗口或恢复状态，隐藏窗口不会被打开');
  }
  return JSON.parse(response[1]);
}
