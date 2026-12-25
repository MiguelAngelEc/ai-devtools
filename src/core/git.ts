import { LIMITS } from "./limits.ts";
import { execFileSafe, type ExecSafeResult } from "./security.ts";
import { RuntimeCommandError } from "./types.ts";

export interface GitExecOptions {
  cwd: string;
  timeoutMs?: number;
  maxBuffer?: number;
  /**
   * When true, passes Git's global `--literal-pathspecs` flag so exact paths
   * after `--` (e.g. `informe[12].txt`, `routes/[id]/page.ts`) are never
   * interpreted as glob patterns.
   */
  literalPathspecs?: boolean;
}

export interface StatusRenameEntry {
  from: string;
  to: string;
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
  deleted: string[];
  renames: StatusRenameEntry[];
  conflicts: string[];
}

export interface NumstatEntry {
  path: string;
  previousPath?: string;
  insertions: number;
  deletions: number;
  binary: boolean;
}

export interface CommitRefInspection {
  exists: boolean;
  sha?: string;
  parentSha?: string | null;
  isRoot?: boolean;
}

/**
 * Executes a read-only Git query with GIT_OPTIONAL_LOCKS=0 so Git never takes
 * optional index locks or rewrites .git/index while inspecting a repository.
 */
export async function execGitReadOnly(args: string[], options: GitExecOptions): Promise<ExecSafeResult> {
  const finalArgs = options.literalPathspecs ? ["--literal-pathspecs", ...args] : args;
  return execFileSafe("git", finalArgs, {
    cwd: options.cwd,
    timeoutMs: options.timeoutMs ?? 8000,
    maxBuffer: options.maxBuffer ?? LIMITS.subprocess.defaultMaxBufferBytes,
    env: {
      ...process.env,
      GIT_OPTIONAL_LOCKS: "0",
    },
  });
}

export async function resolveGitRepoRoot(projectRoot: string): Promise<string> {
  const topRes = await execGitReadOnly(["rev-parse", "--show-toplevel"], { cwd: projectRoot });
  if (!topRes.ok || !topRes.stdout.trim()) {
    throw new RuntimeCommandError(`El directorio no es un repositorio Git valido: ${projectRoot}`);
  }
  return topRes.stdout.trim();
}

export async function inspectCommitRef(repoRoot: string, ref: string): Promise<CommitRefInspection> {
  const res = await execGitReadOnly(["rev-list", "--parents", "-n", "1", ref], { cwd: repoRoot });
  if (!res.ok) {
    return { exists: false };
  }
  const firstLine = res.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!firstLine) {
    return { exists: false };
  }
  const shas = firstLine.split(/\s+/).filter(Boolean);
  const sha = shas[0];
  if (!sha) {
    return { exists: false };
  }
  return {
    exists: true,
    sha,
    parentSha: shas[1] ?? null,
    isRoot: shas.length === 1,
  };
}

function splitNulTokens(raw: string): string[] {
  if (!raw) {
    return [];
  }
  const tokens = raw.split("\0");
  if (tokens.length > 0 && tokens[tokens.length - 1] === "") {
    tokens.pop();
  }
  return tokens;
}

function extractFieldAfterSpaces(record: string, spaceCount: number): string {
  let idx = -1;
  for (let n = 0; n < spaceCount; n += 1) {
    idx = record.indexOf(" ", idx + 1);
    if (idx === -1) {
      return "";
    }
  }
  return record.slice(idx + 1);
}

/**
 * Parses `git status --porcelain=v2 --branch --untracked-files=all -z`.
 * In `-z` mode, Git outputs raw UTF-8 POSIX paths without C-quoting and puts
 * rename/copy entries as `<destPath>\0<origPath>\0` (dest first, orig second).
 */
