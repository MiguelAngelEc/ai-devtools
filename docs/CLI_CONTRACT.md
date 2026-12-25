# Contrato CLI Universal — AI DevTools (`aidev`)

Version de esquema: `1.0` | Version CLI: `0.1.0`

## 1. Principios de diseno

1. **Solo lectura por construccion:** Ningun comando de Fase 1 modifica archivos de proyectos inspeccionados, indice Git, configuraciones globales, bases de datos ni procesos del sistema.
2. **Cero procesos residentes:** Cada invocacion arranca, consulta el minimo necesario, escribe salida acotada y termina liberando el 100% de la RAM.
3. **Cero red y cero telemetria:** Ningun comando realiza `git fetch`, peticiones HTTP ni envio de metricas.
4. **Argumentos estructurados y control de subprocesos:** Todos los subprocesos externos (`git`, `tasklist.exe`, `ps`, consultas de version en `doctor`) se invocan mediante `spawn` con `shell: false` y arreglos explicitos de argumentos (sin concatenacion de shell). En Windows, los shims `.cmd`/`.bat` se validan estrictamente contra metacaracteres de `cmd.exe` antes de invocarse, y cualquier subproceso que agote su tiempo limite o tope de buffer termina exclusivamente su propio arbol de procesos (`taskkill.exe /PID <pid> /T /F` en Windows; grupo de procesos en POSIX), nunca por nombre de ejecutable.
5. **Separacion estricta de canales:**
   - `stdout`: exclusivamente datos (JSON valido o salida textual del comando).
   - `stderr`: exclusivamente errores (`aidev [CODE]: ...` o JSON de error si `--json` esta activo) y advertencias `[warn]` en modo humano no compacto.

---

## 2. Opciones universales

| Flag | Tipo | Aplica a | Descripcion |
|---|---|---|---|
| `--help`, `-h` | Booleano | Todos | Imprime la ayuda del comando en `stdout` con codigo `0`. |
| `--json` | Booleano | Todos | Emite salida JSON estructurada en `stdout`. |
| `--compact` | Booleano | Todos | Minimiza campos y formato. Combinado con `--json` produce JSON minificado de una linea con claves compactas. |
| `--fast` | Booleano | `doctor` | Resuelve herramientas localmente mediante `PATH`/`PATHEXT` sin ejecutar binarios ni consultar versiones (`0` procesos externos). |
| `--limit <n>` | Entero `[1..1000]` | `processes`, `git summary`, `git diff`, `reports summary` | Tope de registros, archivos o fallos devueltos. |
| `--max-bytes <n>` | Entero (por comando) | `git diff` (`[256..5000000]`), `reports summary` (`[256..20000000]`), salida humana de otros comandos (`[256..5000000]`) | Tope independiente por operacion (fuente unica en `src/core/limits.ts`). Nunca trunca salidas `--json`. |
| `--project <ruta>` | Ruta | Todos | Directorio raiz del proyecto objetivo (defecto: `process.cwd()`). Validado con `realpathSync`. |
| `--config <ruta>` | Ruta | Todos | Ruta explicita a `aidev.config.json` dentro de `--project`. |

---

## 3. Codigos de salida consistentes

| Codigo | Constante | Significado |
|---:|---|---|
| `0` | `OK` | Ejecucion exitosa (incluye estados `ok` y `warn`, y resumen exitoso de reportes que contienen fallos de pruebas). |
| `1` | `RUNTIME_ERROR` | Error operativo (directorio no es repositorio Git, no se hallaron reportes, fallo al consultar herramienta externa). |
| `2` | `USAGE_OR_CONFIG_ERROR` | Flags desconocidos/invalidos, valores fuera de rango o `aidev.config.json` invalido (incluidos campos ejecutables prohibidos). |
| `3` | `SECURITY_OR_RESOURCE_BLOCK` | Ruta fuera del proyecto, symlink de escape, acceso directo a archivo sensible o estado `critical` en `memory --fail-on-critical`. |

---

## 4. Envolventes JSON estables

### 4.1 JSON completo (`--json`)

```json
{
  "schemaVersion": "1.0",
  "tool": "aidev",
  "version": "0.1.0",
  "command": "memory",
  "readOnly": true,
  "ok": true,
  "exitCode": 0,
  "projectRoot": "C:\\ruta\\al\\proyecto",
  "warnings": [],
  "data": {},
  "meta": {
    "durationMs": 4,
    "truncated": false,
    "outputBytes": 512,
    "tokenEstimate": {
      "approxTokens": 128,
      "method": "utf8_bytes_div_4_approx",
      "note": "Estimacion aproximada basada en bytes UTF-8 / 4; no es un conteo exacto de tokenizador."
    }
  }
}
```

### 4.2 JSON compacto (`--json --compact`)

