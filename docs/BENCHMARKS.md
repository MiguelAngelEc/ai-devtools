# Resultados de Rendimiento y Ejemplos Reales de Salida Compacta

> **Medicion real ejecutada el 23 de diciembre de 2026 (`benchmarks/run-benchmarks.ts`)** sobre repositorios y reportes sinteticos temporales en el equipo local (Windows 11 `win32/x64`, 15,65 GB RAM totales, Node.js `v22.14.0`, ejecucion secuencial).
> **Sin porcentajes inventados:** todas las cifras provienen directamente de la ejecucion medida. Las estimaciones de tokens usan explicitamente el metodo aproximado `ceil(bytes_utf8 / 4)`.

---

## 1. Condiciones de medicion

| Parametro | Valor medido |
|---|---|
| Fecha UTC | `2026-12-23T17:55:34.694Z` |
| Plataforma | `win32/x64` |
| Node.js | `v22.14.0` (`--experimental-strip-types --disable-warning=ExperimentalWarning`) |
| RAM total | `16.024 MB` (15,65 GB) |
| RAM libre antes / despues | `4.400 MB` -> `4.402 MB` (sin procesos residentes ni fugas) |
| RSS medido del proceso Node orquestador | `56,4 – 56,6 MB` *(pico RSS por subproceso hijo no medido por separado; se libera al terminar cada comando)* |
| Arranque minimo (`aidev --version`, mediana de 3 corridas) | **`384,1 ms`** (bajo carga concurrente de otros agentes en el equipo) |

---

## 2. Tabla de tiempos y reduccion de tamano (normal vs. compacto vs. linea base cruda)

| Comando | Corridas | Mediana (ms) | Min / Max (ms) | Salida JSON normal (bytes / ~tok) | Salida `--compact` (bytes / ~tok) | Linea base equivalente (bytes / ~tok) | Reduccion `--compact` vs. JSON normal | Reduccion `--compact` vs. linea base |
|---|---:|---:|---|---:|---:|---:|---:|---:|
| **`doctor`** | 2 | **10.287,8** | 10.032,7 / 10.542,9 | 2.949 B (~738) | **255 B (~64)** | — | **-91,4%** | — |
| **`memory`** | 3 | **622,3** | 534,3 / 800,6 | 891 B (~223) | **62 B (~16)** | — | **-93,0%** | — |
| **`processes`** | 3 | **3.500,7** | 2.645,7 / 5.015,2 | 5.122 B (~1.281) | **351 B (~88)** | `tasklist.exe /FO CSV /NH`: **14.462 B (~3.616)** | **-93,1%** | **-97,6%** |
| **`git summary`** | 3 | **638,4** | 626,6 / 673,7 | 1.847 B (~462) | **145 B (~37)** | `git status + worktree list`: **746 B (~187)** | **-92,1%** | **-80,6%** |
| **`git diff` (`--stat-only`)** | 3 | **1.007,6** | 971,5 / 1.060,9 | 12.660 B (~3.165)* | **248 B (~62)** | `git diff` crudo (incluye `.env` sin redactar): **8.887 B (~2.222)** | **-98,0%** | **-97,2%** |
| **`reports summary`** | 3 | **543,0** | 498,2 / 572,8 | 2.727 B (~682) | **532 B (~133)** | Lectura directa `playwright.json` + `suites.jsonl`: **24.050 B (~6.013)** | **-80,5%** | **-97,8%** |

*\*Nota sobre `git diff` JSON normal (12.660 B): incluye el cuerpo completo del diff redactado mas metadatos por archivo/modulo, excluyendo `.env`; la linea base `git diff` crudo (8.887 B) incluia `.env` sin redaccion ni resumen estructurado.*

### Observaciones tecnicas honestas sobre los tiempos medidos
1. **`doctor` (~10,3 s):** Es el comando mas lento porque sondea 12 herramientas en Windows (`where.exe` + ejecucion de `--version`, incluyendo shims `.cmd` para `pnpm`/`npm` bajo Windows Defender). Es un comando esporadico de inicio de sesion, no de bucle cerrado; como mejora futura se puede incorporar un modo `--fast` que omita herramientas auxiliares opcionales.
2. **`processes` (~3,5 s):** `tasklist.exe /FO CSV /NH` consulta los ~290 procesos del sistema operativo de forma segura sin exponer `CommandLine`.
3. **`memory`, `git summary`, `reports summary` (543 – 638 ms):** Incluyen ~384 ms de arranque de Node 22 con `--experimental-strip-types` en Windows; el trabajo util interno toma ~160 – 250 ms.
4. **Mayor impacto en tokens para agentes IA:** `reports summary` (-97,8% sobre reportes Playwright+JSONL), `processes` (-97,6% sobre `tasklist` crudo) y `git diff --stat-only --compact` (-97,2% antes de solicitar archivos puntuales).

---

## 3. Ejemplos reales de salidas compactas

### `aidev doctor --compact`
```text
DOCTOR status=healthy os=win32/x64 node=v22.14.0 git=ok
MEM free=4.3/15.65GB (72.5% used, ok)
PM [pnpm:10.25.0,npm:10.9.2] AUX_OK [jq,gh,docker,pwsh,python,go] AUX_MISSING [rg,fd]
PROJECT name=ai-devtools git=false pkg=true cfg=false agents=false
```

### `aidev memory --compact`
```text
MEM status=ok used=11.57/15.65GB (73.9%) free=4.08GB (4180MB)
```

### `aidev processes --compact --limit 8`
```text
PROCS scope=dev count=39 total=5164MB
GROUPS vmmemx1:2121.5MB, chromex13:1205MB, Dockerx7:438.7MB, claudex2:383.7MB, nodex4:301.1MB, pwshx3:237.5MB, com.docker.backendx2:204.7MB, codexx2:141MB
DUPS chromex13(1205MB), Dockerx7(438.7MB), claudex2(383.7MB), nodex4(301.1MB), codexx2(141MB)
```

### `aidev git summary --compact` (repositorio sintetico)
```text
GIT branch=main head=38b9b13 remote=[sin-upstream] wt=1
CHANGES staged=0 modified=2 untracked=1 conflicts=0 modules=[(root):1,src:1,reports:1]
```

### `aidev git diff --compact --max-bytes 1024` (repositorio sintetico con `.env` y clave ficticia)
```text
DIFF mode=unstaged files=1/2 (+3/-2) bytes=230 ~tok=58 (utf8_bytes_div_4_approx)
MODULES src(1f +2/-1), (root)(1f +1/-1)
OMITTED (2): .env[sensitive], reports/suites.jsonl[untracked_not_included]
REDACTIONS 1
---
diff --git a/src/calc.ts b/src/calc.ts
index e7eaaad..8faeef7 100644
--- a/src/calc.ts
+++ b/src/calc.ts
@@ -1 +1,2 @@
-export const add=(a:number,b:number)=>a+b;
+// [REDACTED_TOKEN]
+export const add=(a:number,b:number)=>a+b+1;
```

### `aidev reports summary --compact` (reporte JSONL sintetico)
```text
REPORTS files=1 total=20 pass=18 fail=0 skip=1 notRun=1 retries=0 dur=1.42s incomplete=1
INCOMPLETE reports/suites.jsonl: suite_no_ejecutada:e2e-flow (memoria libre 950 MB < 1200 MB)
```
