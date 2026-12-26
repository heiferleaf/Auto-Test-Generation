// Developer-only Windows test launcher. Real windows keep their native visibility and
// focus semantics on a separate desktop. Never switch desktops or retry on the user's.
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

if (process.platform !== 'win32') {
  console.error('test:desktop requires Windows. Use npm test on this platform.');
  process.exit(1);
}

// CreateProcessW receives an executable and a Windows argv string, never a shell
// command. Double backslashes only before an embedded quote or the closing quote.
function quoteArgument(value) {
  return '"' + value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
}
const require = createRequire(import.meta.url);
const vitest = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
const command = [process.execPath, vitest, 'run', ...process.argv.slice(2)].map(quoteArgument).join(' ');
const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');

// System PowerShell supplies the Win32 interop without a native package or a persistent worker.
const launcher = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class TestDesktop {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct Startup {
    public int size;
    public string reserved, desktop, title;
    public int x, y, width, height, xChars, yChars, fill, flags;
    public short show, reservedLength;
    public IntPtr reservedData, input, output, error;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct Child {
    public IntPtr process, thread;
    public uint processId, threadId;
  }

  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, int flags, int access, IntPtr security);
  [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int kind);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity,
    bool inherit, int flags, IntPtr env, string cwd, ref Startup startup, out Child child);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint timeout);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetExitCodeProcess(IntPtr process, out int status);

  public static int Run(string node, string command) {
    var startup = new Startup {
      size = Marshal.SizeOf(typeof(Startup)), desktop = "ATG-Tests-" + Guid.NewGuid().ToString("N"),
      flags = 0x100, input = GetStdHandle(-10), output = GetStdHandle(-11), error = GetStdHandle(-12)
    };
    var desktop = CreateDesktop(startup.desktop, IntPtr.Zero, IntPtr.Zero, 0, 0x1ff, IntPtr.Zero);
    if (desktop == IntPtr.Zero) throw new Win32Exception();
    try {
      Child child;
      // CREATE_NO_WINDOW suppresses a console, not the test application's GUI.
      const int noConsole = 0x08000000, belowNormal = 0x4000;
      if (!CreateProcess(node, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true,
          noConsole | belowNormal, IntPtr.Zero, null, ref startup, out child)) throw new Win32Exception();
      CloseHandle(child.thread);
      try {
        int status;
        if (WaitForSingleObject(child.process, uint.MaxValue) != 0 || !GetExitCodeProcess(child.process, out status))
          throw new Win32Exception();
        return status;
      } finally { CloseHandle(child.process); }
    } finally { CloseDesktop(desktop); }
  }
}
'@
$nodeExe = $env:ATG_TEST_NODE
$testCommand = $env:ATG_TEST_COMMAND
$env:ATG_TEST_NODE = $null
$env:ATG_TEST_COMMAND = $null
exit [TestDesktop]::Run($nodeExe, $testCommand)
`;
const run = spawnSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', launcher], {
  env: { ...process.env, ATG_TEST_NODE: process.execPath, ATG_TEST_COMMAND: command },
  windowsHide: true, stdio: 'inherit',
});
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