Una sola linea, sin indentacion ni metadatos redundantes:

```json
{"cmd":"memory","ok":true,"code":0,"data":{"status":"ok","usedGb":11.5,"freeGb":4.15,"totalGb":15.65,"usedPct":73.5,"freeMb":4250}}
```

### 4.3 Error estructurado (`--json`, escrito en `stderr`)

```json
{"cmd":"memory","ok":false,"code":2,"error":{"code":"CLI_USAGE_ERROR","message":"..."}}
```

---

## 5. Politica de estimacion de tokens y procesamiento incremental

- **Estimacion de tokens:** Siempre se reporta como `approxTokens` junto a `method: "utf8_bytes_div_4_approx"` y nota explicita indicando que es una aproximacion por bytes UTF-8 dividida entre 4 (no sustituye al tokenizador interno de cada proveedor).
- **Streaming / lectura acotada y separacion de limites (`src/core/limits.ts`):**
  - Los reportes `.jsonl` se leen linea por linea mediante `fs.createReadStream` + `node:readline`, cortando limpiamente al alcanzar `maxReportBytes` (`[256..20000000]` via `--max-bytes`, defecto `2_097_152` en `aidev.config.json`) sin cargar el archivo completo en memoria.
  - Los archivos JSON de reportes y archivos nuevos en `git diff --include-untracked` se leen con `readFileBounded` (`fs.readSync` con buffer acotado), detectando bytes nulos para descartar binarios antes de decodificar texto.
  - Los limites de lectura/procesamiento de reportes (`<= 20 MB`) estan aislados de `git diff` (`<= 5 MB` por CLI; `<= 2 MB` en `aidev.config.json`; defecto `32_768` B / `12_288` B en `--compact`) y de la presentacion humana (`<= 5 MB`).
  - El buffer de captura de subprocesos para patches de `git diff` se acota con `min(8 MiB, max(4 MiB, maxDiffBytes + 1 MiB))`: tiene un techo defensivo de `8 MiB` (`8.388.608` bytes) y, con el limite actual de `git diff --max-bytes` (`5.000.000` bytes), un maximo efectivo de `6.048.576` bytes (`5.000.000 + 1.048.576`). Si un diff crudo excede dicho limite, la operacion se rechaza explicitamente con error operativo (sin perdida silenciosa).
  - `truncateUtf8` retrocede hasta un limite valido de punto de codigo UTF-8 para evitar caracteres de reemplazo (`U+FFFD`) o excesos de bytes con tildes, `ñ` o emojis. Los envolventes `--json` nunca se truncan a nivel de bytes.

---

## 6. Reglas de seguridad y redaccion

- **Exclusiones automaticas:** `.env`, `.env.*` (excepto `.env.example`, `.env.sample`, `.env.template`, `.env.dist`), `*.p12`, `*.pfx`, `*.pem`, `*.key`, `*.jks`, `*.kdbx`, `*.crt`, `id_rsa*`, `id_ed25519*`, `.npmrc`, `.netrc`, `secrets.*`, `credentials.*`, `config.json.backup*`, `*.sqlite*`, `*.db`, `*.dump`, carpetas `.auth/`, `certificates/`, `private_keys/`.
- **Validacion de rutas y symlinks:** Toda ruta de usuario se resuelve con `fs.realpathSync` y debe quedar estrictamente contenida dentro del `realpath` de `--project`. El recorrido recursivo de directorios omite enlaces simbolicos.
- **Redaccion y saneamiento centralizado (`sanitizeExternalText` + `redactSecrets`):**
  - Se aplica de forma centralizada a campos externos no confiables (`commit.subject`, campos de reportes Vitest/Playwright/JSONL, advertencias y errores en `stderr`), ejecutando limpieza de escapes ANSI/caracteres de control y redaccion de secretos **antes** de truncar (evitando fugas parciales en bordes de corte).
  - Cubre credenciales en URLs (`postgres://`, `https://`, etc.), `Authorization: Bearer/Basic`, `Bearer` sin distincion de mayusculas/minusculas, tokens prefijados (`sk_live_`, `sk_test_`, `sk-`, `ghp_`, `AIza`, `AKIA`, `xox*`), JWTs, claves privadas PEM y asignaciones `*SECRET*`/`*API_KEY*`/`*PASSWORD*`/`*DATABASE_URL*`, utilizando limites alfanumericos ASCII (`(?<![A-Za-z0-9])` / `(?![A-Za-z0-9])`) en las reglas prefijadas para detectar tambien marcadores precedidos o seguidos por guion bajo (`_`) u otros separadores habituales en rutas, nombres de archivo, commits, reportes y errores.
  - **Limitaciones conocidas:** la redaccion por expresiones regulares es una defensa por capas y **no garantiza la deteccion universal de cualquier secreto** (por ejemplo, claves arbitrarias sin prefijo ni etiqueta). Asimismo, el saneamiento de texto y limites de longitud **no constituyen proteccion absoluta contra prompt injection**: todo mensaje proveniente de commits o reportes debe seguir tratandose como dato externo no confiable.
