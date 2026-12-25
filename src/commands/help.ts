import { AIDEV_VERSION } from "../core/types.ts";

export const ROOT_HELP = `AI DevTools (aidev) v${AIDEV_VERSION}
CLI universal, ligera y de solo lectura para agentes IA y desarrolladores humanos.

Comandos disponibles (Fase 1 MVP):
  aidev doctor            Diagnostico compacto del entorno (SO, Node, gestores, Git, herramientas)
  aidev memory            Estado de memoria RAM y umbrales configurables
  aidev processes         Procesos de desarrollo relevantes agrupados (sin argumentos sensibles)
  aidev git summary       Resumen local de rama, commit, cambios, conflictos y worktrees (sin red)
  aidev git diff          Diff acotado por modulo, redactado y listo para revision IA
  aidev reports summary   Resumen de reportes existentes de Vitest, Playwright y JSONL

Opciones universales:
  --help, -h              Ayuda del comando
  --json                  Salida JSON estructurada en stdout
  --compact               Salida minima optimizada para bajo consumo de tokens
  --limit <n>             Limite de registros/archivos devueltos
  --max-bytes <n>         Limite de bytes de salida o lectura
  --project <ruta>        Directorio raiz del proyecto objetivo (defecto: CWD)
  --config <ruta>         Ruta a aidev.config.json declarativo

Codigos de salida:
  0  Exito (ok / warn)
  1  Error operativo o de ejecucion (ej. no es repo Git, reporte inexistente)
  2  Argumentos o configuracion invalida
  3  Bloqueo de seguridad o guardia de recursos (ruta/symlink inseguro, archivo sensible, RAM critica con --fail-on-critical)
`;

export const DOCTOR_HELP = `Uso: aidev doctor [opciones]

Diagnostica el entorno local de forma compacta y de solo lectura.

Opciones:
  --fast             Detecta herramientas localmente en PATH sin ejecutar binarios ni consultar versiones
  --project <ruta>   Directorio de proyecto a inspeccionar (defecto: CWD)
  --config <ruta>    Ruta a aidev.config.json
  --json             Salida JSON estructurada
  --compact          Salida minima optimizada para agentes IA
  --help, -h         Muestra esta ayuda
`;

export const MEMORY_HELP = `Uso: aidev memory [opciones]

Reporta uso actual de memoria RAM y evalua umbrales configurables (solo lectura).

Opciones:
  --project <ruta>     Proyecto para cargar umbrales de aidev.config.json
  --config <ruta>      Ruta a aidev.config.json
  --warn-pct <n>       Umbral de advertencia en % (defecto: 80)
  --critical-pct <n>   Umbral critico en % (defecto: 90)
  --min-free-mb <n>    Minimo de RAM libre en MB antes de estado critico (defecto: 1200)
  --fail-on-critical   Devuelve codigo de salida 3 si el estado es 'critical'
  --json               Salida JSON estructurada
  --compact            Salida minima optimizada para agentes IA
  --help, -h           Muestra esta ayuda
`;

export const PROCESSES_HELP = `Uso: aidev processes [opciones]

Inspecciona procesos de desarrollo relevantes en modo estrictamente de solo lectura.
Nunca cierra procesos ni expone argumentos de linea de comandos que puedan contener secretos.

Opciones:
  --all              Incluye todos los procesos del sistema (defecto: solo desarrollo/IA)
  --limit <n>        Maximo de procesos y grupos devueltos (defecto: config limits.maxItems)
  --project <ruta>   Proyecto para cargar aidev.config.json
  --config <ruta>    Ruta a aidev.config.json
  --json             Salida JSON estructurada
  --compact          Salida minima optimizada para agentes IA
  --help, -h         Muestra esta ayuda
`;

export const GIT_SUMMARY_HELP = `Uso: aidev git summary [opciones]

Resume el estado local de Git sin ejecutar fetch ni conexiones externas (solo lectura).

Opciones:
  --project <ruta>   Repositorio a inspeccionar (defecto: CWD)
  --config <ruta>    Ruta a aidev.config.json
  --limit <n>        Maximo de rutas listadas por categoria (defecto: config limits.maxItems)
  --json             Salida JSON estructurada
  --compact          Salida minima optimizada para agentes IA
  --help, -h         Muestra esta ayuda
`;

export const GIT_DIFF_HELP = `Uso: aidev git diff [opciones]

Prepara un diff acotado, seguro y redactado para revision por agentes IA (solo lectura).

Opciones:
  --mode <m>           unstaged | staged | all | commit (defecto: unstaged)
  --commit <ref>       Commit especifico a inspeccionar (activa mode=commit)
  --range <a..b>       Rango de commits a inspeccionar (activa mode=commit)
  --files <a,b>        Lista de archivos especificos a incluir (repetible)
  --path <ruta>        Filtra por carpeta o ruta relativa (repetible)
  --include-untracked  Incluye archivos nuevos tras validar exclusiones/sensibilidad (defecto: off)
  --stat-only          Devuelve solo resumen por modulo y archivos, sin cuerpo de diff
  --limit <n>          Maximo de archivos incluidos en el diff (defecto: config limits.maxItems)
  --max-bytes <n>      Limite de bytes del cuerpo del diff (defecto: config limits.maxDiffBytes)
  --project <ruta>     Repositorio a inspeccionar (defecto: CWD)
  --config <ruta>      Ruta a aidev.config.json
  --json               Salida JSON estructurada
  --compact            Salida compacta optimizada para agentes IA
  --help, -h           Muestra esta ayuda
`;

export const REPORTS_SUMMARY_HELP = `Uso: aidev reports summary [opciones]

Lee y resume reportes existentes de Vitest, Playwright y JSONL sin ejecutar pruebas (solo lectura).

Opciones:
  --file <ruta>      Archivo de reporte especifico (repetible, dentro de --project)
  --dir <ruta>       Directorio con reportes JSON/JSONL (dentro de --project)
  --limit <n>        Maximo de fallos detallados devueltos (defecto: config limits.maxItems)
  --max-bytes <n>    Limite de bytes leidos por archivo de reporte (defecto: config limits.maxReportBytes)
  --project <ruta>   Proyecto a inspeccionar (defecto: CWD)
  --config <ruta>    Ruta a aidev.config.json
  --json             Salida JSON estructurada
  --compact          Salida minima optimizada para agentes IA
  --help, -h         Muestra esta ayuda
`;
