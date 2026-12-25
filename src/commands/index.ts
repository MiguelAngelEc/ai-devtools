import { CliUsageError, type CommandResult, type ParsedArgs } from "../core/types.ts";
import {
  DOCTOR_HELP,
  GIT_DIFF_HELP,
  GIT_SUMMARY_HELP,
  MEMORY_HELP,
  PROCESSES_HELP,
  REPORTS_SUMMARY_HELP,
  ROOT_HELP,
} from "./help.ts";

export { ROOT_HELP };

export interface CommandRegistration {
  key: string;
  help: string;
  loadRun: () => Promise<(parsed: ParsedArgs) => Promise<CommandResult>>;
}

// Single source of truth for command dispatch with native lazy dynamic imports.
// Never statically imports command implementations so unrelated modules stay unloaded.
const REGISTRY: Record<string, CommandRegistration> = {
  doctor: {
    key: "doctor",
    help: DOCTOR_HELP,
    loadRun: async () => (await import("./doctor.ts")).runDoctor,
  },
  memory: {
    key: "memory",
    help: MEMORY_HELP,
    loadRun: async () => (await import("./memory.ts")).runMemory,
  },
  processes: {
    key: "processes",
    help: PROCESSES_HELP,
    loadRun: async () => (await import("./processes.ts")).runProcesses,
  },
  "git summary": {
    key: "git summary",
    help: GIT_SUMMARY_HELP,
    loadRun: async () => (await import("./gitSummary.ts")).runGitSummary,
  },
  "git diff": {
    key: "git diff",
    help: GIT_DIFF_HELP,
    loadRun: async () => (await import("./gitDiff.ts")).runGitDiff,
  },
  "reports summary": {
    key: "reports summary",
    help: REPORTS_SUMMARY_HELP,
    loadRun: async () => (await import("./reportsSummary.ts")).runReportsSummary,
  },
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
