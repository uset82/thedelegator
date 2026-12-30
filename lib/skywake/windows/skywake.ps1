# SkyWake 2.0 Windows helper (PowerShell 5.1 loop around skywake.cs).
# Adaptive sources: opensky/controls/windows-helper.cs (MIT), cua-driver/windows/* (MIT),
# nimwing/overlay.py (MIT), localdive (Apache-2.0).
$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$csPath = Join-Path $scriptDir 'skywake.cs'
try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  $refs = @('System.dll','System.Core.dll','System.Drawing.dll','System.Windows.Forms.dll','UIAutomationClient','UIAutomationTypes','WindowsBase')
  $source = [System.IO.File]::ReadAllText($csPath, [System.Text.Encoding]::UTF8)
  Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -ErrorAction Stop
} catch {
  [Console]::Error.WriteLine("skywake helper compile failed: " + $_.Exception.Message)
  exit 2
}
$helper = $null
try {
  $helper = New-Object SkyWake.Helper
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
