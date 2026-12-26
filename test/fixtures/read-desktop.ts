import { execFileSync } from 'node:child_process';

// Observe the Node process itself and its PowerShell child independently. A child
// alone cannot prove which desktop the Vitest worker was assigned.
const query = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -Name Desktop -Namespace Probe -MemberDefinition @'
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] public static extern IntPtr GetThreadDesktop(uint tid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode, ExactSpelling=true)]
  public static extern bool GetUserObjectInformationW(IntPtr h, int kind, System.Text.StringBuilder value, int size, out int used);
  [DllImport("user32.dll")] public static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr handle);
'@
function Read-DesktopName([IntPtr]$handle) {
  $name = [Text.StringBuilder]::new(512)
  $used = 0
  if (![Probe.Desktop]::GetUserObjectInformationW($handle, 2, $name, 1024, [ref]$used) -or !$name.Length) {
    throw 'Unable to read desktop name'
  }
  $name.ToString().ToLowerInvariant()
}
$node = Get-Process -Id $env:ATG_PROBE_PID
$names = @($node.Threads | ForEach-Object {
  $handle = [Probe.Desktop]::GetThreadDesktop($_.Id)
  if ($handle -ne [IntPtr]::Zero) { Read-DesktopName $handle }
} | Sort-Object -Unique)
if ($names.Count -ne 1) { throw "No unique desktop for Node $($node.Id): $names" }
$active = [Probe.Desktop]::OpenInputDesktop(0, $false, 1)
if ($active -eq [IntPtr]::Zero) { throw 'Cannot observe the input desktop' }
try {
  $thread = [Probe.Desktop]::GetCurrentThreadId()
  @{
    pid = $node.Id
    node = $names[0]
    child = Read-DesktopName ([Probe.Desktop]::GetThreadDesktop($thread))
    input = Read-DesktopName $active
  } | ConvertTo-Json -Compress
} finally {
  [void][Probe.Desktop]::CloseDesktop($active)
}
`;

type Desktop = { pid: number; node: string; child: string; input: string };

export function readDesktop({ requireIsolation = false } = {}): Desktop {
  const encoded = Buffer.from(query, 'utf16le').toString('base64');
  try {
    const state: Desktop = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8', windowsHide: true, timeout: 20_000,
      env: { ...process.env, ATG_PROBE_PID: String(process.pid) },
    }));
    if (requireIsolation) {
      // On a locked workstation the input desktop can be Winlogon while the user's windows remain on Default.
      const node = state.node.toLowerCase();
      const input = state.input.trim().toLowerCase();
      if (state.pid !== process.pid || !/^atg-tests-[0-9a-f]{32}$/.test(node)
        || !input || input === node || state.child.toLowerCase() !== node) {
        throw new Error('Unexpected desktop assignment ' + JSON.stringify(state));
      }
    }
    return state;
  } catch (cause) {
    if (!requireIsolation) throw cause;
    throw new Error('无法确认 Windows 独立测试桌面，已中止可见窗口测试。请使用 npm run test:desktop 启动。', { cause });
  }
}
