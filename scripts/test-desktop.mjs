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

  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION uses native pointer alignment.
  [StructLayout(LayoutKind.Sequential)]
  struct BasicLimits {
    public long processTime, jobTime;
    public uint flags;
    public UIntPtr minWorkingSet, maxWorkingSet;
    public uint activeProcesses;
    public UIntPtr affinity;
    public uint priority, scheduling;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct ExtendedLimits {
    public BasicLimits basic;
    public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
    public UIntPtr processMemory, jobMemory, peakProcessMemory, peakJobMemory;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateJobObject(IntPtr security, string name);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);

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
      // The launcher holds the only job handle. Normal exit and launcher failure
      // both release the job, including descendants left by an interrupted hook.
      var job = CreateJobObject(IntPtr.Zero, null);
      if (job == IntPtr.Zero) throw new Win32Exception();
      try {
        const int extendedLimitInfo = 9;
        const uint killOnJobClose = 0x2000;
        var limits = new ExtendedLimits { basic = new BasicLimits { flags = killOnJobClose } };
        if (!SetInformationJobObject(job, extendedLimitInfo, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))))
          throw new Win32Exception();
        return RunMember(node, command, job, ref startup);
      } finally { CloseHandle(job); }
    } finally { CloseDesktop(desktop); }
  }

  static int RunMember(string node, string command, IntPtr job, ref Startup startup) {
    // Suspend before joining the job so even the first worker is accounted for.
    const int noConsole = 0x08000000, belowNormal = 0x4000, suspended = 4;
    Child child;
    if (!CreateProcess(node, new StringBuilder(command), IntPtr.Zero, IntPtr.Zero, true,
        noConsole | belowNormal | suspended, IntPtr.Zero, null, ref startup, out child)) throw new Win32Exception();
    try {
      if (!AssignProcessToJobObject(job, child.process)) {
        var cause = new Win32Exception();
        // Only this never-started process is outside the job.
        if (!TerminateProcess(child.process, 1)) throw new Win32Exception();
        throw cause;
      }
      if (ResumeThread(child.thread) == uint.MaxValue) throw new Win32Exception();
      int status;
      if (WaitForSingleObject(child.process, uint.MaxValue) != 0 || !GetExitCodeProcess(child.process, out status))
        throw new Win32Exception();
      return status;
    } finally {
      CloseHandle(child.thread);
      CloseHandle(child.process);
    }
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
