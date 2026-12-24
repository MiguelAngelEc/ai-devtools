import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getBoolFlag } from "../core/args.ts";
import { loadProjectConfig } from "../core/config.ts";
import { LIMITS } from "../core/limits.ts";
import { createPathResolver } from "../core/pathResolver.ts";
import { execResolvedToolSafe, sanitizeExternalText } from "../core/security.ts";
import { EXIT_CODE, type CommandResult, type ParsedArgs } from "../core/types.ts";

export type ToolProbeStatus =
  | "verified"
  | "found_unverified"
  | "absent"
  | "timeout"
  | "exec_error"
  | "disallowed_path";

export interface ToolSpec {
  name: string;
  versionArgs: string[];
  category: "runtime" | "package_manager" | "vcs" | "aux";
}

export interface ToolProbe {
  name: string;
  available: boolean;
  status: ToolProbeStatus;
  version: string | null;
  category: "runtime" | "package_manager" | "vcs" | "aux";
  detail?: string;
}

export interface DoctorData {
  mode: "fast" | "full";
  status: "healthy" | "attention" | "degraded";
  os: {
    platform: NodeJS.Platform;
    release: string;
    arch: string;
  };
  node: {
    version: string;
    major: number;
    compatible: boolean;
    stripTypesFlagSupported: boolean;
  };
  memory: {
    totalGb: number;
    freeGb: number;
    usedPercent: number;
    status: "ok" | "warn" | "critical";
  };
  packageManagers: ToolProbe[];
  git: ToolProbe;
  auxiliaryTools: ToolProbe[];
  project: {
    name: string;
    root: string;
    hasPackageJson: boolean;
    hasAidevConfig: boolean;
    hasAgentsMd: boolean;
    hasGitDir: boolean;
  };
  hints: string[];
}

export interface DoctorRuntimeOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  platform?: NodeJS.Platform;
  versionTimeoutMs?: number;
  maxConcurrency?: number;
  toolSpecs?: ToolSpec[];
  execTool?: typeof execResolvedToolSafe;
}

export const DEFAULT_DOCTOR_TOOLS: ToolSpec[] = [
  { name: "git", versionArgs: ["--version"], category: "vcs" },
  { name: "pnpm", versionArgs: ["--version"], category: "package_manager" },
  { name: "npm", versionArgs: ["--version"], category: "package_manager" },
  { name: "yarn", versionArgs: ["--version"], category: "package_manager" },
  { name: "rg", versionArgs: ["--version"], category: "aux" },
  { name: "fd", versionArgs: ["--version"], category: "aux" },
  { name: "jq", versionArgs: ["--version"], category: "aux" },
  { name: "gh", versionArgs: ["--version"], category: "aux" },
  { name: "docker", versionArgs: ["--version"], category: "aux" },
  { name: "pwsh", versionArgs: ["--version"], category: "aux" },
  { name: "python", versionArgs: ["--version"], category: "aux" },
  { name: "go", versionArgs: ["version"], category: "aux" },
];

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

