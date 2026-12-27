import { existsSync, realpathSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { tcpListeners } from '../cdp/launch-process';
import { matchLocalApps, matchingProgramName, nameKey, type AppMatches, type DiscoveryInventory } from './app-discovery';
import { loadTargetCatalog } from './launch-target';
import { REGISTRATION_READER } from './windows-registration';
import { WINDOWS_ARGV } from './windows-argv';
import { inspectWindows, installedExecutables } from './target-process';

// Input crosses the process boundary as data. Never interpolate a user-supplied name into PowerShell.
// Only return paths for this query. Command lines and window titles stay inside the helper.
const INVENTORY = String.raw`
$ErrorActionPreference = 'Stop'
$query = $env:ATG_QUERY | ConvertFrom-Json
function Name-Key([string] $value) {
  return (($value.Trim() -replace '\.exe$','') -replace '\s+','').ToLowerInvariant()
}
function Local-Path([string] $path) { return $path -match '^[a-z]:[\\/]' }
$files = @{}
$installDirs = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
$rows = [Collections.Generic.List[object]]::new()
function Add-File([string] $file, [string] $label, [bool] $registered = $false) {
  if (!(Local-Path $file) -or $file -notmatch '\.exe$' -or $files.ContainsKey($file)) { return }
  # Missing registered files are stale. Access errors leave a known candidate unresolved.
  # PATH, in contrast, contains speculative paths for unrelated programs.
  if ($registered -or $label) {
    try { $item = Get-Item -LiteralPath $file -ErrorAction Stop }
    catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { return }; throw }
  } else {
    $item = Get-Item -LiteralPath $file -ErrorAction SilentlyContinue
  }
  if (!$item -or $item.PSIsContainer) { return }
  $row = @{ appPath=$item.FullName; displayName=$label }
  $version = $item.VersionInfo
  $row.productName = $version.ProductName
  $row.fileDescription = $version.FileDescription
  $row.publisher = $version.CompanyName
  if ((Name-Key $version.ProductName) -eq $query.key -and $version.FileDescription -and $version.CompanyName) {
    $dir = $item.DirectoryName
    if ($dir -ne [IO.Path]::GetPathRoot($dir)) { [void]$installDirs.Add($dir) }
  }
  $files[$item.FullName] = $true
  $rows.Add($row)
}
foreach ($file in $query.presets) { Add-File $file '' $true }
${REGISTRATION_READER}
foreach ($app in (Read-Installations)) {
  if ((Name-Key $app.DisplayName) -ne $query.key) { continue }
  $dir = ([string] $app.InstallLocation).Trim().Trim('"')
  if ($dir) {
    if (Local-Path $dir) {
      try { $executables = Get-ChildItem -LiteralPath $dir -File -Filter '*.exe' -ErrorAction Stop }
      catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { continue }; throw }
      foreach ($file in $executables) { Add-File $file.FullName $app.DisplayName }
    }
  } elseif ($app.DisplayIcon -match '^"?(.+?\.exe)(?:"|,|$)') {
    Add-File $Matches[1] $app.DisplayName
  }
}
$keys = 'HKCU:\Software\Microsoft\Windows\CurrentVersion','HKLM:\Software\Microsoft\Windows\CurrentVersion','HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion'
foreach ($key in $keys) {
  $root = Get-Item -LiteralPath "$key\App Paths" -ErrorAction SilentlyContinue
  if (!$root) { continue }
  try {
    foreach ($filename in $root.GetSubKeyNames()) {
      if ((Name-Key $filename) -ne $query.key) { continue }
      $entry = $root.OpenSubKey($filename)
      if (!$entry) { continue }
      try { Add-File ([string]$entry.GetValue('')).Trim('"') $filename }
      finally { $entry.Dispose() }
    }
  } finally { $root.Dispose() }
}
$probed = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($dir in $env:PATH.Split(';')) {
  if (!(Local-Path $dir)) { continue }
  foreach ($stem in $query.stems) {
    $candidate = [IO.Path]::Combine($dir, "$stem.exe")
    # Only speculative PATH entries may be skipped on a failed existence check.
    # Registered programs above must still distinguish an inaccessible file from a stale entry.
    if ($probed.Add($candidate) -and [IO.File]::Exists($candidate)) { Add-File $candidate '' }
  }
}
$expected = @{}
$expected[$query.key] = $true
# Include files from matching installation records. Verify their product identity in the matcher.
foreach ($file in $files.Keys) { $expected[(Name-Key ([IO.Path]::GetFileName($file)))] = $true }
$parserLoaded = $false
function In-ReleaseDirectory([string] $path) {
  if (!$installDirs.Count) { return $false }
  $dir = [IO.Path]::GetDirectoryName($path)
  while ($dir) {
    $dir = [IO.Path]::GetDirectoryName($dir)
    if ($dir -and $installDirs.Contains($dir)) { return $true }
  }
  return $false
}
foreach ($app in (Get-CimInstance Win32_Process -Property Name,ExecutablePath,ProcessId,CommandLine)) {
  $path = $app.ExecutablePath
  if (!(Local-Path $path)) {
    if ($expected.ContainsKey((Name-Key $app.Name))) {
      $rows.Add(@{ appPath=''; realPath=''; running=$true; processName=$app.Name })
    }
    continue
  }
  # A file at the installation root can have the same basename as a different
  # program under a release folder. Only an exact path proves a direct match.
  $processKey = Name-Key $app.Name
  $nested = !$files.ContainsKey($path) -and $processKey -ne $query.key -and (In-ReleaseDirectory $path)
  if (!$nested -and !$files.ContainsKey($path) -and !$expected.ContainsKey($processKey)) { continue }
  # The matcher applies one auxiliary-program rule to both installed files and release processes.
  if ($nested -and !$app.CommandLine) { continue }
  $row = @{ appPath=$path; running=$true; processName=$app.Name }
  if (!$nested) {
    if ($processKey -eq $query.key -and !$files.ContainsKey($path)) {
      try { $row.productName = [Diagnostics.FileVersionInfo]::GetVersionInfo($path).ProductName }
      catch [IO.FileNotFoundException] { }
    }
    $rows.Add($row)
    if (!$app.CommandLine -or $app.CommandLine -notlike '*remote-debugging-port*') { continue }
  }
  if (!$parserLoaded) {
    ${WINDOWS_ARGV}
    $parserLoaded = $true
  }
  $argv = [LaunchArgs]::Read($app.CommandLine)
  $declared = @()
  $child = $false
  for ($i = 1; $i -lt $argv.Length; $i++) {
    $arg = $argv[$i]
    if ($arg -eq '--') { break }
    if ($arg -match '^(?:--?|/)type(?:=|$)') { $child = $true }
    if ($arg -match '^(?:--?|/)remote-debugging-port(?:=|$)') { $declared += $arg }
  }
  # A direct install can run its renderer from the same binary as the main process.
  # Keep evidence that it is running but never attach via a child listener.
  if ($child) { continue }
  if ($nested) {
    $process = Get-Process -Id $app.ProcessId -ErrorAction SilentlyContinue
    if (!$process) { continue }
    $window = $process.MainWindowHandle -ne [IntPtr]::Zero -and ![string]::IsNullOrWhiteSpace($process.MainWindowTitle)
    if (!$window -and !$declared.Count) { continue }
    try { $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($path) }
    catch [IO.FileNotFoundException] { continue }
    if ((Name-Key $version.ProductName) -ne $query.key) { continue }
    $row.nestedMain = $true
    $row.hasMainWindow = $window
    $row.productName = $version.ProductName
    $row.fileDescription = $version.FileDescription
    $row.publisher = $version.CompanyName
    $rows.Add($row)
  }
  if ($declared.Count -eq 1 -and $declared[0] -cmatch '^--remote-debugging-port=(\d{1,5})$') {
    $port = [int]$Matches[1]
    if ($port -gt 0 -and $port -le 65535) { $row.pid = [int]$app.ProcessId; $row.port = $port }
  }
}
ConvertTo-Json -InputObject $rows.ToArray() -Depth 4 -Compress
`;

async function presetPaths(root: string, key: string): Promise<string[]> {
  if (!existsSync(join(root, 'scripts', 'targets.json'))) return [];
  const paths = new Set<string>();
  for (const target of loadTargetCatalog(root)) {
    const platform = target.platforms?.win32;
    const names = platform?.discovery?.displayNames ?? [];
    if (![target.name, target.label, ...names].some(name => nameKey(name) === key)) continue;
    if (platform?.exe && platform.exe !== 'auto-detect' && existsSync(platform.exe)) paths.add(platform.exe);
    for await (const candidate of installedExecutables(target)) paths.add(candidate);
  }
  return [...paths];
}

export async function discoverWindowsApps(root: string, name: string): Promise<AppMatches> {
  if (process.platform !== 'win32') throw new Error('系统应用查询目前只支持 Windows，可直接连接已授权端口');
  const key = nameKey(name);
  try {
    const presets = await presetPaths(root, key);
    const knownPaths = new Set(presets.map(path => path.toLowerCase()));
    const knownNames = new Set(presets.map(path => nameKey(basename(path))));
    const stems = [...new Set([name.replace(/\.exe$/i, ''), key])];
    const json = await inspectWindows(INVENTORY, { ATG_QUERY: JSON.stringify({ key, stems, presets }) });
    const candidates = JSON.parse(json) as (DiscoveryInventory[number] & { pid?: number; port?: number })[];
    // Read the OS listener table once. Never connect to a candidate or trust another process's port.
    const listening = new Set<string>();
    if (candidates.some(candidate => candidate.port)) {
      for (const line of (await tcpListeners()).split(/\r?\n/)) {
        const match = line.match(/^\s*TCP\s+127\.0\.0\.1:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
        if (match) listening.add(match[2] + ':' + match[1]);
      }
    }
    const inventory: DiscoveryInventory = [];
    for (const item of candidates) {
      let realPath: string | undefined;
      if (item.appPath) {
        try {
          const resolved = realpathSync(item.appPath);
          if (statSync(resolved).isFile()) realPath = resolved;
        } catch (error) {
          // A removed file is a stale entry. A relevant installation we cannot
          // inspect is not evidence that another installation is the only one.
          const code = (error as NodeJS.ErrnoException).code;
          if (!item.running && code !== 'ENOENT' && code !== 'ENOTDIR' &&
              (knownPaths.has(item.appPath.toLowerCase()) || matchingProgramName(key, item))) throw error;
        }
      }
      if (!realPath) {
        // The OS reported a process. Losing access to its file cannot prove the application is idle.
        if (item.running) {
          const processName = item.processName || basename(item.appPath);
          const aliases = knownNames.has(nameKey(processName)) ? [name] : [];
          inventory.push({ running: true, appPath: '', realPath: '', processName, aliases });
        }
        continue;
      }
      const aliases = knownPaths.has(realPath.toLowerCase()) ? [name] : [];
      const ports = item.port && listening.has(item.pid + ':' + item.port) ? [item.port] : [];
      inventory.push({ ...item, realPath, aliases, ports });
    }
    return matchLocalApps(name, inventory);
  } catch {
    // Process launch errors can include command text. Never forward them to an MCP client.
    throw new Error('Windows 应用查询失败，无法核实本机软件与监听状态。请检查系统查询权限');
  }
}
