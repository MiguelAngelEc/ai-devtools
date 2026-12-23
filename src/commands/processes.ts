import { getBoolFlag } from "../core/args.ts";
import { loadProjectConfig } from "../core/config.ts";
import { execFileSafe, redactSecrets } from "../core/security.ts";
import { EXIT_CODE, RuntimeCommandError, type CommandResult, type ParsedArgs } from "../core/types.ts";

export interface RawProcessEntry {
  pid: number;
  name: string;
  memoryMb: number;
}

export interface ProcessGroup {
  name: string;
  count: number;
  totalMemoryMb: number;
  maxMemoryMb: number;
  pids: number[];
}

export interface DuplicateCandidate {
  name: string;
  count: number;
  totalMemoryMb: number;
  reason: string;
}

export interface ProcessesData {
  scope: "dev" | "all";
  totalMatchedProcesses: number;
  totalMemoryMb: number;
  truncated: boolean;
  groups: ProcessGroup[];
  topProcesses: RawProcessEntry[];
  potentialDuplicates: DuplicateCandidate[];
  argumentsOmittedForSecurity: true;
}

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

const DEV_PROCESS_PATTERNS: RegExp[] = [
  /^node(\.exe)?$/i,
  /^claude(\.exe)?$/i,
  /^codex/i,
  /^gemini/i,
  /^chrome(\.exe)?$/i,
  /^chromium/i,
  /^msedge(\.exe)?$/i,
  /^pwsh(\.exe)?$/i,
  /^powershell(\.exe)?$/i,
  /^docker/i,
  /^com\.docker/i,
  /^vmmem/i,
  /^postgres(\.exe)?$/i,
  /^python(\d|\.)*(\.exe)?$/i,
  /^go(\.exe)?$/i,
  /^vite/i,
  /^vitest/i,
  /^playwright/i,
  /^esbuild/i,
  /^tsc/i,
  /^codebase-memory-mcp/i,
  /^git(\.exe)?$/i,
];

const SINGLETON_OR_SENSITIVE_DUPLICATES: Record<string, { threshold: number; label: string }> = {
  claude: { threshold: 2, label: "Multiples instancias activas de Claude Code" },
  codex: { threshold: 2, label: "Multiples instancias activas de Codex" },
  node: { threshold: 3, label: "Multiples procesos Node.js activos (posibles servidores o watchers huerfanos)" },
  postgres: { threshold: 8, label: "Alto numero de procesos PostgreSQL locales" },
  pwsh: { threshold: 4, label: "Multiples sesiones PowerShell abiertas" },
  powershell: { threshold: 4, label: "Multiples sesiones Windows PowerShell abiertas" },
  chrome: { threshold: 12, label: "Alto numero de subprocesos Chrome/Chromium (consumo elevado de RAM)" },
};

export function sanitizeProcessName(name: string): string {
  // Never emit arguments or path-embedded secrets; retain only clean executable basename without .exe suffix.
  const trimmed = name.trim().split(/\s+/)[0] ?? "";
  const base = trimmed.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");
  return redactSecrets(base).text;
}

export function parseTasklistCsv(csvOutput: string): RawProcessEntry[] {
  const entries: RawProcessEntry[] = [];
  for (const rawLine of csvOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("\"")) {
      continue;
    }
    const cols: string[] = [];
    const re = /"([^"]*)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(line)) !== null) {
      cols.push(m[1] ?? "");
    }
    if (cols.length < 5) {
      continue;
    }
    const name = cols[0] ?? "";
    const pid = Number.parseInt(cols[1] ?? "", 10);
    // Locale-agnostic KB parsing: "38.624 KB" (es) or "38,624 K" (en) -> digits only.
    const kbDigits = (cols[4] ?? "").replace(/[^\d]/g, "");
    const kb = kbDigits ? Number.parseInt(kbDigits, 10) : 0;
    if (name && Number.isInteger(pid) && pid > 0) {
      entries.push({ pid, name, memoryMb: kb / 1024 });
    }
  }
  return entries;
}

export function isDevProcess(name: string): boolean {
  return DEV_PROCESS_PATTERNS.some((re) => re.test(name));
}

