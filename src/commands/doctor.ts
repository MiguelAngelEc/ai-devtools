import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadProjectConfig } from "../core/config.ts";
import { execFileSafe } from "../core/security.ts";
import { EXIT_CODE, type CommandResult, type ParsedArgs } from "../core/types.ts";

export interface ToolProbe {
  name: string;
  available: boolean;
  version: string | null;
  category: "runtime" | "package_manager" | "vcs" | "aux";
}

export interface DoctorData {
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

export const DOCTOR_HELP = `Uso: aidev doctor [opciones]

Diagnostica el entorno local de forma compacta y de solo lectura.

Opciones:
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
  return line.length > 80 ? `${line.slice(0, 77)}...` : line;
}

async function resolveExecutable(name: string): Promise<string | null> {
  const locator = process.platform === "win32" ? "where.exe" : "which";
  const found = await execFileSafe(locator, [name], { timeoutMs: 2000 });
  if (!found.ok) {
    return null;
  }
  const candidates = found.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (candidates.length === 0) {
    return null;
  }
  if (process.platform === "win32") {
    const exe = candidates.find((c) => /\.(exe|com)$/i.test(c));
    if (exe) {
      return exe;
    }
    const cmd = candidates.find((c) => /\.(cmd|bat)$/i.test(c));
    if (cmd) {
      return cmd;
    }
  }
  return candidates[0] ?? null;
}

async function probeTool(
  name: string,
  versionArgs: string[],
  category: ToolProbe["category"],
): Promise<ToolProbe> {
  const resolved = await resolveExecutable(name);
  if (!resolved) {
    return { name, available: false, version: null, category };
  }

  let res;
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
    // Only invoked for internal hardcoded tool names resolved on PATH.
    // Double outer quotes required by cmd.exe /s /c when the executable path contains spaces.
    const cmdLine = `""${resolved}" ${versionArgs.join(" ")}"`;
    res = await execFileSafe("cmd.exe", ["/d", "/s", "/c", cmdLine], {
      timeoutMs: 5000,
      windowsVerbatimArguments: true,
    });
  } else {
    res = await execFileSafe(resolved, versionArgs, { timeoutMs: 5000 });
  }

  const version = res.ok ? extractFirstVersionLine(res.stdout || res.stderr) : null;
  return {
    name,
    available: res.ok,
    version,
    category,
  };
}

export async function runDoctor(parsed: ParsedArgs): Promise<CommandResult<DoctorData>> {
  const loaded = loadProjectConfig(parsed.global.project, parsed.global.config);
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

  // Probe tools sequentially in small parallel groups to stay light on 16 GB Windows.
  const [gitProbe, pnpmProbe, npmProbe, yarnProbe] = await Promise.all([
    probeTool("git", ["--version"], "vcs"),
    probeTool("pnpm", ["--version"], "package_manager"),
    probeTool("npm", ["--version"], "package_manager"),
    probeTool("yarn", ["--version"], "package_manager"),
  ]);

  const [rgProbe, fdProbe, jqProbe, ghProbe, dockerProbe, pwshProbe, pythonProbe, goProbe] = await Promise.all([
    probeTool("rg", ["--version"], "aux"),
    probeTool("fd", ["--version"], "aux"),
    probeTool("jq", ["--version"], "aux"),
    probeTool("gh", ["--version"], "aux"),
    probeTool("docker", ["--version"], "aux"),
    probeTool("pwsh", ["--version"], "aux"),
    probeTool("python", ["--version"], "aux"),
    probeTool("go", ["version"], "aux"),
  ]);

  const packageManagers = [pnpmProbe, npmProbe, yarnProbe];
  const auxiliaryTools = [rgProbe, fdProbe, jqProbe, ghProbe, dockerProbe, pwshProbe, pythonProbe, goProbe];

  if (!gitProbe.available) {
    warnings.push("Git no esta disponible en PATH.");
  }
  if (!rgProbe.available) {
    hints.push("ripgrep (rg) no esta en PATH; instalarlo acelera busquedas seguras respetando .gitignore.");
  }
  if (!packageManagers.some((pm) => pm.available)) {
    warnings.push("No se detecto ningun gestor de paquetes (pnpm/npm/yarn).");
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

  return {
    command: "doctor",
    ok: status !== "degraded",
    exitCode: EXIT_CODE.OK,
    projectRoot: loaded.projectRoot,
    warnings,
    data,
    formatCompactJson: () => ({
      status: data.status,
      os: `${data.os.platform}/${data.os.arch}`,
      node: data.node.version,
      git: data.git.available ? data.git.version : null,
      pm: data.packageManagers.filter((p) => p.available).map((p) => `${p.name}@${p.version ?? "?"}`),
      auxOk: data.auxiliaryTools.filter((t) => t.available).map((t) => t.name),
      auxMissing: data.auxiliaryTools.filter((t) => !t.available).map((t) => t.name),
      mem: `${data.memory.freeGb}/${data.memory.totalGb}GB free (${data.memory.usedPercent}% used, ${data.memory.status})`,
      project: data.project.name,
    }),
    formatHuman: (compact) => {
      if (compact) {
        const pms = data.packageManagers
          .filter((p) => p.available)
          .map((p) => `${p.name}:${p.version ?? "ok"}`)
          .join(",");
        const auxOk = data.auxiliaryTools
          .filter((t) => t.available)
          .map((t) => t.name)
          .join(",");
        const auxMiss = data.auxiliaryTools
          .filter((t) => !t.available)
          .map((t) => t.name)
          .join(",");
        return [
          `DOCTOR status=${data.status} os=${data.os.platform}/${data.os.arch} node=${data.node.version} git=${data.git.available ? "ok" : "missing"}`,
          `MEM free=${data.memory.freeGb}/${data.memory.totalGb}GB (${data.memory.usedPercent}% used, ${data.memory.status})`,
          `PM [${pms || "none"}] AUX_OK [${auxOk || "none"}] AUX_MISSING [${auxMiss || "none"}]`,
          `PROJECT name=${data.project.name} git=${data.project.hasGitDir} pkg=${data.project.hasPackageJson} cfg=${data.project.hasAidevConfig} agents=${data.project.hasAgentsMd}`,
        ].join("\n");
      }

      const lines = [
        `AI DevTools Doctor — estado: ${data.status.toUpperCase()}`,
        `  SO:         ${data.os.platform} ${data.os.release} (${data.os.arch})`,
        `  Node.js:    ${data.node.version} (compatible >=22: ${data.node.compatible ? "si" : "no"})`,
        `  Git:        ${data.git.available ? data.git.version ?? "disponible" : "NO DISPONIBLE"}`,
        `  RAM:        ${data.memory.freeGb} GB libres de ${data.memory.totalGb} GB (${data.memory.usedPercent}% usada, ${data.memory.status})`,
        `  Gestores:   ${data.packageManagers.map((p) => `${p.name}=${p.available ? p.version ?? "ok" : "no"}`).join(", ")}`,
        `  Auxiliares: ${data.auxiliaryTools.map((t) => `${t.name}=${t.available ? "ok" : "no"}`).join(", ")}`,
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