- **Limites y clasificacion de reportes externos (`reports summary`):**
  - Topes de campo documentados: `suite <= 120`, `title <= 160`, `file <= 200`, `message <= 240`, `incompleteReason <= 200` caracteres, y maximo `50` incidencias en `incompleteReports` por corrida.
  - En busquedas por directorio (`--dir` o rutas de directorio en `aidev.config.json`), archivos JSON ajenos (`package.json`, `tsconfig.json`, configuraciones u objetos JSON no reconocibles como Vitest/Playwright) se contabilizan en `ignoredNonReportsCount` sin reportarse como pruebas incompletas. Si se pasa un archivo explicito con `--file`, si se emite la advertencia `unrecognized_report_format`.
- **Configuracion declarativa (`aidev.config.json`) y umbrales de memoria (`src/core/limits.ts`):** Esquema cerrado por lista blanca que rechaza con codigo `2` cualquier clave ejecutable (`command`, `commands`, `exec`, `script`, `scripts`, `shell`, `hook`, `hooks`, `run`). Los umbrales de memoria (`warnPercent` `[10..99]`, `criticalPercent` `[15..100]`, `minFreeMb` `[64..131072]` y `warnPercent <= criticalPercent`) se validan mediante el validador compartido `validateMemoryThresholds` sobre los valores efectivos resultantes tras aplicar defectos, `aidev.config.json` y flags CLI (`--warn-pct`, `--critical-pct`, `--min-free-mb`, con precedencia CLI sobre configuracion), devolviendo codigo `2` ante cualquier valor o combinacion invalida.

---

## 7. Garantias de solo lectura y comportamiento del motor Git

- **Aislamiento de indice y bloqueos opcionales:** Todas las consultas Git se centralizan en `src/core/git.ts` con `GIT_OPTIONAL_LOCKS=0` en el entorno del subproceso (sin modificar configuracion global ni el entorno padre). Para diffs contra el arbol de trabajo o el indice (`unstaged`, `staged`, `all`) se usan comandos *plumbing* (`git diff-files`, `git diff-index`) junto a `--no-ext-diff`, porque el comando *porcelain* `git diff` refresca `.git/index` incluso con `GIT_OPTIONAL_LOCKS=0`.
- **Rutas literales (`--literal-pathspecs`):** Al generar patches sobre rutas exactas previamente seleccionadas (`git diff`), `execGitReadOnly` activa la opcion global `--literal-pathspecs` para evitar que rutas con corchetes (ej. `informe[12].txt`, `routes/[id]/page.ts`) se interpreten como patrones glob e incorporen archivos no autorizados.
- **Limitaciones reales de la garantia de solo lectura:**
  - `aidev` nunca escribe archivos ni ejecuta `fetch`, `gc`, `add` ni herramientas externas de diff (`--no-ext-diff`).
  - No obstante, el sistema operativo actualiza metadatos de lectura (`atime` si el volumen lo tiene activo), y si el repositorio consultado tiene filtros `smudge`/`textconv` o `fsmonitor` configurados por el usuario en su `.gitconfig`/`.gitattributes`, Git podria ejecutar dichos filtros de lectura o consultar un daemon `fsmonitor` existente.
- **Rutas Unicode, espacios y renombres:** `git summary` usa `git status --porcelain=v2 --branch --untracked-files=all -z` y `git diff` usa `--numstat -z` y `git ls-files --others --exclude-standard -z`. Los registros delimitados por `NUL` preservan tildes, `ñ`, espacios, eliminaciones y origen/destino de renombres sin depender de `core.quotePath`. En `git summary --compact`, los repositorios limpios emiten una sola linea (`state=clean`), y los repositorios con cambios listan en orden determinista y prioritario (`CONFLICTS`, `RENAMED`, `DELETED`, `STAGED`, `UNSTAGED`, `UNTRACKED`) acotados por `--limit` (tope compacto por defecto de 15 rutas / 2048 B) con indicadores explicitos `...+N omitted` / `TRUNCATED omitted=N`; las rutas sensibles se omiten del listado reportando `SENSITIVE_PROTECTED N` (excepto conflictos, enmascarados como `[sensitive-conflict]`). En renombres de `git diff`, se validan tanto `previousPath` (origen) como `path` (destino) contra las reglas de archivos sensibles y exclusiones antes de emitir cualquier diff.
- **Comportamiento de `git diff --mode commit`:**
  - **0 commits (rama sin commit inicial):** sin `--commit`/`--range` devuelve codigo `0`, `filesChanged: 0`, `diff: ""` y advertencia explicita; con `--commit` explicito devuelve codigo `1` (`Referencia Git inexistente o invalida`).
  - **1 commit (commit raiz):** usa `git diff-tree --no-commit-id -r --root --no-ext-diff -M` de forma nativa (sin hash de arbol vacio hardcodeado).
  - **2+ commits o SHA explicito:** compara el padre y el commit mediante `git diff-tree`; si la referencia o rango no existe devuelve codigo `1` con mensaje claro.

