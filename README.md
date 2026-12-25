# AI DevTools (`aidev`)

CLI universal, ligera, sin dependencias externas de ejecucion y **estrictamente de solo lectura** para optimizar el trabajo de agentes IA (**Claude Code**, **Gemini Antigravity**, **OpenAI Codex** y cualquier agente con terminal) y desarrolladores humanos.

> **Fase 1 (MVP):** Nucleo universal independiente en TypeScript + Node.js 22 (bibliotecas estandar). Sin servidor residente, sin base de datos propia, sin MCP y sin logica especifica de negocio.

---

## Requisitos

- **Node.js >= 22.6.0** (verificado en **Node.js v22.14.0** con `--experimental-strip-types`).
- **Git** (para `git summary` y `git diff`).
- **Cero dependencias externas de ejecucion** (`dependencies: {}`). El CLI corre directamente sin `node_modules`; `typescript` y `@types/node` existen unicamente como `devDependencies` para comprobacion estatica (`npm run typecheck`).

---

## Uso rapido desde PowerShell (Windows)

Sin instalacion global ni cambios en el `PATH`:

```powershell
# Desde la carpeta ai-devtools:
.\bin\aidev.ps1 --help
.\bin\aidev.ps1 doctor --compact
.\bin\aidev.ps1 memory --compact --fail-on-critical
.\bin\aidev.ps1 processes --compact --limit 10
.\bin\aidev.ps1 git summary --project C:\ruta\a\tu\repo --compact
.\bin\aidev.ps1 git diff --project C:\ruta\a\tu\repo --stat-only --compact
.\bin\aidev.ps1 reports summary --project C:\ruta\a\tu\repo --dir reports --compact --limit 15

# O con JSON compacto de una linea para agentes IA:
.\bin\aidev.ps1 git summary --project C:\ruta\a\tu\repo --json --compact
```

Tambien puedes invocar directamente con Node.js 22 (multiplataforma):

```bash
node --experimental-strip-types --disable-warning=ExperimentalWarning src/cli.ts doctor --compact
# o usando el wrapper multiplataforma:
node bin/aidev.mjs doctor --compact
```

---

## Comandos del MVP (Fase 1)

| Comando | Que hace | Opciones clave |
|---|---|---|
| `aidev doctor` | Diagnostica SO, Node, RAM, Git, gestores (`pnpm`/`npm`/`yarn`), herramientas auxiliares (`rg`, `fd`, `jq`, `gh`, `docker`, `pwsh`, `python`, `go`) y estado del proyecto. Soporta `--fast` (`0` procesos externos). | `--fast`, `--project`, `--config`, `--json`, `--compact` |
| `aidev memory` | Reporta RAM total, usada, libre y porcentaje contra umbrales configurables. | `--warn-pct`, `--critical-pct`, `--min-free-mb`, `--fail-on-critical` |
| `aidev processes` | Agrupa procesos de desarrollo relevantes, suma RAM por grupo y detecta posibles duplicados sin cerrar procesos ni mostrar argumentos sensibles. | `--all`, `--limit` |
| `aidev git summary` | Resume rama, commit, cambios (`staged`, `modified`, `untracked`), conflictos, diferencia local con upstream (sin `fetch`), modulos y worktrees. | `--project`, `--limit` |
| `aidev git diff` | Prepara diffs acotados para revision IA con resumen por modulo, exclusion automatica de archivos sensibles/binarios, redaccion de secretos y reporte explicito de lo omitido. | `--mode`, `--commit`, `--range`, `--files`, `--path`, `--stat-only`, `--include-untracked`, `--limit`, `--max-bytes` |
| `aidev reports summary` | Lee reportes existentes de Vitest JSON, Playwright JSON y JSONL (streaming incremental) sin ejecutar pruebas; detecta reintentos, fallos y reportes incompletos. | `--file`, `--dir`, `--limit`, `--max-bytes` |

---

## Configuracion multiproyecto (`aidev.config.json`)

El adaptador por proyecto es estrictamente declarativo (sin comandos ejecutables). Consulta los ejemplos incluidos en `examples/`:

- [examples/generic-ts.aidev.config.json](examples/generic-ts.aidev.config.json)
- [examples/open-factura.aidev.config.json](examples/open-factura.aidev.config.json)
- [examples/nexus-sdk.aidev.config.json](examples/nexus-sdk.aidev.config.json)

---

## Pruebas unitarias y benchmarks locales

Todas las pruebas usan repositorios y reportes sinteticos temporales en el directorio temporal del sistema operativo (nunca tocan otros proyectos ni ejecutan pruebas de terceros):

```powershell
# Comprobacion estatica de tipos (sin emitir JS):
npm run typecheck

# Ejecutar suite unitaria secuencial y ligera:
npm test

# Verificacion completa (typecheck + suite secuencial):
npm run verify

# Ejecutar benchmark sintetico ligero (se detiene automaticamente si RAM libre < 1200 MB):
npm run benchmark
```

---

## Documentacion tecnica

- [AGENTS.md](AGENTS.md) — Instrucciones compartidas breves para agentes IA.
- [docs/CLI_CONTRACT.md](docs/CLI_CONTRACT.md) — Contrato formal de salidas, flags, codigos de salida, redaccion y streaming.
- [docs/MULTI_AI_INTEGRATION.md](docs/MULTI_AI_INTEGRATION.md) — Guia minima de integracion futura con Claude Code, Antigravity y Codex.
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md) — Mediciones reales de rendimiento, tamano de salida y ejemplos reales de salida compacta.

---

## Limitaciones actuales y mejoras futuras

### Limitaciones conocidas (Fase 1)
1. **Arranque en Node.js 22 con `--experimental-strip-types`:** cada invocacion paga ~80–150 ms de arranque de Node en Windows (aceptable para llamadas bajo demanda, pero mas lento que un binario nativo en bucles muy frecuentes).
2. **`aidev doctor` hace sondeos de subprocesos:** en Windows con antivirus activo, consultar ~12 herramientas en frio puede tomar varios segundos la primera vez.
3. **`aidev processes` omite deliberadamente `CommandLine`:** por diseno de seguridad, no distingue dos procesos `node` por su script especifico (p. ej. backend vs. Vite), solo agrupa por nombre ejecutable, PID y RAM.
4. **Estimaciones de tokens aproximadas:** `utf8_bytes_div_4_approx` es una heuristica conservadora y no sustituye al tokenizador exacto de cada modelo.
5. **Solo lectura:** no repara problemas, no mata procesos huerfanos y no ejecuta suites de pruebas en esta fase.

### Posibles mejoras futuras (sujetas a aprobacion)
- Fase 2 (lectura/analisis): `aidev logs errors` (streaming + deduplicacion de stacktraces), `aidev tests affected` (delegando a `vitest --changed` + mapa declarativo), `aidev project inspect`.
- Fase 2 (orquestacion opt-in con `--dry-run`): `aidev tests run` envolviendo arneses existentes con guardia de RAM.
- Cache local efimero opcional de resultados de `doctor` con TTL corto si se requiere respuesta sub-100ms repetida.
- Evaluacion posterior de compilar a JS puro (`dist/`) o binario si se distribuye a entornos sin Node 22.
