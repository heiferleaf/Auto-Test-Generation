import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { discoverWindowsApps } from '../src/mcp/windows-discovery';

const root = fileURLToPath(new URL('../', import.meta.url));
const app = 'Quill' + randomUUID().slice(0, 8);
const fixture = vi.hoisted(() => ({ directory: '', variables: {} as Record<string, string> }));

// Only the PowerShell child gets the test inputs. Keep the actual inventory query and decoding.
vi.mock('../src/mcp/target-process', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/mcp/target-process')>();
  return {
    ...actual,
    inspectWindows: (script: string, variables?: Record<string, string>) =>
      actual.inspectWindows(script, { ...variables, ...fixture.variables }),
  };
});

vi.mock('../src/mcp/windows-registration', () => ({
  REGISTRATION_READER: String.raw`
function Read-Installations {
  @{ DisplayName=$env:ATG_APP; DisplayIcon=$env:ATG_FIRST; InstallLocation='' }
  $other = @{ DisplayName=$env:ATG_APP; DisplayIcon=''; InstallLocation='' }
  $other[$env:ATG_FIELD] = $env:ATG_OTHER
  $other
}

# A provider can report access denied as a non-terminating error. Respect the caller's
# ErrorAction so dropping such errors loses a real installation in the negative cases.
function Get-ChildItem {
  [CmdletBinding()]
  param([string]$LiteralPath, [string]$Filter, [switch]$File, [switch]$Force)
  if ($env:ATG_FIELD -eq 'InstallLocation' -and $env:ATG_DENIED -eq $LiteralPath) {
    [IO.File]::WriteAllText($env:ATG_OBSERVED, $LiteralPath)
    Write-Error -Exception ([UnauthorizedAccessException]::new()) -Category PermissionDenied -TargetObject $LiteralPath
    return
  }
  Microsoft.PowerShell.Management\Get-ChildItem @PSBoundParameters
}
function Get-Item {
  [CmdletBinding()]
  param([string]$LiteralPath, [switch]$Force)
  if ($env:ATG_FIELD -eq 'DisplayIcon' -and $env:ATG_DENIED -eq $LiteralPath) {
    [IO.File]::WriteAllText($env:ATG_OBSERVED, $LiteralPath)
    Write-Error -Exception ([UnauthorizedAccessException]::new()) -Category PermissionDenied -TargetObject $LiteralPath
    return
  }
  Microsoft.PowerShell.Management\Get-Item @PSBoundParameters
}
`,
}));

type Field = 'InstallLocation' | 'DisplayIcon';
function installations(field: Field, state: 'readable' | 'denied' | 'missing') {
  const directory = mkdtempSync(join(tmpdir(), 'atg-discovery-'));
  fixture.directory = directory;
  const first = join(directory, 'A', app + '.exe');
  const other = join(directory, 'B', app + '.exe');
  const observed = join(directory, 'denied.txt');
  mkdirSync(join(directory, 'A'));
  if (state !== 'missing' || field === 'DisplayIcon') mkdirSync(join(directory, 'B'));
  const binary = join(process.env.SystemRoot!, 'System32', 'where.exe');
  copyFileSync(binary, first);
  if (state !== 'missing') copyFileSync(binary, other);
  const target = field === 'InstallLocation' ? join(directory, 'B') : other;
  fixture.variables = {
    ATG_APP: app, ATG_FIRST: first, ATG_OTHER: target, ATG_FIELD: field,
    ATG_DENIED: state === 'denied' ? target : 'none', ATG_OBSERVED: observed,
  };
  return { first, other, observed };
}

function idle(path: string) {
  return { name: expect.any(String), appPath: realpathSync(path), running: false, ports: [] };
}

describe.runIf(process.platform === 'win32')('UC-01 same-name registered installations', () => {
  afterEach(() => {
    if (fixture.directory) rmSync(fixture.directory, { recursive: true, force: true });
    fixture.directory = '';
    fixture.variables = {};
  });

  describe.each<Field>(['InstallLocation', 'DisplayIcon'])('%s', field => {
    it('reports both idle paths when the second registration is readable', async () => {
      const { first, other } = installations(field, 'readable');
      const result = await discoverWindowsApps(root, app);
      expect(result.matches).toHaveLength(2);
      expect(result).toEqual({
        matches: expect.arrayContaining([idle(first), idle(other)]), truncated: false,
      });
    }, 20_000);

    it('reports uncertainty when access to the second installation is denied', async () => {
      const { observed } = installations(field, 'denied');
      await expect(discoverWindowsApps(root, app))
        .rejects.toThrow(/(?:无法|不能|未能)(?:核实|确认|确定|访问)|不完整|信息不全|拒绝访问|访问(?:受限|被拒绝)|权限|incomplete|cannot (?:verify|confirm|determine)|access (?:is )?denied|permission denied/i);
      expect(existsSync(observed)).toBe(true);
    }, 20_000);

    it('returns just the surviving installation for a stale registration', async () => {
      const { first } = installations(field, 'missing');
      await expect(discoverWindowsApps(root, app)).resolves.toEqual({
        matches: [idle(first)], truncated: false,
      });
    }, 20_000);
  });
});