---

## 8. Resolucion nativa de herramientas y control de subprocesos (`doctor`)

- **Resolucion sin `where.exe`:** `doctor` resuelve ejecutables mediante bibliotecas estandar de Node.js (`PATH` y `PATHEXT` en Windows, `PATH` + permiso de ejecucion en POSIX), respetando precedencia, espacios/Unicode, deduplicacion de directorios y verificando que el objetivo sea un archivo regular legible/ejecutable (nunca un directorio).
- **Bloqueo de ejecucion automatica desde el proyecto:** Se descartan entradas relativas (`.`, vacias) y rutas ubicadas dentro del directorio actual (`CWD`) o del `--project` inspeccionado.
- **Modo rapido (`--fast`):** Ejecuta unicamente resolucion local en `PATH` (`0` procesos externos, sin consultas de version ni red) y marca las herramientas encontradas como `status: "found_unverified"` (`available: true`, `version: null`).
- **Modelo de estados de herramientas (`ToolProbe.status`):**
  - `verified`: encontrada y version verificada (`available: true`).
  - `found_unverified`: encontrada localmente en modo `--fast` sin ejecutar binario (`available: true`).
  - `timeout`: encontrada en `PATH`, pero la consulta de version agoto el tiempo; **no se declara ausente** (`available: true`, emite advertencia).
  - `absent`: no encontrada en directorios seguros de `PATH` (`available: false`).
  - `exec_error`: encontrada en `PATH`, pero la consulta de version fallo con error (`available: false`, detalle saneado y redactado).
  - `disallowed_path`: candidata descartada por ubicarse en `CWD`/proyecto o por contener metacaracteres inseguros en un script `.cmd`/`.bat` (`available: false`).
- **Limitaciones tecnicas documentadas (bibliotecas estandar en Windows):**
  - Windows `CreateProcessW` no puede ejecutar archivos `.cmd`/`.bat` sin `cmd.exe`, por lo que `aidev` valida estrictamente la ruta y argumentos contra metacaracteres de `cmd.exe` (`&|<>^%"!`;$\r\n`) y rechaza rutas no seguras como `disallowed_path`.
  - La terminacion del arbol de procesos en Windows depende de `System32\taskkill.exe /PID <pid> /T /F` (con guardia de hasta `6.000 ms`, respaldo `child.kill("SIGKILL")`, ventana de asentamiento `<= 100 ms` y failsafe de cierre `1.200 ms`, por lo que el tiempo maximo teorico ante un subproceso colgado en Windows es `timeoutMs + 7.300 ms`; en operacion normal `taskkill` finaliza en decenas/cientos de ms). En un escenario extremo donde un proceso hijo desprenda procesos fuera del arbol o `taskkill.exe` sea bloqueado por politicas del sistema, Node.js estandar sin APIs nativas Win32 Job Objects no puede garantizar el cierre de procesos desacoplados.

---

## 9. Arquitectura de arranque, carga diferida y lanzadores

- **Carga diferida por comando:** `src/cli.ts` y `src/commands/index.ts` cargan cada comando mediante `import()` dinamico nativo y centralizan los textos de ayuda en `src/commands/help.ts`. `--version` carga solo 2 modulos propios (`cli.ts`, `types.ts`) y `--help` 3 modulos (`cli.ts`, `help.ts`, `types.ts`), evitando cargar comandos ajenos, parsers de reportes o motor Git cuando no se usan.
- **Lanzadores y procesos Node:**
  - `node --experimental-strip-types --disable-warning=ExperimentalWarning src/cli.ts ...`, `bin/aidev.ps1` (dentro de una sesion PowerShell) y `node --experimental-strip-types --disable-warning=ExperimentalWarning bin/aidev.mjs ...` ejecutan en **1 unico proceso Node.js** (en Node >= 22.18/23.6+ tambien `node bin/aidev.mjs` sin flags).
  - En Node 22.6..22.17 (incluido `v22.14.0`), invocar `node bin/aidev.mjs` sin `--experimental-strip-types` conserva un respaldo de compatibilidad de 2 procesos Node (`spawnSync`) porque `process.features.typescript` es `false` y el enfoque alternativo con `module.register` resulto mas lento y contamina `stderr` con `ExperimentalWarning`.