function extractFirstVersionLine(raw: string): string | null {
  const line = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) {
    return null;
  }
  const safe = sanitizeExternalText(line, { maxChars: 80, singleLine: true }).text;
  return safe.length > 0 ? safe : null;
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  let cursor = 0;

  const runWorker = async (): Promise<void> => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      const item = items[idx];
      if (item !== undefined) {
        results[idx] = await worker(item, idx);
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

export async function probeDoctorTools(options: {
  fast: boolean;
  projectRoot: string;
  runtime?: DoctorRuntimeOptions;
}): Promise<ToolProbe[]> {
  const runtime = options.runtime ?? {};
  const specs = runtime.toolSpecs ?? DEFAULT_DOCTOR_TOOLS;
  const env = runtime.env ?? process.env;
  const cwd = runtime.cwd ?? process.cwd();
  const platform = runtime.platform ?? process.platform;
  const versionTimeoutMs = runtime.versionTimeoutMs ?? 5000;
  const maxConcurrency = runtime.maxConcurrency ?? 6;
  const execTool = runtime.execTool ?? execResolvedToolSafe;

  // Phase 1: Native stdlib PATH/PATHEXT resolution (0 external processes).
  const resolver = createPathResolver({
    env,
    cwd,
    projectRoot: options.projectRoot,
    platform,
  });

  const resolvedList = specs.map((spec) => ({
    spec,
    resolved: resolver.resolve(spec.name),
  }));

  if (options.fast) {
    return resolvedList.map(({ spec, resolved }): ToolProbe => {
      if (resolved.status === "found") {
        return {
          name: spec.name,
          available: true,
          status: "found_unverified",
          version: null,
          category: spec.category,
        };
      }
      if (resolved.status === "disallowed_path") {
        return {
          name: spec.name,
          available: false,
          status: "disallowed_path",
          version: null,
          category: spec.category,
          detail: sanitizeExternalText(resolved.reason ?? "Ruta no admitida por seguridad.", {
            maxChars: 180,
            singleLine: true,
          }).text,
        };
      }
      return {
        name: spec.name,
        available: false,
        status: "absent",
        version: null,
        category: spec.category,
      };
    });
  }

  // Phase 2 (full mode): Query versions only for safely resolved tools, with bounded concurrency.
  return runWithConcurrency(resolvedList, maxConcurrency, async ({ spec, resolved }): Promise<ToolProbe> => {
    if (resolved.status === "absent" || !resolved.path) {
      if (resolved.status === "disallowed_path") {
        return {
          name: spec.name,
          available: false,
          status: "disallowed_path",
          version: null,
          category: spec.category,
          detail: sanitizeExternalText(resolved.reason ?? "Ruta no admitida por seguridad.", {
            maxChars: 180,
            singleLine: true,
          }).text,
        };
      }
      return {
        name: spec.name,
        available: false,
        status: "absent",
        version: null,
        category: spec.category,
      };
    }

    const res = await execTool(resolved.path, spec.versionArgs, {
      timeoutMs: versionTimeoutMs,
      maxBuffer: LIMITS.subprocess.doctorVersionMaxBufferBytes,
      env,
    });

    if (res.disallowed) {
      return {
        name: spec.name,
        available: false,
        status: "disallowed_path",
        version: null,
        category: spec.category,
        detail: sanitizeExternalText(res.stderr || "Ruta no admitida por seguridad.", {
          maxChars: 180,
          singleLine: true,
        }).text,
      };
    }

    if (res.timedOut) {
      // Never declare a resolved tool absent simply because its version query timed out.
      return {
        name: spec.name,
        available: true,
        status: "timeout",
        version: null,
        category: spec.category,
        detail: `Consulta de version agoto el tiempo (${versionTimeoutMs} ms); herramienta encontrada en PATH.`,
      };
    }

    if (res.ok) {
      const version = extractFirstVersionLine(res.stdout || res.stderr);
      return {
        name: spec.name,
        available: true,
        status: "verified",
        version,
        category: spec.category,
      };
    }

    const rawErr = res.stderr || res.stdout || `Codigo de salida ${res.exitCode ?? "desconocido"}.`;
    return {
      name: spec.name,
      available: false,
      status: "exec_error",
      version: null,
      category: spec.category,
      detail: sanitizeExternalText(rawErr, { maxChars: 160, singleLine: true }).text,
    };
  });
}

function formatToolHumanLabel(tool: ToolProbe): string {
  switch (tool.status) {
    case "verified":
      return tool.version ?? "ok";
    case "found_unverified":
      return "encontrada (sin verificar)";
    case "timeout":
      return "timeout (presente en PATH)";
    case "exec_error":
      return "error de ejecucion";
    case "disallowed_path":
      return "bloqueada (ruta no admitida)";
    case "absent":
      return "no";
  }
}

function formatToolCompactTag(tool: ToolProbe): string {
  switch (tool.status) {
    case "verified":
      return tool.version ?? "ok";
    case "found_unverified":
      return "unverified";
    case "timeout":
      return "timeout";
    case "exec_error":
      return "exec_error";
    case "disallowed_path":
      return "disallowed";
    case "absent":
      return "missing";
  }
}

export async function runDoctor(
  parsed: ParsedArgs,
  runtime?: DoctorRuntimeOptions,
): Promise<CommandResult<DoctorData>> {
  const loaded = loadProjectConfig(parsed.global.project, parsed.global.config);
  const fast = getBoolFlag(parsed, "fast");
  const mode: DoctorData["mode"] = fast ? "fast" : "full";
  const warnings: string[] = [];
  const hints: string[] = [];

  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  const nodeCompatible = nodeMajor >= 22;
  if (!nodeCompatible) {
    warnings.push(`Node ${process.versions.node} es menor al recomendado (>=22.6.0).`);
  }

  const totalBytes = os.totalmem();
  const freeBytes = os.freemem();
  const usedBytes = Math.max(0, totalBytes - freeBytes);
  const usedPercent = Number(((usedBytes / totalBytes) * 100).toFixed(1));
  const freeMb = Math.round(freeBytes / (1024 * 1024));
  const th = loaded.config.memoryThresholds;
  const memStatus: "ok" | "warn" | "critical" =
    usedPercent >= th.criticalPercent || freeMb < th.minFreeMb
      ? "critical"
      : usedPercent >= th.warnPercent
        ? "warn"
        : "ok";

  if (memStatus !== "ok") {
    warnings.push(`Memoria local en estado '${memStatus}': ${freeMb} MB libres (${usedPercent}% usada).`);
  }

  const allProbes = await probeDoctorTools({
    fast,
    projectRoot: loaded.projectRoot,
    runtime,
  });

  const gitProbe =
    allProbes.find((p) => p.category === "vcs") ?? {
      name: "git",
      available: false,
      status: "absent" as const,
      version: null,
      category: "vcs" as const,
    };
  const packageManagers = allProbes.filter((p) => p.category === "package_manager");
  const auxiliaryTools = allProbes.filter((p) => p.category === "aux");

  for (const probe of allProbes) {
    if (probe.status === "timeout") {
      warnings.push(
        `Herramienta '${probe.name}' encontrada en PATH pero la consulta de version agoto el tiempo.`,
      );
    } else if (probe.status === "disallowed_path") {
      warnings.push(
        `Herramienta '${probe.name}' descartada por politica de seguridad (${probe.detail ?? "ruta no admitida"}).`,
      );
    } else if (probe.status === "exec_error" && probe.name === "git") {
      warnings.push(`Git encontrado en PATH pero fallo al ejecutarse (${probe.detail ?? "error"}).`);
    }
  }

  if (gitProbe.status === "absent") {
    warnings.push("Git no esta disponible en PATH.");
  }

  const rgProbe = auxiliaryTools.find((t) => t.name === "rg");
  if (rgProbe && rgProbe.status === "absent") {
    hints.push("ripgrep (rg) no esta en PATH; instalarlo acelera busquedas seguras respetando .gitignore.");
  }
  if (!packageManagers.some((pm) => pm.available)) {
    warnings.push("No se detecto ningun gestor de paquetes (pnpm/npm/yarn).");
  }
  if (fast) {
    hints.push("Modo rapido (--fast): herramientas detectadas localmente en PATH sin ejecutar binarios ni consultar versiones.");
  }

  const hasPackageJson = fs.existsSync(path.join(loaded.projectRoot, "package.json"));
  const hasAgentsMd = fs.existsSync(path.join(loaded.projectRoot, "AGENTS.md"));
  const hasGitDir = fs.existsSync(path.join(loaded.projectRoot, ".git"));

  const status: DoctorData["status"] =
    !nodeCompatible || !gitProbe.available
      ? "degraded"
      : memStatus === "critical" || warnings.length > 0
        ? "attention"
        : "healthy";

  const data: DoctorData = {
    mode,
    status,
    os: {
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
    },
    node: {
      version: process.version,
      major: nodeMajor,
      compatible: nodeCompatible,
      stripTypesFlagSupported: nodeMajor >= 22,
    },
    memory: {
      totalGb: Number((totalBytes / 1024 ** 3).toFixed(2)),
      freeGb: Number((freeBytes / 1024 ** 3).toFixed(2)),
      usedPercent,
      status: memStatus,
    },
    packageManagers,
    git: gitProbe,
    auxiliaryTools,
    project: {
      name: loaded.config.projectName,
      root: loaded.projectRoot,
      hasPackageJson,
      hasAidevConfig: loaded.configPath !== null,
      hasAgentsMd,
      hasGitDir,
    },
    hints,
  };

  const issueProbes = allProbes.filter(
    (p) => p.status === "timeout" || p.status === "exec_error" || p.status === "disallowed_path",
  );

  return {
    command: "doctor",
    ok: status !== "degraded",
    exitCode: EXIT_CODE.OK,
    projectRoot: loaded.projectRoot,
    warnings,
    data,
    formatCompactJson: () => ({
      mode: data.mode,
      status: data.status,
      os: `${data.os.platform}/${data.os.arch}`,
      node: data.node.version,
      git:
        data.git.status === "verified"
          ? data.git.version
          : data.git.status === "found_unverified"
            ? "found(unverified)"
            : data.git.status === "timeout"
              ? "found(timeout)"
              : null,
      pm: data.packageManagers
        .filter((p) => p.available)
        .map((p) => `${p.name}@${formatToolCompactTag(p)}`),
      auxOk: data.auxiliaryTools.filter((t) => t.available).map((t) => t.name),
      auxMissing: data.auxiliaryTools.filter((t) => t.status === "absent").map((t) => t.name),
      ...(issueProbes.length > 0 ? { issues: issueProbes.map((p) => `${p.name}:${p.status}`) } : {}),
      mem: `${data.memory.freeGb}/${data.memory.totalGb}GB free (${data.memory.usedPercent}% used, ${data.memory.status})`,
      project: data.project.name,
    }),
    formatHuman: (compact) => {
      if (compact) {
        const pms = data.packageManagers
          .filter((p) => p.available)
          .map((p) => `${p.name}:${formatToolCompactTag(p)}`)
          .join(",");
        const auxOk = data.auxiliaryTools
          .filter((t) => t.available)
          .map((t) => t.name)
          .join(",");
        const auxMiss = data.auxiliaryTools
          .filter((t) => t.status === "absent")
          .map((t) => t.name)
          .join(",");
        const lines = [
          `DOCTOR mode=${data.mode} status=${data.status} os=${data.os.platform}/${data.os.arch} node=${data.node.version} git=${formatToolCompactTag(data.git)}`,
          `MEM free=${data.memory.freeGb}/${data.memory.totalGb}GB (${data.memory.usedPercent}% used, ${data.memory.status})`,
          `PM [${pms || "none"}] AUX_OK [${auxOk || "none"}] AUX_MISSING [${auxMiss || "none"}]`,
        ];
        if (issueProbes.length > 0) {
          lines.push(`ISSUES [${issueProbes.map((p) => `${p.name}:${p.status}`).join(",")}]`);
        }
        lines.push(
          `PROJECT name=${data.project.name} git=${data.project.hasGitDir} pkg=${data.project.hasPackageJson} cfg=${data.project.hasAidevConfig} agents=${data.project.hasAgentsMd}`,
        );
        return lines.join("\n");
      }

      const lines = [
        `AI DevTools Doctor (${data.mode}) — estado: ${data.status.toUpperCase()}`,
        `  SO:         ${data.os.platform} ${data.os.release} (${data.os.arch})`,
        `  Node.js:    ${data.node.version} (compatible >=22: ${data.node.compatible ? "si" : "no"})`,
        `  Git:        ${data.git.available ? formatToolHumanLabel(data.git) : `NO DISPONIBLE (${formatToolHumanLabel(data.git)})`}`,
        `  RAM:        ${data.memory.freeGb} GB libres de ${data.memory.totalGb} GB (${data.memory.usedPercent}% usada, ${data.memory.status})`,
        `  Gestores:   ${data.packageManagers.map((p) => `${p.name}=${formatToolHumanLabel(p)}`).join(", ")}`,
        `  Auxiliares: ${data.auxiliaryTools.map((t) => `${t.name}=${formatToolHumanLabel(t)}`).join(", ")}`,
        `  Proyecto:   ${data.project.name} (${data.project.root})`,
        `              git=${data.project.hasGitDir}, package.json=${data.project.hasPackageJson}, aidev.config.json=${data.project.hasAidevConfig}, AGENTS.md=${data.project.hasAgentsMd}`,
      ];
      if (data.hints.length > 0) {
        lines.push("  Sugerencias:");
        for (const h of data.hints) {
          lines.push(`    - ${h}`);
        }
      }
      return lines.join("\n");
    },
  };
}
