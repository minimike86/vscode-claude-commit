#!/usr/bin/env pwsh
# Build, package, and install the Claude Commit extension into VS Code.
# Usage: pwsh scripts/install.ps1  (or `npm run install:ext`)

$ErrorActionPreference = 'Stop'
Set-Location (Split-Path -Parent $PSScriptRoot)

if (-not (Get-Command code -ErrorAction SilentlyContinue)) {
    throw "VS Code CLI ('code') not found on PATH. Open VS Code and run 'Shell Command: Install code command in PATH'."
}

if (-not (Test-Path node_modules)) {
    Write-Host "==> Installing npm dependencies"
    npm install
}

Write-Host "==> Compiling TypeScript"
npm run compile

Write-Host "==> Packaging .vsix"
if (-not (Test-Path dist)) { New-Item -ItemType Directory dist | Out-Null }
$pkg = Get-Content package.json | ConvertFrom-Json
$vsixPath = Join-Path 'dist' "$($pkg.name)-$($pkg.version).vsix"
npx --yes @vscode/vsce package --allow-missing-repository --out $vsixPath

$vsix = Get-Item $vsixPath -ErrorAction SilentlyContinue
if (-not $vsix) { throw "No .vsix produced at $vsixPath." }

Write-Host "==> Installing $($vsix.Name) into VS Code"
code --install-extension $vsix.FullName --force

Write-Host "==> Done. Reload VS Code (Ctrl+Shift+P -> 'Reload Window') to pick up the new build."
