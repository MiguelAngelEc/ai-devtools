import fs from "node:fs";
import path from "node:path";
import { getBoolFlag, getStringArrayFlag, getStringFlag } from "../core/args.ts";
import { classifyModule, loadProjectConfig } from "../core/config.ts";
import { readFileBounded } from "../core/fs.ts";
import { estimateApproxTokens, truncateUtf8 } from "../core/output.ts";
import {
  execFileSafe,
  isBinaryPath,
  isPathInExcludedDir,
  isSensitivePath,
  normalizePosixPath,
  redactSecrets,
  resolveSafeProjectPath,
} from "../core/security.ts";
import {
  CliUsageError,
  EXIT_CODE,
  RuntimeCommandError,
  type CommandResult,
  type ParsedArgs,
  type TokenEstimate,
} from "../core/types.ts";

export type DiffMode = "unstaged" | "staged" | "all" | "commit";

export interface ModuleDiffStat {
  module: string;
  files: number;
  insertions: number;
  deletions: number;
}

export interface DiffFileStat {
  path: string;
  module: string;
  insertions: number;
  deletions: number;
  binary: boolean;
  included: boolean;
}

export interface OmittedItem {
  path: string;
  reason:
    | "sensitive"
    | "binary"
    | "excluded_dir"
    | "file_limit"
    | "size_limit"
    | "untracked_not_included"
    | "unsafe_path_or_symlink";
}

export interface GitDiffData {
  mode: DiffMode;
  ref: string | null;
  statOnly: boolean;
  includeUntracked: boolean;
  totals: {
    filesChanged: number;
    filesIncluded: number;
    filesOmitted: number;
    insertions: number;
    deletions: number;
  };
  modules: ModuleDiffStat[];
  files: DiffFileStat[];
  omitted: OmittedItem[];
  redactionsCount: number;
  diffBytes: number;
  omittedBytes: number;
  truncated: boolean;
  tokenEstimate: TokenEstimate;
  diff: string;
}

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

function validateGitRef(ref: string, flagName: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\0\r\n\s]/.test(trimmed)) {
    throw new CliUsageError(`Referencia Git no valida en --${flagName}: '${ref}'.`);
  }
  return trimmed;
}

function parseNumstat(raw: string): Array<{ path: string; insertions: number; deletions: number; binary: boolean }> {
  const rows: Array<{ path: string; insertions: number; deletions: number; binary: boolean }> = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }
    const parts = line.split("\t");
    if (parts.length < 3) {
      continue;
    }
    const insRaw = parts[0] ?? "0";
    const delRaw = parts[1] ?? "0";
    const filePath = normalizePosixPath(parts.slice(2).join("\t"));
    const binary = insRaw === "-" || delRaw === "-";
    rows.push({
      path: filePath,
      insertions: binary ? 0 : Number.parseInt(insRaw, 10) || 0,
      deletions: binary ? 0 : Number.parseInt(delRaw, 10) || 0,
      binary,
    });
  }
  return rows;
}

function matchesSelection(filePath: string, selectedFilters: string[]): boolean {
  if (selectedFilters.length === 0) {
    return true;
  }
  const norm = normalizePosixPath(filePath);
  return selectedFilters.some((f) => {
    const clean = normalizePosixPath(f).replace(/\/+$/, "");
    return norm === clean || norm.startsWith(`${clean}/`);
  });
}

