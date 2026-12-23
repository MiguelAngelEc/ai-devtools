# Integracion Futura con Multiples Agentes IA

> **Estado actual:** Guia de referencia unicamente. **No se ha modificado ninguna configuracion de Open Factura, Nexus, Claude Code, Antigravity ni Codex.**

Cuando el propietario apruebe integrar AI DevTools en un proyecto concreto, la adopcion no requiere MCP residente ni cambios invasivos: basta exponer la ruta local de `aidev` y añadir 6–8 lineas en el `AGENTS.md` compartido del proyecto.

---

## 1. Integracion comun (Claude Code, Gemini Antigravity y OpenAI Codex)

1. Copiar una plantilla de `examples/*.aidev.config.json` a la raiz del proyecto destino como `aidev.config.json` y ajustar `relevantDirs`, `excludedDirs`, `moduleGroups` y `reports`.
2. Añadir un bloque breve en el `AGENTS.md` raiz del proyecto destino:

```markdown
## Herramienta de diagnostico compacto (`aidev`)
Antes de escribir scripts ad-hoc de shell para revisar memoria, procesos, estado Git, diffs o reportes Vitest/Playwright, usa `aidev` en modo compacto:
- Entorno y RAM: `aidev doctor --compact` | `aidev memory --compact --fail-on-critical`
- Procesos: `aidev processes --compact --limit 10`
- Git sin red: `aidev git summary --compact` | `aidev git diff --compact --max-bytes 12288`
- Reportes: `aidev reports summary --compact --limit 15`
```

---

## 2. Notas minimas por herramienta (cuando se apruebe)

### Claude Code
- **Sin MCP adicional:** Claude Code ya dispone de `Bash`/`PowerShell`. Invocar `aidev` por CLI consume **0 tokens de definicion de herramientas MCP** y **0 MB de RAM residente**.
- **Perfiles (`scripts/claude.ps1`):** Para permitir su uso sin friccion en el perfil `revision` (solo lectura), basta autorizar la invocacion de `node --experimental-strip-types ... ai-devtools/src/cli.ts ...` en permisos de lectura.
- **Para los 5 revisores:** El agente principal puede preparar el diff seguro con `aidev git diff --mode all --max-bytes 24576` antes de delegar la revision, garantizando redaccion de secretos y exclusion automatica de `.env`/binarios.

### Gemini Antigravity
- Antigravity lee `AGENTS.md` de forma nativa. Con el bloque de 6 lineas en `AGENTS.md`, descubre los comandos inmediatamente sin instalar skills pesadas adicionales.
- Compatible con ejecucion directa en PowerShell (`.\bin\aidev.ps1 ... --project <ruta> --compact`).

### OpenAI Codex
- Codex tambien lee `AGENTS.md` nativamente y respeta `aidev.config.json` al pasar `--project`.
- En Windows con sandbox, `aidev` usa exclusivamente `node:os`, `node:fs`, `git` y `tasklist.exe` en modo lectura, evitando llamadas que requieran privilegios elevados.

---

## 3. Forma de invocacion recomendada sin instalacion global

Desde PowerShell en cualquier carpeta (sin `npm install -g` ni cambios en PATH):

```powershell
& "$env:USERPROFILE\Desktop\Proyectos\ai-devtools\bin\aidev.ps1" memory --compact
& "$env:USERPROFILE\Desktop\Proyectos\ai-devtools\bin\aidev.ps1" git summary --project . --compact
```
