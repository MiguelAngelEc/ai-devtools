import { DOCTOR_HELP, runDoctor } from "./doctor.ts";
import { GIT_DIFF_HELP, runGitDiff } from "./gitDiff.ts";
import { GIT_SUMMARY_HELP, runGitSummary } from "./gitSummary.ts";
import { MEMORY_HELP, runMemory } from "./memory.ts";
import { PROCESSES_HELP, runProcesses } from "./processes.ts";
import { REPORTS_SUMMARY_HELP, runReportsSummary } from "./reportsSummary.ts";
import { AIDEV_VERSION, CliUsageError, type CommandResult, type ParsedArgs } from "../core/types.ts";

export interface CommandRegistration {
  key: string;
  help: string;
  run: (parsed: ParsedArgs) => Promise<CommandResult>;
}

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

const REGISTRY: Record<string, CommandRegistration> = {
  doctor: { key: "doctor", help: DOCTOR_HELP, run: runDoctor },
  memory: { key: "memory", help: MEMORY_HELP, run: runMemory },
  processes: { key: "processes", help: PROCESSES_HELP, run: runProcesses },
  "git summary": { key: "git summary", help: GIT_SUMMARY_HELP, run: runGitSummary },
  "git diff": { key: "git diff", help: GIT_DIFF_HELP, run: runGitDiff },
  "reports summary": { key: "reports summary", help: REPORTS_SUMMARY_HELP, run: runReportsSummary },
};

export function resolveCommand(positionals: string[]): { registration: CommandRegistration | null; helpText: string | null } {
  if (positionals.length === 0) {
    return { registration: null, helpText: ROOT_HELP };
  }

  const first = positionals[0] ?? "";
  const second = positionals[1] ?? "";

  if (first === "git") {
    if (!second) {
      return {
        registration: null,
        helpText: `Subcomandos de 'aidev git':\n  aidev git summary\n  aidev git diff\n\nUsa 'aidev git <subcomando> --help' para detalles.\n`,
      };
    }
    const reg = REGISTRY[`git ${second}`];
    if (!reg) {
      throw new CliUsageError(`Subcomando desconocido 'aidev git ${second}'. Usa: summary | diff.`);
    }
    if (positionals.length > 2) {
      throw new CliUsageError(`Argumentos posicionales inesperados: ${positionals.slice(2).join(" ")}. Usa flags (--files, --path, --commit).`);
    }
    return { registration: reg, helpText: reg.help };
  }

  if (first === "reports") {
    if (!second) {
      return {
        registration: null,
        helpText: `Subcomandos de 'aidev reports':\n  aidev reports summary\n\nUsa 'aidev reports summary --help' para detalles.\n`,
      };
    }
    const reg = REGISTRY[`reports ${second}`];
    if (!reg) {
      throw new CliUsageError(`Subcomando desconocido 'aidev reports ${second}'. Usa: summary.`);
    }
    if (positionals.length > 2) {
      throw new CliUsageError(`Argumentos posicionales inesperados: ${positionals.slice(2).join(" ")}. Usa --file o --dir.`);
    }
    return { registration: reg, helpText: reg.help };
  }

  const reg = REGISTRY[first];
  if (!reg) {
    throw new CliUsageError(`Comando desconocido: '${first}'. Ejecuta 'aidev --help' para ver los 6 comandos del MVP.`);
  }
  if (positionals.length > 1) {
    throw new CliUsageError(`Argumentos posicionales inesperados para '${first}': ${positionals.slice(1).join(" ")}.`);
  }
  return { registration: reg, helpText: reg.help };
}
