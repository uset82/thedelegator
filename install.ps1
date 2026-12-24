# TheDelegator Universal Installer & IDE Auto-Connector (Windows PowerShell)
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

Write-Host "===========================================================" -ForegroundColor Cyan
Write-Host "  Installing TheDelegator" -ForegroundColor Cyan
Write-Host "===========================================================" -ForegroundColor Cyan
Write-Host ""

# Check Prerequisites
foreach ($cmd in @("git", "node", "npm")) {
    if (-not (Get-Command $cmd -ErrorAction SilentlyContinue)) {
        throw "TheDelegator requires '$cmd' on PATH. Please install it before running this installer."
    }
}

$nodeMajor = [int](& node -p "process.versions.node.split('.')[0]")
if ($LASTEXITCODE -ne 0 -or $nodeMajor -lt 18) {
    throw "TheDelegator requires Node.js 18 or newer; found Node.js $nodeMajor."
}

# Determine installation directory
$installDir = if ($env:THEDELEGATOR_DIR) { $env:THEDELEGATOR_DIR } else { Join-Path $HOME ".thedelegator" }

if (Test-Path $installDir) {
    Write-Host "[1/3] Updating existing TheDelegator repository in $installDir..." -ForegroundColor Yellow
    Push-Location $installDir
    try {
        & git pull --rebase
    } catch {
        Write-Warning "Could not git pull, continuing with local version..."
    }
} else {
    Write-Host "[1/3] Cloning TheDelegator to $installDir..." -ForegroundColor Yellow
    & git clone https://github.com/uset82/thedelegator.git $installDir
    Push-Location $installDir
}

# Build and Link CLI
Write-Host "[2/3] Linking TheDelegator CLI globally..." -ForegroundColor Yellow
& npm install --no-fund --no-audit
& npm link

# Register MCP Server for Cursor and Claude
Write-Host "[3/3] Registering MCP Server across IDEs..." -ForegroundColor Yellow

# 1. Cursor MCP Registration (~/.cursor/mcp.json)
$cursorMcpPath = Join-Path $HOME ".cursor\mcp.json"
if (-not (Test-Path (Split-Path $cursorMcpPath))) {
    New-Item -ItemType Directory -Force -Path (Split-Path $cursorMcpPath) | Out-Null
}
$mcpConfig = if (Test-Path $cursorMcpPath) {
    Get-Content $cursorMcpPath -Raw | ConvertFrom-Json
} else {
    [PSCustomObject]@{ mcpServers = [PSCustomObject]@{} }
}
if (-not $mcpConfig.mcpServers) {
    $mcpConfig | Add-Member -MemberType NoteProperty -Name "mcpServers" -Value ([PSCustomObject]@{})
}
$mcpConfig.mcpServers | Add-Member -MemberType NoteProperty -Name "thedelegator" -Value ([PSCustomObject]@{
    command = "node"
    args = @((Join-Path $installDir "bin\delegator.mjs"), "mcp")
}) -Force
$mcpConfig | ConvertTo-Json -Depth 10 | Set-Content $cursorMcpPath
Write-Host "  Cursor MCP server registered at $cursorMcpPath" -ForegroundColor Green

# 2. Claude Code keeps its servers in its own settings, so its own command adds it.
$delegator = Join-Path $installDir "bin\delegator.mjs"
if (Get-Command claude -ErrorAction SilentlyContinue) {
    $ErrorActionPreference = "Continue"   # "not found" from remove is fine
    & claude mcp remove --scope user thedelegator 2>&1 | Out-Null
    & claude mcp add --scope user thedelegator -- node $delegator mcp | Out-Null
    $added = $LASTEXITCODE -eq 0
    $ErrorActionPreference = "Stop"
    if ($added) {
        Write-Host "  Claude Code MCP server registered. See it with: claude mcp list" -ForegroundColor Green
    } else {
        Write-Warning "Claude Code refused. Run: claude mcp add --scope user thedelegator -- node `"$delegator`" mcp"
    }
} else {
    Write-Host "  - Claude Code is not on PATH. Once it is: claude mcp add --scope user thedelegator -- node `"$delegator`" mcp"
}

Write-Host ""
Write-Host "===========================================================" -ForegroundColor Green
Write-Host "  TheDelegator is installed." -ForegroundColor Green
Write-Host "===========================================================" -ForegroundColor Green
Write-Host ""
Write-Host "In your project's folder:"
Write-Host "    delegator open            your team chat, in the browser" -ForegroundColor Cyan
Write-Host "    delegator install-hooks   connect your IDEs, so they listen" -ForegroundColor Cyan
Write-Host ""
