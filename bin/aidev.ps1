<#
  AI DevTools (aidev) — Invocador ligero de un solo proceso Node para PowerShell (Windows).
  Resuelve src/cli.ts independientemente del directorio actual y propaga stdout, stderr y codigo de salida.
  Ejemplo:
    .\bin\aidev.ps1 doctor --fast --compact
    .\bin\aidev.ps1 git summary --project C:\ruta\al\repo --json --compact
#>
$ErrorActionPreference = 'Stop'
$entry = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\src\cli.ts'))

& node --experimental-strip-types --disable-warning=ExperimentalWarning $entry @args
exit $LASTEXITCODE
