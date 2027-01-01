# SkyWake 2.0 Windows helper (PowerShell 5.1 loop around skywake.cs).
# Adaptive sources: opensky/controls/windows-helper.cs (MIT), cua-driver/windows/* (MIT),
# nimwing/overlay.py (MIT), localdive (Apache-2.0).
param([Parameter(Position = 0)][string]$CacheDir = '', [switch]$Embedded, [string]$Document = '')

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$csPath = Join-Path $scriptDir 'skywake.cs'
$embPath = Join-Path $scriptDir 'embedded.cs'
$sourcePath = if ($Embedded) { $embPath } else { $csPath }
$typeName = if ($Embedded) { 'SkyWake.Embedded' } else { 'SkyWake.Helper' }
$document = $Document
$loaded = $false
try {
  Add-Type -AssemblyName Accessibility
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $refs = @('System.dll','System.Core.dll','System.Drawing.dll','System.Windows.Forms.dll','Accessibility','UIAutomationClient','UIAutomationTypes','WindowsBase')
  $source = [System.IO.File]::ReadAllText($sourcePath, [System.Text.Encoding]::UTF8)
  if ([string]::IsNullOrWhiteSpace($CacheDir)) {
    $CacheDir = Join-Path ([System.IO.Path]::GetTempPath()) 'thedelegator-skywake'
  }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $material = $source + "`n--refs--`n" + ($refs -join '|') + "`n--net--`n" + [System.Environment]::Version.ToString()
    $hash = [BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($material))).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
  try {
    $dll = Join-Path $CacheDir ($hash + '.dll')
    $dirOk = $false
    try {
      [void][System.IO.Directory]::CreateDirectory($CacheDir)
      $dirOk = [System.IO.Directory]::Exists($CacheDir)
    } catch {
      $dirOk = $false
    }
    if ($dirOk) {
      try {
        $cutoff = [DateTime]::UtcNow.AddDays(-14)
        foreach ($f in [System.IO.Directory]::GetFiles($CacheDir)) {
          try {
            if ([System.IO.File]::GetLastWriteTimeUtc($f) -lt $cutoff) {
              [System.IO.File]::Delete($f)
            }
          } catch {}
        }
      } catch {}
      if ([System.IO.File]::Exists($dll)) {
        try {
          if ((New-Object System.IO.FileInfo($dll)).Length -gt 0) {
            Add-Type -Path $dll -ErrorAction Stop
            if ($null -ne ("$typeName" -as [type])) { $loaded = $true }
            else { throw 'SkyWake type missing' }
          } else {
            throw 'empty cache file'
          }
        } catch {
          $loaded = $false
          for ($i = 0; $i -lt 6; $i++) {
            try { if ([System.IO.File]::Exists($dll)) { [System.IO.File]::Delete($dll) } } catch {}
            if (-not [System.IO.File]::Exists($dll)) { break }
            Start-Sleep -Milliseconds 50
          }
        }
      }
      if (-not $loaded) {
        $tmp = Join-Path $CacheDir ($hash + '.' + $PID + '.' + [Guid]::NewGuid().ToString('N') + '.dll')
        try {
          Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -OutputAssembly $tmp -OutputType Library -ErrorAction Stop
        } catch {
          try { if ([System.IO.File]::Exists($tmp)) { [System.IO.File]::Delete($tmp) } } catch {}
          throw
        }
        try {
          if ([System.IO.File]::Exists($dll)) { throw 'exists' }
          [System.IO.File]::Move($tmp, $dll)
        } catch {
          try { if ([System.IO.File]::Exists($tmp)) { [System.IO.File]::Delete($tmp) } } catch {}
        }
        if ([System.IO.File]::Exists($dll)) {
          try {
            Add-Type -Path $dll -ErrorAction Stop
            if ($null -ne ("$typeName" -as [type])) { $loaded = $true }
          } catch {
            $loaded = $false
            try { [System.IO.File]::Delete($dll) } catch {}
          }
        }
      }
    }
  } catch {
    $loaded = $false
  }
  if (-not $loaded) {
    Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -ErrorAction Stop
  }
} catch {
  [Console]::Error.WriteLine("skywake helper compile failed: " + $_.Exception.Message)
  exit 2
}
$helper = $null
try {
  if ($Embedded) {
    $hwnd = [IntPtr]::Zero
    if ([string]::IsNullOrWhiteSpace($document) -eq $false) { try { $hwnd = [IntPtr]::Parse($document) } catch {} }
    $helper = New-Object $typeName $hwnd ""
  } else {
    $helper = New-Object $typeName
  }
  $reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding($false)))
  $writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), [System.Text.Encoding]::ASCII)
  $writer.AutoFlush = $true
  while ($true) {
    $line = $reader.ReadLine()
    if ($null -eq $line) { break }
    $answer = $helper.Handle($line)
    if ($null -ne $answer) { $writer.WriteLine($answer); $writer.Flush() }
  }
} catch {
  [Console]::Error.WriteLine("skywake helper stopped: " + $_.Exception.Message)
} finally {
  if ($null -ne $helper) {
    try { $helper.Dispose() } catch {}
  }
}
