<#
  AI DevTools (aidev) — Invocador ligero de un solo proceso para PowerShell (Windows).
  Ejemplo:
    .\bin\aidev.ps1 doctor --compact
    .\bin\aidev.ps1 git summary --project C:\ruta\al\repo --json --compact
#>
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$entry = Join-Path $root 'src\cli.ts'

& node --experimental-strip-types --disable-warning=ExperimentalWarning $entry @args
exit $LASTEXITCODE
