import { classifyModule, loadProjectConfig } from "../core/config.ts";
import {
  execGitReadOnly,
  parseGitStatusPorcelainV2Z,
  resolveGitRepoRoot,
  type ParsedPorcelainV2,
  type StatusRenameEntry,
} from "../core/git.ts";
import { isSensitivePath, sanitizeExternalText } from "../core/security.ts";
import { EXIT_CODE, RuntimeCommandError, type CommandResult, type ParsedArgs } from "../core/types.ts";

export type { ParsedPorcelainV2, StatusRenameEntry };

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
    deleted: number;
    renamed: number;
    conflicts: number;
    sensitive: number;
    totalChanged: number;
  };
  modules: Record<string, number>;
  staged: string[];
  modified: string[];
  untracked: string[];
  deleted: string[];
  renames: StatusRenameEntry[];
  conflicts: string[];
  worktrees: WorktreeInfo[];
  truncated: boolean;
}

export { GIT_SUMMARY_HELP } from "./help.ts";

const DEFAULT_COMPACT_TOTAL_PATHS = 15;
const COMPACT_PATHS_MAX_BYTES = 2048;

function sanitizeDisplayPath(raw: string): string {
  return sanitizeExternalText(raw, { maxChars: 180, singleLine: true }).text;
}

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
        wtPath = sanitizeDisplayPath(line.slice("worktree ".length).trim());
      } else if (line.startsWith("HEAD ")) {
        head = line.slice("HEAD ".length).trim().slice(0, 8);
      } else if (line.startsWith("branch ")) {
        branch = sanitizeDisplayPath(line.slice("branch ".length).trim().replace(/^refs\/heads\//, ""));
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

interface CompactSectionInput {
  label: string;
  items: string[];
  totalCount: number;
}

/**
 * Formats prioritized path lines for `--compact` within deterministic item and byte budgets
 * so small/medium repos answer every agent question in 1 call while 100-file repos stay bounded.
 */
function formatCompactSections(
  sections: CompactSectionInput[],
  explicitLimit: number | undefined,
  defaultLimit: number,
): { lines: string[]; omittedTotal: number } {
  const nonEmpty = sections.filter((s) => s.items.length > 0);
  if (nonEmpty.length === 0) {
    return { lines: [], omittedTotal: 0 };
  }

  const totalBudget =
    explicitLimit !== undefined
      ? Math.min(Math.max(explicitLimit, 1) * nonEmpty.length, 100)
      : Math.min(defaultLimit, DEFAULT_COMPACT_TOTAL_PATHS);
  const perSectionCap = explicitLimit ?? totalBudget;

  // Phase 1: Reserve a small minimum per non-empty section so no category is starved to 0.
  const allocations = new Map<string, number>();
  let remaining = totalBudget;
  for (const sec of nonEmpty) {
    const reserve = Math.min(sec.items.length, perSectionCap, nonEmpty.length > 1 ? 2 : perSectionCap, remaining);
    allocations.set(sec.label, reserve);
    remaining -= reserve;
  }

  // Phase 2: Distribute remaining slots strictly in priority order.
  for (const sec of nonEmpty) {
    if (remaining <= 0) {
      break;
    }
    const current = allocations.get(sec.label) ?? 0;
    const room = Math.min(sec.items.length, perSectionCap) - current;
    if (room > 0) {
      const add = Math.min(room, remaining);
      allocations.set(sec.label, current + add);
      remaining -= add;
    }
  }

  const lines: string[] = [];
  let bytesUsed = 0;
  let omittedTotal = 0;

  for (const sec of nonEmpty) {
    const maxForSec = allocations.get(sec.label) ?? 0;
    const picked: string[] = [];
    for (let i = 0; i < Math.min(sec.items.length, maxForSec); i += 1) {
      const item = sec.items[i];
      if (!item) {
        continue;
      }
      const itemBytes = Buffer.byteLength(item, "utf8") + 2;
      if (picked.length > 0 && bytesUsed + itemBytes > COMPACT_PATHS_MAX_BYTES) {
        break;
      }
      picked.push(item);
      bytesUsed += itemBytes;
    }

    const omittedInSec = Math.max(0, sec.totalCount - picked.length);
    omittedTotal += omittedInSec;
    const suffix = omittedInSec > 0 ? ` ...+${omittedInSec} omitted` : "";
    lines.push(`${sec.label} (${picked.length}/${sec.totalCount}): ${picked.join(", ")}${suffix}`);
  }

  return { lines, omittedTotal };
}

export async function runGitSummary(parsed: ParsedArgs): Promise<CommandResult<GitSummaryData>> {
  const loaded = loadProjectConfig(parsed.global.project, parsed.global.config);
  const limit = parsed.global.limit ?? loaded.config.limits.maxItems;
  const repoRoot = await resolveGitRepoRoot(loaded.projectRoot);

  const [statusRes, logRes, wtRes] = await Promise.all([
    execGitReadOnly(["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"], { cwd: repoRoot }),
    execGitReadOnly(["log", "-1", "--format=%h%x1f%ci%x1f%s"], { cwd: repoRoot }),
    execGitReadOnly(["worktree", "list", "--porcelain"], { cwd: repoRoot }),
  ]);

  if (!statusRes.ok) {
    throw new RuntimeCommandError(`Fallo al consultar git status: ${statusRes.stderr.trim()}`);
  }

  const st = parseGitStatusPorcelainV2Z(statusRes.stdout);
  const safeBranch = sanitizeDisplayPath(st.branch);
  const safeUpstream = st.upstream ? sanitizeDisplayPath(st.upstream) : null;

  let commit: GitSummaryData["commit"] = null;
  if (logRes.ok && logRes.stdout.trim().length > 0) {
    const [shortSha, date, subject] = logRes.stdout.trim().split("\x1f");
    if (shortSha) {
      const safeSubject = sanitizeExternalText(subject ?? "", { maxChars: 160, singleLine: true }).text;
      commit = { shortSha, date: date ?? "", subject: safeSubject };
    }
  }

  const worktrees = wtRes.ok ? parseWorktreePorcelain(wtRes.stdout) : [];

  const uniqueAll = new Set([...st.staged, ...st.modified, ...st.untracked, ...st.conflicts]);
  const sensitiveSet = new Set<string>();
  for (const p of uniqueAll) {
    if (isSensitivePath(p)) {
      sensitiveSet.add(p);
    }
  }
  for (const r of st.renames) {
    if (isSensitivePath(r.from) || isSensitivePath(r.to)) {
      sensitiveSet.add(r.to);
    }
  }

  const modules: Record<string, number> = {};
  for (const f of uniqueAll) {
    const mod = classifyModule(f, loaded.config.moduleGroups);
    modules[mod] = (modules[mod] ?? 0) + 1;
  }

  // Protect sensitive paths from being exposed in file listings while preserving accurate counts and conflict visibility.
  const filterAndSanitize = (paths: string[]): string[] =>
    paths.filter((p) => !isSensitivePath(p)).map(sanitizeDisplayPath);

  const safeStagedAll = filterAndSanitize(st.staged);
  const safeModifiedAll = filterAndSanitize(st.modified);
  const safeUntrackedAll = filterAndSanitize(st.untracked);
  const safeDeletedAll = filterAndSanitize(st.deleted);
  const safeRenamesAll: StatusRenameEntry[] = st.renames
    .filter((r) => !isSensitivePath(r.from) && !isSensitivePath(r.to))
    .map((r) => ({ from: sanitizeDisplayPath(r.from), to: sanitizeDisplayPath(r.to) }));
  const safeConflictsAll = st.conflicts.map((p) => (isSensitivePath(p) ? "[sensitive-conflict]" : sanitizeDisplayPath(p)));

  const truncated =
    safeStagedAll.length > limit ||
    safeModifiedAll.length > limit ||
    safeUntrackedAll.length > limit ||
    safeDeletedAll.length > limit ||
    safeRenamesAll.length > limit ||
    safeConflictsAll.length > limit;

  const warnings: string[] = [];
  if (st.conflicts.length > 0) {
    warnings.push(`Hay ${st.conflicts.length} archivo(s) en conflicto de merge.`);
  }
  if (sensitiveSet.size > 0) {
    warnings.push(`Se protegieron ${sensitiveSet.size} ruta(s) sensible(s) omitiendolas del listado.`);
  }
  if (worktrees.length > 1) {
    warnings.push(`Hay ${worktrees.length} worktrees activos en este repositorio.`);
  }

  const data: GitSummaryData = {
    repoRoot,
    branch: safeBranch,
    detached: st.detached,
    commit,
    remoteTracking: {
      upstream: safeUpstream,
      ahead: st.ahead,
      behind: st.behind,
      offlineLocalMetadataOnly: true,
    },
    clean: uniqueAll.size === 0,
    counts: {
      staged: st.staged.length,
      modified: st.modified.length,
      untracked: st.untracked.length,
      deleted: st.deleted.length,
      renamed: st.renames.length,
      conflicts: st.conflicts.length,
      sensitive: sensitiveSet.size,
      totalChanged: uniqueAll.size,
    },
    modules,
    staged: safeStagedAll.slice(0, limit),
    modified: safeModifiedAll.slice(0, limit),
    untracked: safeUntrackedAll.slice(0, limit),
    deleted: safeDeletedAll.slice(0, limit),
    renames: safeRenamesAll.slice(0, limit),
    conflicts: safeConflictsAll.slice(0, limit),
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
      clean: data.clean,
      remote: data.remoteTracking.upstream
        ? `${data.remoteTracking.upstream} (+${data.remoteTracking.ahead}/-${data.remoteTracking.behind})`
        : null,
      counts: data.counts,
      modules: data.modules,
      worktrees: data.worktrees.length,
      ...(data.conflicts.length > 0 ? { conflicts: data.conflicts } : {}),
      ...(data.renames.length > 0 ? { renames: data.renames } : {}),
      ...(data.deleted.length > 0 ? { deleted: data.deleted } : {}),
      ...(data.staged.length > 0 ? { staged: data.staged } : {}),
      ...(data.modified.length > 0 ? { modified: data.modified } : {}),
      ...(data.untracked.length > 0 ? { untracked: data.untracked } : {}),
    }),
    formatHuman: (compact) => {
      const remoteStr = data.remoteTracking.upstream
        ? `${data.remoteTracking.upstream} (+${data.remoteTracking.ahead}/-${data.remoteTracking.behind})`
        : "sin-upstream";

      if (compact) {
        if (data.clean) {
          return `GIT branch=${data.branch} head=${data.commit?.shortSha ?? "none"} state=clean remote=[${remoteStr}] wt=${data.worktrees.length}`;
        }

        const state = data.counts.conflicts > 0 ? "conflicts" : "dirty";
        const modStr = Object.entries(data.modules)
          .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
          .map(([k, v]) => `${k}:${v}`)
          .join(",");

        const lines = [
          `GIT branch=${data.branch} head=${data.commit?.shortSha ?? "none"} state=${state} remote=[${remoteStr}] wt=${data.worktrees.length}`,
          `CHANGES staged=${data.counts.staged} unstaged=${data.counts.modified} untracked=${data.counts.untracked} deleted=${data.counts.deleted} renamed=${data.counts.renamed} conflicts=${data.counts.conflicts}${data.counts.sensitive > 0 ? ` sensitive=${data.counts.sensitive}` : ""} modules=[${modStr}]`,
        ];

        const sectionRes = formatCompactSections(
          [
            { label: "CONFLICTS", items: safeConflictsAll, totalCount: data.counts.conflicts },
            {
              label: "RENAMED",
              items: safeRenamesAll.map((r) => `${r.from} -> ${r.to}`),
              totalCount: safeRenamesAll.length,
            },
            { label: "DELETED", items: safeDeletedAll, totalCount: safeDeletedAll.length },
            { label: "STAGED", items: safeStagedAll, totalCount: safeStagedAll.length },
            { label: "UNSTAGED", items: safeModifiedAll, totalCount: safeModifiedAll.length },
            { label: "UNTRACKED", items: safeUntrackedAll, totalCount: safeUntrackedAll.length },
          ],
          parsed.global.limit,
          limit,
        );

        lines.push(...sectionRes.lines);
        if (data.counts.sensitive > 0) {
          lines.push(`SENSITIVE_PROTECTED ${data.counts.sensitive}`);
        }
        if (sectionRes.omittedTotal > 0) {
          lines.push(`TRUNCATED omitted=${sectionRes.omittedTotal}`);
        }
        return lines.join("\n");
      }

      const lines = [
        `Git Summary — ${data.repoRoot}`,
        `  Rama:      ${data.branch}${data.detached ? " (detached)" : ""}`,
        `  Commit:    ${data.commit ? `${data.commit.shortSha} (${data.commit.date}) ${data.commit.subject}` : "(sin commits)"}`,
        `  Remoto:    ${remoteStr} (solo referencia local, sin fetch)`,
        `  Estado:    ${data.clean ? "limpio" : `${data.counts.totalChanged} archivo(s) con cambios`}`,
        `             staged=${data.counts.staged}, unstaged=${data.counts.modified}, untracked=${data.counts.untracked}, deleted=${data.counts.deleted}, renamed=${data.counts.renamed}, conflicts=${data.counts.conflicts}${data.counts.sensitive > 0 ? `, sensitive=${data.counts.sensitive}` : ""}`,
        `  Worktrees: ${data.worktrees.length}`,
      ];
      for (const wt of data.worktrees) {
        lines.push(`    - ${wt.path} [${wt.branch ?? "detached"} @ ${wt.head}]`);
      }
      const modEntries = Object.entries(data.modules).sort(
        (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
      );
      if (modEntries.length > 0) {
        lines.push(`  Modulos:   ${modEntries.map(([m, c]) => `${m}(${c})`).join(", ")}`);
      }
      if (data.conflicts.length > 0) {
        lines.push(`  Conflicts (${data.conflicts.length}/${data.counts.conflicts}): ${data.conflicts.join(", ")}`);
      }
      if (data.renames.length > 0) {
        lines.push(
          `  Renamed (${data.renames.length}/${safeRenamesAll.length}): ${data.renames.map((r) => `${r.from} -> ${r.to}`).join(", ")}`,
        );
      }
      if (data.deleted.length > 0) {
        lines.push(`  Deleted (${data.deleted.length}/${safeDeletedAll.length}): ${data.deleted.join(", ")}`);
      }
      if (data.staged.length > 0) {
        lines.push(`  Staged (${data.staged.length}/${safeStagedAll.length}): ${data.staged.join(", ")}`);
      }
      if (data.modified.length > 0) {
        lines.push(`  Modified (${data.modified.length}/${safeModifiedAll.length}): ${data.modified.join(", ")}`);
      }
      if (data.untracked.length > 0) {
        lines.push(`  Untracked (${data.untracked.length}/${safeUntrackedAll.length}): ${data.untracked.join(", ")}`);
      }
      if (data.counts.sensitive > 0) {
        lines.push(`  Sensibles: ${data.counts.sensitive} ruta(s) protegida(s) omitida(s) del listado`);
      }
      return lines.join("\n");
    },
  };
}
