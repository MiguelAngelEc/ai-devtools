import { classifyModule, loadProjectConfig } from "../core/config.ts";
import { execFileSafe, normalizePosixPath } from "../core/security.ts";
import { EXIT_CODE, RuntimeCommandError, type CommandResult, type ParsedArgs } from "../core/types.ts";

export interface WorktreeInfo {
  path: string;
  head: string;
  branch: string | null;
  detached: boolean;
}

export interface GitSummaryData {
  repoRoot: string;
  branch: string;
  detached: boolean;
  commit: {
    shortSha: string;
    date: string;
    subject: string;
  } | null;
  remoteTracking: {
    upstream: string | null;
    ahead: number;
    behind: number;
    offlineLocalMetadataOnly: true;
  };
  clean: boolean;
  counts: {
    staged: number;
    modified: number;
    untracked: number;
    conflicts: number;
    totalChanged: number;
  };
  modules: Record<string, number>;
  staged: string[];
  modified: string[];
  untracked: string[];
  conflicts: string[];
  worktrees: WorktreeInfo[];
  truncated: boolean;
}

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

export function parseWorktreePorcelain(raw: string): WorktreeInfo[] {
  const result: WorktreeInfo[] = [];
  const blocks = raw
    .trim()
    .split(/\r?\n\r?\n/)
    .filter((b) => b.trim().length > 0);

  for (const block of blocks) {
    let wtPath = "";
    let head = "";
    let branch: string | null = null;
    let detached = false;

    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim().slice(0, 8);
      } else if (line.startsWith("branch ")) {
        branch = line.slice("branch ".length).trim().replace(/^refs\/heads\//, "");
      } else if (line.trim() === "detached") {
        detached = true;
      }
    }

    if (wtPath) {
      result.push({ path: wtPath, head, branch, detached });
    }
  }
  return result;
}

export interface ParsedPorcelainV2 {
  branch: string;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: string[];
  modified: string[];
  untracked: string[];
  conflicts: string[];
}

export function parseGitStatusPorcelainV2(raw: string): ParsedPorcelainV2 {
  let branch = "(unknown)";
  let detached = false;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const staged: string[] = [];
  const modified: string[] = [];
  const untracked: string[] = [];
  const conflicts: string[] = [];

  for (const line of raw.split(/\r?\n/)) {
    if (!line) {
      continue;
    }
    if (line.startsWith("# branch.head ")) {
      const val = line.slice("# branch.head ".length).trim();
      if (val === "(detached)") {
        detached = true;
        branch = "(detached)";
      } else {
        branch = val;
      }
    } else if (line.startsWith("# branch.upstream ")) {
      upstream = line.slice("# branch.upstream ".length).trim();
    } else if (line.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/.exec(line);
      if (m) {
        ahead = Number.parseInt(m[1] ?? "0", 10);
        behind = Number.parseInt(m[2] ?? "0", 10);
      }
    } else if (line.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI <path>
      const parts = line.split(" ");
      const xy = parts[1] ?? "..";
      const filePath = normalizePosixPath(parts.slice(8).join(" "));
      if (xy[0] && xy[0] !== ".") {
        staged.push(filePath);
      }
      if (xy[1] && xy[1] !== ".") {
        modified.push(filePath);
      }
    } else if (line.startsWith("2 ")) {
      // 2 XY sub mH mI mW hH hI Xscore <path>\t<origPath>
      const parts = line.split(" ");
      const xy = parts[1] ?? "..";
      const pathPart = parts.slice(9).join(" ");
      const tabIdx = pathPart.indexOf("\t");
      const filePath = normalizePosixPath(tabIdx >= 0 ? pathPart.slice(0, tabIdx) : pathPart);
      if (xy[0] && xy[0] !== ".") {
        staged.push(filePath);
      }
      if (xy[1] && xy[1] !== ".") {
        modified.push(filePath);
      }
    } else if (line.startsWith("u ")) {
      const parts = line.split(" ");
      const filePath = normalizePosixPath(parts.slice(10).join(" "));
      conflicts.push(filePath);
    } else if (line.startsWith("? ")) {
      untracked.push(normalizePosixPath(line.slice(2).trim()));
    }
  }

  return { branch, detached, upstream, ahead, behind, staged, modified, untracked, conflicts };
}