export async function runGitDiff(parsed: ParsedArgs): Promise<CommandResult<GitDiffData>> {
  const loaded = loadProjectConfig(parsed.global.project, parsed.global.config);
  const topRes = await execFileSafe("git", ["rev-parse", "--show-toplevel"], { cwd: loaded.projectRoot });
  if (!topRes.ok) {
    throw new RuntimeCommandError(`El directorio no es un repositorio Git valido: ${loaded.projectRoot}`);
  }
  const repoRoot = topRes.stdout.trim();

  const commitRef = getStringFlag(parsed, "commit");
  const rangeRef = getStringFlag(parsed, "range");
  const rawMode = getStringFlag(parsed, "mode");
  const statOnly = getBoolFlag(parsed, "stat-only");
  const includeUntracked = getBoolFlag(parsed, "include-untracked");
  const selectedFilters = [...getStringArrayFlag(parsed, "files"), ...getStringArrayFlag(parsed, "path")];

  for (const filter of selectedFilters) {
    if (filter.startsWith("-")) {
      throw new CliUsageError(`Filtro de archivo no puede comenzar con '-': '${filter}'.`);
    }
  }

  let mode: DiffMode = "unstaged";
  if (rawMode) {
    if (rawMode !== "unstaged" && rawMode !== "staged" && rawMode !== "all" && rawMode !== "commit") {
      throw new CliUsageError(`Modo invalido en --mode: '${rawMode}'. Usa unstaged|staged|all|commit.`);
    }
    mode = rawMode;
  }
  if (commitRef || rangeRef) {
    mode = "commit";
  }

  let refLabel: string | null = null;
  let baseDiffArgs: string[] = [];

  if (mode === "staged") {
    baseDiffArgs = ["diff", "--cached"];
  } else if (mode === "unstaged") {
    baseDiffArgs = ["diff"];
  } else if (mode === "all") {
    // Check if HEAD exists; if unborn branch, fall back to cached.
    const headCheck = await execFileSafe("git", ["rev-parse", "--verify", "HEAD"], { cwd: repoRoot });
    baseDiffArgs = headCheck.ok ? ["diff", "HEAD"] : ["diff", "--cached"];
  } else {
    if (rangeRef) {
      const safeRange = validateGitRef(rangeRef, "range");
      refLabel = safeRange;
      baseDiffArgs = ["diff", safeRange];
    } else if (commitRef) {
      const safeCommit = validateGitRef(commitRef, "commit");
      refLabel = safeCommit;
      baseDiffArgs = ["diff", `${safeCommit}^`, safeCommit];
    } else {
      refLabel = "HEAD";
      baseDiffArgs = ["diff", "HEAD~1", "HEAD"];
    }
  }

  const fileLimit = parsed.global.limit ?? loaded.config.limits.maxItems;
  const maxDiffBytes =
    parsed.global.maxBytes ??
    (parsed.global.compact
      ? Math.min(loaded.config.limits.maxDiffBytes, 12_288)
      : loaded.config.limits.maxDiffBytes);

  let numstatRes = await execFileSafe("git", [...baseDiffArgs, "--numstat"], { cwd: repoRoot });
  // Handle root commit when inspecting a single commit without parent.
  if (!numstatRes.ok && mode === "commit" && commitRef && !rangeRef) {
    const safeCommit = validateGitRef(commitRef, "commit");
    baseDiffArgs = ["diff-tree", "--no-commit-id", "-r", "--root", safeCommit];
    numstatRes = await execFileSafe("git", [...baseDiffArgs, "--numstat"], { cwd: repoRoot });
  }
  if (!numstatRes.ok) {
    throw new RuntimeCommandError(`Fallo al ejecutar git diff: ${numstatRes.stderr.trim()}`);
  }

  const rawTrackedRows = parseNumstat(numstatRes.stdout).filter((r) => matchesSelection(r.path, selectedFilters));

  const omitted: OmittedItem[] = [];
  const files: DiffFileStat[] = [];
  const allowedTrackedPaths: string[] = [];
  const warnings: string[] = [];

  for (const row of rawTrackedRows) {
    const mod = classifyModule(row.path, loaded.config.moduleGroups);
    if (isSensitivePath(row.path)) {
      omitted.push({ path: row.path, reason: "sensitive" });
      files.push({ ...row, module: mod, included: false });
      continue;
    }
    if (isPathInExcludedDir(row.path, loaded.config.excludedDirs)) {
      omitted.push({ path: row.path, reason: "excluded_dir" });
      files.push({ ...row, module: mod, included: false });
      continue;
    }
    if (row.binary || isBinaryPath(row.path)) {
      omitted.push({ path: row.path, reason: "binary" });
      files.push({ ...row, module: mod, binary: true, included: false });
      continue;
    }
    if (allowedTrackedPaths.length >= fileLimit) {
      omitted.push({ path: row.path, reason: "file_limit" });
      files.push({ ...row, module: mod, included: false });
      continue;
    }
    allowedTrackedPaths.push(row.path);
    files.push({ ...row, module: mod, included: !statOnly });
  }

  // Handle untracked files safely (never auto-include content without --include-untracked).
  const untrackedSnippets: string[] = [];
  let redactionsCount = 0;

  if (mode === "unstaged" || mode === "all") {
    const untrackedRes = await execFileSafe("git", ["ls-files", "--others", "--exclude-standard"], { cwd: repoRoot });
    if (untrackedRes.ok) {
      const untrackedPaths = untrackedRes.stdout
        .split(/\r?\n/)
        .map((p) => normalizePosixPath(p.trim()))
        .filter((p) => p.length > 0 && matchesSelection(p, selectedFilters));

      for (const relPath of untrackedPaths) {
        const mod = classifyModule(relPath, loaded.config.moduleGroups);
        if (isSensitivePath(relPath)) {
          omitted.push({ path: relPath, reason: "sensitive" });
          continue;
        }
        if (isPathInExcludedDir(relPath, loaded.config.excludedDirs)) {
          omitted.push({ path: relPath, reason: "excluded_dir" });
          continue;
        }
        if (isBinaryPath(relPath)) {
          omitted.push({ path: relPath, reason: "binary" });
          continue;
        }
        if (!includeUntracked) {
          omitted.push({ path: relPath, reason: "untracked_not_included" });
          continue;
        }
        if (allowedTrackedPaths.length + untrackedSnippets.length >= fileLimit) {
          omitted.push({ path: relPath, reason: "file_limit" });
          continue;
        }
        try {
          const safeFull = resolveSafeProjectPath(repoRoot, relPath, { mustExist: true });
          const stat = fs.lstatSync(path.resolve(repoRoot, relPath));
          if (stat.isSymbolicLink()) {
            omitted.push({ path: relPath, reason: "unsafe_path_or_symlink" });
            continue;
          }
          const bounded = readFileBounded(repoRoot, safeFull, loaded.config.limits.maxFileBytes);
          if (bounded.isBinary) {
            omitted.push({ path: relPath, reason: "binary" });
            continue;
          }
          const redacted = redactSecrets(bounded.content);
          redactionsCount += redacted.redactionsCount;
          const lines = redacted.text.split(/\r?\n/);
          files.push({
            path: relPath,
            module: mod,
            insertions: lines.length,
            deletions: 0,
            binary: false,
            included: !statOnly,
          });
          if (!statOnly) {
            const addedBody = lines.map((l) => `+${l}`).join("\n");
            const truncNote = bounded.truncated ? `\n+[archivo nuevo truncado en ${bounded.readBytes}/${bounded.totalBytes} bytes]` : "";
            untrackedSnippets.push(`diff --git a/${relPath} b/${relPath}\nnew file\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${addedBody}${truncNote}`);
          }
        } catch {
          omitted.push({ path: relPath, reason: "unsafe_path_or_symlink" });
        }
      }
    }
  }

  let rawDiffCombined = "";
  if (!statOnly && allowedTrackedPaths.length > 0) {
    const patchArgs =
      baseDiffArgs[0] === "diff-tree"
        ? [...baseDiffArgs, "-p", "--no-color", "--", ...allowedTrackedPaths]
        : [...baseDiffArgs, "--no-color", "--unified=3", "--", ...allowedTrackedPaths];

    const patchRes = await execFileSafe("git", patchArgs, {
      cwd: repoRoot,
      maxBuffer: Math.max(4 * 1024 * 1024, maxDiffBytes * 4),
    });
    if (!patchRes.ok) {
      throw new RuntimeCommandError(`Fallo al obtener el diff de los archivos seleccionados: ${patchRes.stderr.trim()}`);
    }
    const redactedPatch = redactSecrets(patchRes.stdout);
    redactionsCount += redactedPatch.redactionsCount;
    rawDiffCombined = redactedPatch.text;
  }

  if (!statOnly && untrackedSnippets.length > 0) {
    rawDiffCombined = rawDiffCombined
      ? `${rawDiffCombined.trimEnd()}\n${untrackedSnippets.join("\n")}\n`
      : `${untrackedSnippets.join("\n")}\n`;
  }

  const cut = truncateUtf8(rawDiffCombined, maxDiffBytes);
  const diffText = cut.text;
  const diffBytes = Buffer.byteLength(diffText, "utf8");
  const truncated = cut.truncated || omitted.some((o) => o.reason === "file_limit" || o.reason === "size_limit");

  if (cut.truncated) {
    warnings.push(`Diff truncado en ${diffBytes} bytes (${cut.omittedBytes} bytes omitidos por --max-bytes=${maxDiffBytes}).`);
  }
  if (redactionsCount > 0) {
    warnings.push(`Se redactaron ${redactionsCount} posible(s) secreto(s) en la salida del diff.`);
  }
  const sensitiveCount = omitted.filter((o) => o.reason === "sensitive").length;
  if (sensitiveCount > 0) {
    warnings.push(`Se excluyeron ${sensitiveCount} archivo(s) sensible(s) del diff.`);
  }

  // Module stats summary
  const moduleMap = new Map<string, ModuleDiffStat>();
  let totalInsertions = 0;
  let totalDeletions = 0;

  for (const f of files) {
    totalInsertions += f.insertions;
    totalDeletions += f.deletions;
    const existing = moduleMap.get(f.module);
    if (existing) {
      existing.files += 1;
      existing.insertions += f.insertions;
      existing.deletions += f.deletions;
    } else {
      moduleMap.set(f.module, {
        module: f.module,
        files: 1,
        insertions: f.insertions,
        deletions: f.deletions,
      });
    }
  }

  const modules = [...moduleMap.values()].sort((a, b) => b.insertions + b.deletions - (a.insertions + a.deletions));
  const filesIncluded = files.filter((f) => f.included).length;

  const data: GitDiffData = {
    mode,
    ref: refLabel,
    statOnly,
    includeUntracked,
    totals: {
      filesChanged: files.length,
      filesIncluded,
      filesOmitted: omitted.length,
      insertions: totalInsertions,
      deletions: totalDeletions,
    },
    modules,
    files,
    omitted,
    redactionsCount,
    diffBytes,
    omittedBytes: cut.omittedBytes,
    truncated,
    tokenEstimate: estimateApproxTokens(diffBytes),
    diff: diffText,
  };

  return {
    command: "git diff",
    ok: true,
    exitCode: EXIT_CODE.OK,
    projectRoot: repoRoot,
    warnings,
    truncated,
    data,
    formatCompactJson: () => ({
      mode: data.mode,
      ...(data.ref ? { ref: data.ref } : {}),
      totals: data.totals,
      modules: data.modules,
      ...(data.omitted.length > 0 ? { omitted: data.omitted } : {}),
      redactions: data.redactionsCount,
      bytes: data.diffBytes,
      omittedBytes: data.omittedBytes,
      approxTokens: data.tokenEstimate.approxTokens,
      tokenMethod: data.tokenEstimate.method,
      ...(data.statOnly ? {} : { diff: data.diff }),
    }),
    formatHuman: (compact) => {
      const modLine =
        data.modules.map((m) => `${m.module}(${m.files}f +${m.insertions}/-${m.deletions})`).join(", ") || "none";
      const header = [
        `DIFF mode=${data.mode}${data.ref ? ` ref=${data.ref}` : ""} files=${data.totals.filesIncluded}/${data.totals.filesChanged} (+${data.totals.insertions}/-${data.totals.deletions}) bytes=${data.diffBytes} ~tok=${data.tokenEstimate.approxTokens} (${data.tokenEstimate.method})`,
        `MODULES ${modLine}`,
      ];
      if (data.omitted.length > 0) {
        const omittedCompact = data.omitted
          .slice(0, 15)
          .map((o) => `${o.path}[${o.reason}]`)
          .join(", ");
        const more = data.omitted.length > 15 ? ` ...+${data.omitted.length - 15}` : "";
        header.push(`OMITTED (${data.omitted.length}): ${omittedCompact}${more}`);
      }
      if (data.redactionsCount > 0) {
        header.push(`REDACTIONS ${data.redactionsCount}`);
      }
      if (data.truncated && data.omittedBytes > 0) {
        header.push(`TRUNCATED omittedBytes=${data.omittedBytes}`);
      }
      if (data.statOnly || !data.diff) {
        if (!compact && data.files.length > 0) {
          header.push("FILES:");
          for (const f of data.files) {
            header.push(`  - ${f.path} (+${f.insertions}/-${f.deletions})${f.included ? "" : " [omitted]"}`);
          }
        }
        return header.join("\n");
      }
      return `${header.join("\n")}\n---\n${data.diff}`;
    },
  };
}