export function parseGitStatusPorcelainV2Z(raw: string): ParsedPorcelainV2 {
  let branch = "(unknown)";
  let detached = false;
  let upstream: string | null = null;
  let ahead = 0;
  let behind = 0;
  const staged: string[] = [];
  const modified: string[] = [];
  const untracked: string[] = [];
  const deletedSet = new Set<string>();
  const renames: StatusRenameEntry[] = [];
  const conflicts: string[] = [];

  const tokens = splitNulTokens(raw);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) {
      continue;
    }

    if (token.startsWith("# branch.head ")) {
      const val = token.slice("# branch.head ".length).trim();
      if (val === "(detached)") {
        detached = true;
        branch = "(detached)";
      } else {
        branch = val;
      }
    } else if (token.startsWith("# branch.upstream ")) {
      upstream = token.slice("# branch.upstream ".length).trim();
    } else if (token.startsWith("# branch.ab ")) {
      const m = /\+(\d+)\s+-(\d+)/.exec(token);
      if (m) {
        ahead = Number.parseInt(m[1] ?? "0", 10);
        behind = Number.parseInt(m[2] ?? "0", 10);
      }
    } else if (token.startsWith("1 ")) {
      // 1 XY sub mH mI mW hH hI <path>
      const xy = token.slice(2, 4);
      const filePath = extractFieldAfterSpaces(token, 8);
      if (filePath) {
        if (xy[0] && xy[0] !== ".") {
          staged.push(filePath);
        }
        if (xy[1] && xy[1] !== ".") {
          modified.push(filePath);
        }
        if (xy[0] === "D" || xy[1] === "D") {
          deletedSet.add(filePath);
        }
      }
    } else if (token.startsWith("2 ")) {
      // 2 XY sub mH mI mW hH hI Xscore <destPath>\0<origPath>\0
      const xy = token.slice(2, 4);
      const destPath = extractFieldAfterSpaces(token, 9);
      // Capture and consume the paired <origPath> NUL token so rename provenance is preserved.
      const origPath = i + 1 < tokens.length ? (tokens[i + 1] ?? "") : "";
      if (i + 1 < tokens.length) {
        i += 1;
      }
      if (destPath) {
        if (origPath) {
          renames.push({ from: origPath, to: destPath });
        }
        if (xy[0] && xy[0] !== ".") {
          staged.push(destPath);
        }
        if (xy[1] && xy[1] !== ".") {
          modified.push(destPath);
        }
        if (xy[0] === "D" || xy[1] === "D") {
          deletedSet.add(destPath);
        }
      }
    } else if (token.startsWith("u ")) {
      // u XY sub m1 m2 m3 mW h1 h2 h3 <path>
      const filePath = extractFieldAfterSpaces(token, 10);
      if (filePath) {
        conflicts.push(filePath);
      }
    } else if (token.startsWith("? ")) {
      const filePath = token.slice(2);
      if (filePath) {
        untracked.push(filePath);
      }
    }
  }

  const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  staged.sort(cmpStr);
  modified.sort(cmpStr);
  untracked.sort(cmpStr);
  conflicts.sort(cmpStr);
  const deleted = [...deletedSet].sort(cmpStr);
  renames.sort((a, b) => cmpStr(a.to, b.to) || cmpStr(a.from, b.from));

  return { branch, detached, upstream, ahead, behind, staged, modified, untracked, deleted, renames, conflicts };
}

/**
 * Parses `git diff --numstat -z` and `git diff-tree --numstat -z`.
 * In `-z` mode, normal entries are `<ins>\t<del>\t<path>\0`, whereas rename/copy
 * entries are `<ins>\t<del>\t\0<origPath>\0<destPath>\0` (orig first, dest second).
 */
export function parseGitNumstatZ(raw: string): NumstatEntry[] {
  const rows: NumstatEntry[] = [];
  const tokens = splitNulTokens(raw);

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    const firstTab = token.indexOf("\t");
    if (firstTab === -1) {
      continue;
    }
    const secondTab = token.indexOf("\t", firstTab + 1);
    if (secondTab === -1) {
      continue;
    }

    const insRaw = token.slice(0, firstTab);
    const delRaw = token.slice(firstTab + 1, secondTab);
    const rest = token.slice(secondTab + 1);
    const binary = insRaw === "-" || delRaw === "-";
    const insertions = binary ? 0 : Number.parseInt(insRaw, 10) || 0;
    const deletions = binary ? 0 : Number.parseInt(delRaw, 10) || 0;

    if (rest === "") {
      // Rename or copy: followed by <origPath>\0<destPath>\0
      const origPath = tokens[i + 1] ?? "";
      const destPath = tokens[i + 2] ?? "";
      i += 2;
      if (destPath) {
        rows.push({
          path: destPath,
          ...(origPath ? { previousPath: origPath } : {}),
          insertions,
          deletions,
          binary,
        });
      }
    } else {
      rows.push({
        path: rest,
        insertions,
        deletions,
        binary,
      });
    }
  }

  return rows;
}

export function parseNulPathList(raw: string): string[] {
  return splitNulTokens(raw).filter((p) => p.length > 0);
}