export async function runGitSummary(parsed: ParsedArgs): Promise<CommandResult<GitSummaryData>> {
  const loaded = loadProjectConfig(parsed.global.project, parsed.global.config);
  const limit = parsed.global.limit ?? loaded.config.limits.maxItems;

  const topRes = await execFileSafe("git", ["rev-parse", "--show-toplevel"], { cwd: loaded.projectRoot });
  if (!topRes.ok) {
    throw new RuntimeCommandError(`El directorio no es un repositorio Git valido: ${loaded.projectRoot}`);
  }
  const repoRoot = topRes.stdout.trim();

  const [statusRes, logRes, wtRes] = await Promise.all([
    execFileSafe("git", ["status", "--porcelain=v2", "--branch", "--untracked-files=all"], { cwd: repoRoot }),
    execFileSafe("git", ["log", "-1", "--format=%h%x1f%ci%x1f%s"], { cwd: repoRoot }),
    execFileSafe("git", ["worktree", "list", "--porcelain"], { cwd: repoRoot }),
  ]);

  if (!statusRes.ok) {
    throw new RuntimeCommandError(`Fallo al consultar git status: ${statusRes.stderr.trim()}`);
  }

  const st = parseGitStatusPorcelainV2(statusRes.stdout);
  let commit: GitSummaryData["commit"] = null;
  if (logRes.ok && logRes.stdout.trim().length > 0) {
    const [shortSha, date, subject] = logRes.stdout.trim().split("\x1f");
    if (shortSha) {
      commit = { shortSha, date: date ?? "", subject: subject ?? "" };
    }
  }

  const worktrees = wtRes.ok ? parseWorktreePorcelain(wtRes.stdout) : [];

  const uniqueAll = new Set([...st.staged, ...st.modified, ...st.untracked, ...st.conflicts]);
  const modules: Record<string, number> = {};
  for (const f of uniqueAll) {
    const mod = classifyModule(f, loaded.config.moduleGroups);
    modules[mod] = (modules[mod] ?? 0) + 1;
  }

  const truncated =
    st.staged.length > limit ||
    st.modified.length > limit ||
    st.untracked.length > limit ||
    st.conflicts.length > limit;

  const warnings: string[] = [];
  if (st.conflicts.length > 0) {
    warnings.push(`Hay ${st.conflicts.length} archivo(s) en conflicto de merge.`);
  }
  if (worktrees.length > 1) {
    warnings.push(`Hay ${worktrees.length} worktrees activos en este repositorio.`);
  }

  const data: GitSummaryData = {
    repoRoot,
    branch: st.branch,
    detached: st.detached,
    commit,
    remoteTracking: {
      upstream: st.upstream,
      ahead: st.ahead,
      behind: st.behind,
      offlineLocalMetadataOnly: true,
    },
    clean: uniqueAll.size === 0,
    counts: {
      staged: st.staged.length,
      modified: st.modified.length,
      untracked: st.untracked.length,
      conflicts: st.conflicts.length,
      totalChanged: uniqueAll.size,
    },
    modules,
    staged: st.staged.slice(0, limit),
    modified: st.modified.slice(0, limit),
    untracked: st.untracked.slice(0, limit),
    conflicts: st.conflicts.slice(0, limit),
    worktrees,
    truncated,
  };

  return {
    command: "git summary",
    ok: true,
    exitCode: EXIT_CODE.OK,
    projectRoot: repoRoot,
    warnings,
    truncated,
    data,
    formatCompactJson: () => ({
      branch: data.branch,
      head: data.commit?.shortSha ?? null,
      remote: data.remoteTracking.upstream
        ? `${data.remoteTracking.upstream} (+${data.remoteTracking.ahead}/-${data.remoteTracking.behind})`
        : null,
      counts: data.counts,
      modules: data.modules,
      worktrees: data.worktrees.length,
      ...(data.conflicts.length > 0 ? { conflicts: data.conflicts } : {}),
      ...(data.staged.length > 0 ? { staged: data.staged } : {}),
      ...(data.modified.length > 0 ? { modified: data.modified } : {}),
      ...(data.untracked.length > 0 ? { untracked: data.untracked } : {}),
    }),
    formatHuman: (compact) => {
      const remoteStr = data.remoteTracking.upstream
        ? `${data.remoteTracking.upstream} (+${data.remoteTracking.ahead}/-${data.remoteTracking.behind})`
        : "sin-upstream";
      if (compact) {
        const modStr = Object.entries(data.modules)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `${k}:${v}`)
          .join(",");
        const lines = [
          `GIT branch=${data.branch} head=${data.commit?.shortSha ?? "none"} remote=[${remoteStr}] wt=${data.worktrees.length}`,
          `CHANGES staged=${data.counts.staged} modified=${data.counts.modified} untracked=${data.counts.untracked} conflicts=${data.counts.conflicts} modules=[${modStr || "clean"}]`,
        ];
        if (data.conflicts.length > 0) {
          lines.push(`CONFLICTS ${data.conflicts.join(", ")}`);
        }
        return lines.join("\n");
      }

      const lines = [
        `Git Summary — ${data.repoRoot}`,
        `  Rama:      ${data.branch}${data.detached ? " (detached)" : ""}`,
        `  Commit:    ${data.commit ? `${data.commit.shortSha} (${data.commit.date}) ${data.commit.subject}` : "(sin commits)"}`,
        `  Remoto:    ${remoteStr} (solo referencia local, sin fetch)`,
        `  Estado:    ${data.clean ? "limpio" : `${data.counts.totalChanged} archivo(s) con cambios`}`,
        `             staged=${data.counts.staged}, modified=${data.counts.modified}, untracked=${data.counts.untracked}, conflicts=${data.counts.conflicts}`,
        `  Worktrees: ${data.worktrees.length}`,
      ];
      for (const wt of data.worktrees) {
        lines.push(`    - ${wt.path} [${wt.branch ?? "detached"} @ ${wt.head}]`);
      }
      const modEntries = Object.entries(data.modules).sort((a, b) => b[1] - a[1]);
      if (modEntries.length > 0) {
        lines.push(`  Modulos:   ${modEntries.map(([m, c]) => `${m}(${c})`).join(", ")}`);
      }
      if (data.staged.length > 0) {
        lines.push(`  Staged (${data.staged.length}/${data.counts.staged}): ${data.staged.join(", ")}`);
      }
      if (data.modified.length > 0) {
        lines.push(`  Modified (${data.modified.length}/${data.counts.modified}): ${data.modified.join(", ")}`);
      }
      if (data.untracked.length > 0) {
        lines.push(`  Untracked (${data.untracked.length}/${data.counts.untracked}): ${data.untracked.join(", ")}`);
      }
      if (data.conflicts.length > 0) {
        lines.push(`  Conflicts (${data.conflicts.length}/${data.counts.conflicts}): ${data.conflicts.join(", ")}`);
      }
      return lines.join("\n");
    },
  };
}
