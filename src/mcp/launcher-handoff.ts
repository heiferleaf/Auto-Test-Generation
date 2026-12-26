import { WINDOWS_ARGV } from './windows-argv';
import type { ChildProcess } from 'node:child_process';
import { listeningProcesses, ownedBrowserEndpoint, requireRunningLauncher, sendBrowserCommand } from '../cdp/launch-process';

type Inspect = (script: string) => Promise<string>;
export type AdoptedBrowser = { pid: number; stopBrowser(): Promise<'stopped' | 'already-exited' | 'unconfirmed'> };

// Only integer process IDs enter the script. Parse the process's actual command
// line with Windows quoting rules. Paths (including spaces and quotes around a
// value) are data, never PowerShell source.
const inspectChild = String.raw`
$ErrorActionPreference = 'Stop'
${WINDOWS_ARGV}
$launcher = [Diagnostics.Process]::GetProcessById($launcherId)
$browser = [Diagnostics.Process]::GetProcessById($browserId)
try {
  $null = $launcher.Handle
  $null = $browser.Handle
  $created = $browser.StartTime.ToUniversalTime().Ticks
  if ($created -lt $launcher.StartTime.ToUniversalTime().Ticks) { return }
  $peer = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$browserId" -Property ParentProcessId,CommandLine
  if ($peer.ParentProcessId -ne $launcherId -or !$peer.CommandLine) { return }
  $argv = [LaunchArgs]::Read($peer.CommandLine)
  if ($launcher.HasExited -or $browser.HasExited) { return }
  @{ created=[string]$created; argv=$argv } | ConvertTo-Json -Compress
} finally { $browser.Dispose(); $launcher.Dispose() }
`;

// Keep the exact 100 ns creation time as a string. Never signal a process
// obtained from a PID lookup. Wait only on a handle with the saved identity.
const observeChild = String.raw`
$ErrorActionPreference = 'Stop'
try { $browser = [Diagnostics.Process]::GetProcessById($browserId) }
catch [System.ArgumentException] { 'exited'; return }
try {
  $null = $browser.Handle
  if ($browser.StartTime.ToUniversalTime().Ticks -ne $created) { 'replaced'; return }
  if ($browser.WaitForExit($waitMs)) { 'exited' } else { 'running' }
} finally { $browser.Dispose() }
`;

function matchesLaunch(argv: unknown, port: number, profile: string): boolean {
  if (!Array.isArray(argv) || !argv.every(arg => typeof arg === 'string')) return false;
  const args = argv.slice(1);
  const end = args.indexOf('--');
  const switches = end === -1 ? args : args.slice(0, end);
  const ports = switches.filter(arg => /^(?:--?|\/)remote-debugging-port(?:=|$)/i.test(arg));
  const profiles = switches.filter(arg => /^(?:--?|\/)user-data-dir(?:=|$)/i.test(arg));
  return ports.length === 1 && ports[0] === `--remote-debugging-port=${port}`
    && profiles.length === 1 && profiles[0] === `--user-data-dir=${profile}`;
}

export async function adoptLaunchedBrowser(
  launcher: ChildProcess, port: number, profile: string, inspect: Inspect,
): Promise<AdoptedBrowser | undefined> {
  const launcherId = launcher.pid;
  const owners = await listeningProcesses(port);
  const pid = owners[0];
  if (!launcherId || !Number.isSafeInteger(launcherId) || launcherId <= 0 || owners.length !== 1
    || !Number.isSafeInteger(pid) || pid <= 0 || pid === launcherId) return;
  requireRunningLauncher(launcher);
  const raw = await inspect(`$launcherId=${launcherId};$browserId=${pid};` + inspectChild);
  if (!raw) return;
  const { created, argv } = JSON.parse(raw);
  if (typeof created !== 'string' || !/^\d{18,19}$/.test(created) || !matchesLaunch(argv, port, profile)) return;
  // Process inspection can take long enough for the listener to change.
  const [endpoint, current] = await Promise.all([ownedBrowserEndpoint(pid, port), listeningProcesses(port)]);
  if (!endpoint || current.length !== 1 || current[0] !== pid) return;
  requireRunningLauncher(launcher);

  const observe = (waitMs: number) => inspect(`$browserId=${pid};$created=${created}L;$waitMs=${waitMs};` + observeChild);
  return {
    pid,
    async stopBrowser() {
      let requested = false;
      await sendBrowserCommand(endpoint, 'Browser.close', {
        pid,
        async confirm() {
          const [current, state] = await Promise.all([listeningProcesses(port), observe(0)]);
          requested = state === 'running' && current.length === 1 && current[0] === pid;
          return requested;
        },
      }).catch(() => undefined);
      // CDP may disappear before replying, or reply and leave the process alive.
      const state = await observe(requested ? 6000 : 0).catch(() => undefined);
      if (state !== 'exited') return 'unconfirmed';
      // A launcher can outlive its browser. Only a confirmed close belongs to this call.
      return requested ? 'stopped' : 'already-exited';
    },
  };
}
