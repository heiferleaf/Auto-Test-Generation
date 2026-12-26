// Read only the fields we use. The shell's registry provider expands every property of every
// installer when given a wildcard, which can block discovery on machines with many programs.
export const REGISTRATION_READER = String.raw`
function Read-Installations {
  $roots = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
    'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
  foreach ($key in $roots) {
    $root = Get-Item -LiteralPath $key -ErrorAction SilentlyContinue
    if (!$root) { continue }
    try {
      foreach ($name in $root.GetSubKeyNames()) {
        $entry = $root.OpenSubKey($name)
        if (!$entry) { continue }
        try {
          $display = $entry.GetValue('DisplayName')
          if ($display) {
            @{ DisplayName=$display; DisplayIcon=$entry.GetValue('DisplayIcon'); InstallLocation=$entry.GetValue('InstallLocation') }
          }
        } finally { $entry.Dispose() }
      }
    } finally { $root.Dispose() }
  }
}
`;