export function analyzeProcesses(
  rawEntries: RawProcessEntry[],
  options: { includeAll: boolean; limit: number },
): ProcessesData {
  const sanitized = rawEntries
    .map((p) => ({
      pid: p.pid,
      name: sanitizeProcessName(p.name),
      memoryMb: Number(Math.max(0, p.memoryMb).toFixed(1)),
    }))
    .filter((p) => p.name.length > 0 && Number.isInteger(p.pid) && p.pid > 0);

  const filtered = options.includeAll ? sanitized : sanitized.filter((p) => isDevProcess(p.name));

  const groupMap = new Map<string, ProcessGroup>();
  let totalMemoryMb = 0;

  for (const proc of filtered) {
    totalMemoryMb += proc.memoryMb;
    const key = proc.name.toLowerCase();
    const existing = groupMap.get(key);
    if (existing) {
      existing.count += 1;
      existing.totalMemoryMb = Number((existing.totalMemoryMb + proc.memoryMb).toFixed(1));
      existing.maxMemoryMb = Math.max(existing.maxMemoryMb, proc.memoryMb);
      existing.pids.push(proc.pid);
    } else {
      groupMap.set(key, {
        name: proc.name,
        count: 1,
        totalMemoryMb: proc.memoryMb,
        maxMemoryMb: proc.memoryMb,
        pids: [proc.pid],
      });
    }
  }

  const allGroups = [...groupMap.values()].sort((a, b) => b.totalMemoryMb - a.totalMemoryMb);
  const potentialDuplicates: DuplicateCandidate[] = [];

  for (const g of allGroups) {
    const key = g.name.toLowerCase().replace(/\.exe$/i, "");
    const rule = SINGLETON_OR_SENSITIVE_DUPLICATES[key];
    if (rule && g.count >= rule.threshold) {
      potentialDuplicates.push({
        name: g.name,
        count: g.count,
        totalMemoryMb: g.totalMemoryMb,
        reason: rule.label,
      });
    } else if (!rule && g.count >= 3 && g.totalMemoryMb >= 150) {
      potentialDuplicates.push({
        name: g.name,
        count: g.count,
        totalMemoryMb: g.totalMemoryMb,
        reason: `Multiples instancias (${g.count}) consumiendo ${g.totalMemoryMb} MB`,
      });
    }
  }

  const sortedProcs = [...filtered].sort((a, b) => b.memoryMb - a.memoryMb);
  const topProcesses = sortedProcs.slice(0, options.limit);
  const groups = allGroups.slice(0, options.limit);
  const truncated = sortedProcs.length > options.limit || allGroups.length > options.limit;

  return {
    scope: options.includeAll ? "all" : "dev",
    totalMatchedProcesses: filtered.length,
    totalMemoryMb: Number(totalMemoryMb.toFixed(1)),
    truncated,
    groups,
    topProcesses,
    potentialDuplicates,
    argumentsOmittedForSecurity: true,
  };
}

async function listSystemProcesses(): Promise<RawProcessEntry[]> {
  if (process.platform === "win32") {
    // Native tasklist.exe: ~50ms, ~5MB RAM, strictly read-only, never exposes CommandLine arguments.
    const res = await execFileSafe("tasklist.exe", ["/FO", "CSV", "/NH"], { timeoutMs: 5000 });
    if (!res.ok && res.stdout.trim().length === 0) {
      throw new RuntimeCommandError(`No se pudieron listar los procesos con tasklist.exe: ${res.stderr.trim()}`);
    }
    return parseTasklistCsv(res.stdout);
  }

  const res = await execFileSafe("ps", ["-eo", "pid=,rss=,comm="], { timeoutMs: 5000 });
  if (!res.ok) {
    throw new RuntimeCommandError(`No se pudieron listar los procesos con ps: ${res.stderr.trim()}`);
  }
  const entries: RawProcessEntry[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!m) {
      continue;
    }
    const pid = Number.parseInt(m[1] ?? "", 10);
    const rssKb = Number.parseFloat(m[2] ?? "0");
    const name = m[3] ?? "";
    entries.push({ pid, name, memoryMb: rssKb / 1024 });
  }
  return entries;
}

export async function runProcesses(parsed: ParsedArgs): Promise<CommandResult<ProcessesData>> {
  const loaded = loadProjectConfig(parsed.global.project, parsed.global.config);
  const includeAll = getBoolFlag(parsed, "all");
  const limit = parsed.global.limit ?? Math.min(loaded.config.limits.maxItems, 20);

  const raw = await listSystemProcesses();
  const data = analyzeProcesses(raw, { includeAll, limit });
  const warnings = data.potentialDuplicates.map((d) => `${d.name} x${d.count} (${d.totalMemoryMb} MB): ${d.reason}`);

  return {
    command: "processes",
    ok: true,
    exitCode: EXIT_CODE.OK,
    projectRoot: loaded.projectRoot,
    warnings,
    truncated: data.truncated,
    data,
    formatCompactJson: () => ({
      scope: data.scope,
      matched: data.totalMatchedProcesses,
      totalMb: data.totalMemoryMb,
      groups: data.groups.map((g) => ({ name: g.name, n: g.count, mb: g.totalMemoryMb, pids: g.pids.slice(0, 5) })),
      dups: data.potentialDuplicates.map((d) => `${d.name}x${d.count}(${d.totalMemoryMb}MB)`),
    }),
    formatHuman: (compact) => {
      if (compact) {
        const grp = data.groups.map((g) => `${g.name}x${g.count}:${g.totalMemoryMb}MB`).join(", ");
        const dups =
          data.potentialDuplicates.length > 0
            ? `\nDUPS ${data.potentialDuplicates.map((d) => `${d.name}x${d.count}(${d.totalMemoryMb}MB)`).join(", ")}`
            : "";
        return `PROCS scope=${data.scope} count=${data.totalMatchedProcesses} total=${data.totalMemoryMb}MB\nGROUPS ${grp || "none"}${dups}`;
      }

      const lines = [
        `Procesos (${data.scope}) — total: ${data.totalMatchedProcesses} procesos, ${data.totalMemoryMb} MB (argumentos omitidos por seguridad)`,
        "  Agrupados por nombre:",
      ];
      for (const g of data.groups) {
        const pidSample = g.pids.slice(0, 6).join(",");
        const morePids = g.pids.length > 6 ? `...+${g.pids.length - 6}` : "";
        lines.push(`    - ${g.name}: ${g.count} proc(s), ${g.totalMemoryMb} MB total (max ${g.maxMemoryMb} MB) [PIDs: ${pidSample}${morePids}]`);
      }
      if (data.potentialDuplicates.length > 0) {
        lines.push("  Posibles duplicados:");
        for (const d of data.potentialDuplicates) {
          lines.push(`    - ${d.name} x${d.count} (${d.totalMemoryMb} MB): ${d.reason}`);
        }
      }
      return lines.join("\n");
    },
  };
}
