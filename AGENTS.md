# AGENTS.md — AI DevTools (`aidev`)

Guia breve y compartida para agentes IA (Claude Code, Gemini Antigravity, OpenAI Codex y otros con terminal).

## Que es AI DevTools

CLI universal, ligera, sin dependencias externas de ejecucion y **estrictamente de solo lectura** respecto a los proyectos inspeccionados. Reemplaza scripts temporales repetitivos y devuelve salidas acotadas y compactas para ahorrar tokens y memoria.

## Comandos disponibles (Fase 1 MVP)

| Comando | Cuando utilizarlo | Forma compacta recomendada para IA |
|---|---|---|
| `aidev doctor` | Al iniciar sesion o diagnosticar entorno (SO, Node, Git, gestores, herramientas auxiliares, RAM). Usa `--fast` para verificacion instantanea en `PATH` sin ejecutar binarios. | `aidev doctor --fast --compact` o `aidev doctor --json --compact` |
| `aidev memory` | **Antes** de compilaciones, suites de integracion o Playwright en equipos de 16 GB. | `aidev memory --compact --fail-on-critical` |
| `aidev processes` | Para detectar procesos pesados o duplicados (sin cerrar nada ni exponer argumentos sensibles). | `aidev processes --compact --limit 10` |
| `aidev git summary` | Para conocer rama, commit, cambios, conflictos, modulos y worktrees **sin hacer fetch**. | `aidev git summary --project <ruta> --compact` |
| `aidev git diff` | Para preparar diffs acotados, sin binarios/secretos y con resumen por modulo antes de revisar codigo. | `aidev git diff --project <ruta> --compact --max-bytes 12288` |
| `aidev reports summary` | Para resumir fallos, reintentos y reportes incompletos de Vitest/Playwright/JSONL **sin leer logs completos ni ejecutar pruebas**. | `aidev reports summary --project <ruta> --dir <carpeta> --compact --limit 15` |

## Reglas para optimizar tokens y evitar scripts temporales

1. **No improvises scripts PowerShell/Node/Python** para revisar RAM, `tasklist`, `git status`, `git diff` o parsear JSON de Vitest/Playwright cuando un comando `aidev` ya lo resuelve.
2. **Pide `--compact` por defecto** (texto minimo) o `--json --compact` si necesitas parseo estructurado.
3. **Usa `--stat-only` primero** en `aidev git diff` cuando el cambio sea grande, y luego filtra con `--files` o `--path`.
4. **No pases `--include-untracked`** salvo que necesites revisar explicitamente archivos nuevos; `aidev` seguira bloqueando archivos sensibles, binarios y symlinks fuera del proyecto.
5. **No leas archivos de reporte crudos** (`*.json`, `*.jsonl`) completos antes de resumirlos con `aidev reports summary`.

## Como interpretar los codigos de salida

| Codigo | Significado | Accion esperada del agente |
|---:|---|---|
| `0` | Exito (`ok` o `warn` informativo). | Continuar normalmente; revisar `warnings` si existen. |
| `1` | Error operativo (no es repo Git, no existen reportes en las rutas indicadas). | Corregir ruta o reportar ausencia de artefacto. |
| `2` | Argumentos CLI invalidos o `aidev.config.json` invalido/con campos ejecutables prohibidos. | Corregir flags o configuracion usando `--help`. |
| `3` | Bloqueo de seguridad o recurso (ruta fuera del proyecto, symlink de escape, archivo sensible, o RAM critica con `--fail-on-critical`). | Detener la operacion pesada o respetar el limite de seguridad; nunca intentar evadirlo. |

## Convencion de canales y verificacion local

- `stdout`: exclusivamente datos (texto estructurado o JSON valido).
- `stderr`: exclusivamente diagnosticos, advertencias en modo humano o errores.
- Las estimaciones de tokens (`approxTokens`) son siempre **aproximadas** (`utf8_bytes_div_4_approx`).
- Verificacion estatica y pruebas (solo al desarrollar `ai-devtools`, nunca al invocar `aidev`): `npm run typecheck`, `npm test` y `npm run verify`.
