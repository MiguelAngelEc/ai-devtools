import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPathInsideRoot, isSafeWindowsBatchPath } from "./security.ts";

export type ResolveExecutableStatus = "found" | "absent" | "disallowed_path";

export interface ResolvedExecutable {
  status: ResolveExecutableStatus;
  path: string | null;
  kind: "direct" | "windows_batch" | null;
  reason?: string;
}

export interface PathResolverOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  projectRoot?: string;
  platform?: NodeJS.Platform;
}

export interface PathResolver {
  resolve(toolName: string): ResolvedExecutable;
  readonly stats: {
    scannedDirs: number;
    skippedDuplicates: number;
    blockedProjectDirs: number;
    cacheHits: number;
  };
}

const WINDOWS_ALLOWED_EXTS = new Set([".com", ".exe", ".bat", ".cmd"]);
const DEFAULT_WINDOWS_PATHEXT = [".com", ".exe", ".bat", ".cmd"];

function getEnvVar(env: NodeJS.ProcessEnv, key: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") {
    return env[key];
  }
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) {
      return v;
    }
  }
  return undefined;
}

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function normalizeDirKey(dirPath: string, platform: NodeJS.Platform): string {
  const cleaned = path.resolve(dirPath).replace(/[\\/]+$/, "");
  return platform === "win32" ? cleaned.toLowerCase() : cleaned;
}

function parseWindowsPathext(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") {
    return [...DEFAULT_WINDOWS_PATHEXT];
  }
  const seen = new Set<string>();
  const exts: string[] = [];
  for (const part of raw.split(";")) {
    const trimmed = part.trim().toLowerCase();
    if (!trimmed) {
      continue;
    }
    const normalized = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
    if (WINDOWS_ALLOWED_EXTS.has(normalized) && !seen.has(normalized)) {
      seen.add(normalized);
      exts.push(normalized);
    }
  }
  return exts;
}

function isBlockedProjectDir(
  candidateRealDir: string,
  blockedRoots: { realPath: string; exactOnly: boolean }[],
  platform: NodeJS.Platform,
): boolean {
  const candNorm = normalizeDirKey(candidateRealDir, platform);
  for (const root of blockedRoots) {
    const rootNorm = normalizeDirKey(root.realPath, platform);
    if (candNorm === rootNorm) {
      return true;
    }
    if (!root.exactOnly && isPathInsideRoot(root.realPath, candidateRealDir)) {
      return true;
    }
  }
  return false;
}

interface ScannedDirEntry {
  dirPath: string;
  blocked: boolean;
  /** Lowercase filename -> actual filename on win32; exact filename -> exact filename on POSIX. */
  files: Map<string, string>;
}

/**
 * Native Node.js stdlib executable resolver (zero external processes, per-run in-memory cache only).
 * Respects PATH/PATHEXT precedence, spaces/Unicode, duplicate directory skipping, file vs directory
 * checks, readability/executability permissions, and blocks automatic execution from CWD/project dirs.
 */
export function createPathResolver(options: PathResolverOptions = {}): PathResolver {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const cwdReal = safeRealpath(options.cwd ?? process.cwd());
  const projectReal = options.projectRoot ? safeRealpath(options.projectRoot) : null;
  const homeReal = safeRealpath(os.homedir());

  const makeBlockedRoot = (realPath: string): { realPath: string; exactOnly: boolean } => {
    const isFsRoot = path.parse(realPath).root === realPath;
    const isHome = normalizeDirKey(realPath, platform) === normalizeDirKey(homeReal, platform);
    // When running directly from home dir or filesystem root, block exact dir only so global
    // user toolchains under %APPDATA% / ~/.local/bin are not falsely rejected.
    return { realPath, exactOnly: isFsRoot || isHome };
  };

  const blockedRoots: { realPath: string; exactOnly: boolean }[] = [makeBlockedRoot(cwdReal)];
  if (projectReal && normalizeDirKey(projectReal, platform) !== normalizeDirKey(cwdReal, platform)) {
    blockedRoots.push(makeBlockedRoot(projectReal));
  }

  const rawPath = getEnvVar(env, "PATH", platform) ?? "";
  const pathext = platform === "win32" ? parseWindowsPathext(getEnvVar(env, "PATHEXT", platform)) : [];
  const delimiter = platform === "win32" ? ";" : ":";

  const stats = {
    scannedDirs: 0,
    skippedDuplicates: 0,
    blockedProjectDirs: 0,
    cacheHits: 0,
  };

  const seenDirKeys = new Set<string>();
  const dirs: ScannedDirEntry[] = [];

  for (const rawSegment of rawPath.split(delimiter)) {
    let segment = rawSegment.trim();
    if (platform === "win32" && segment.length >= 2 && segment.startsWith("\"") && segment.endsWith("\"")) {
      segment = segment.slice(1, -1).trim();
    }

    // Empty PATH entries or relative paths (e.g. ".", "./bin") refer to CWD and are never trusted.
    if (!segment || segment === "." || !path.isAbsolute(segment)) {
      if (segment === ".") {
        stats.blockedProjectDirs += 1;
      }
      continue;
    }

    const rawKey = normalizeDirKey(segment, platform);
    if (seenDirKeys.has(rawKey)) {
      stats.skippedDuplicates += 1;
      continue;
    }
    seenDirKeys.add(rawKey);

    let dirStat: fs.Stats;
    try {
      dirStat = fs.statSync(segment);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) {
      continue;
    }

    const realDir = safeRealpath(segment);
    const realKey = normalizeDirKey(realDir, platform);
    if (realKey !== rawKey) {
      if (seenDirKeys.has(realKey)) {
        stats.skippedDuplicates += 1;
        continue;
      }
      seenDirKeys.add(realKey);
    }

    const blocked = isBlockedProjectDir(realDir, blockedRoots, platform);
    if (blocked) {
      stats.blockedProjectDirs += 1;
    }

    let entries: string[];
    try {
      entries = fs.readdirSync(segment);
    } catch {
      continue;
    }

    const fileMap = new Map<string, string>();
    for (const entry of entries) {
      const key = platform === "win32" ? entry.toLowerCase() : entry;
      if (!fileMap.has(key)) {
        fileMap.set(key, entry);
      }
    }

    stats.scannedDirs += 1;
    dirs.push({ dirPath: segment, blocked, files: fileMap });
  }

  const toolCache = new Map<string, ResolvedExecutable>();

  const isExecutableFile = (fullPath: string): boolean => {
    try {
      const st = fs.statSync(fullPath);
      if (!st.isFile()) {
        return false;
      }
      fs.accessSync(fullPath, platform === "win32" ? fs.constants.R_OK : fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  const resolve = (toolName: string): ResolvedExecutable => {
    const cacheKey = platform === "win32" ? toolName.toLowerCase() : toolName;
    const cached = toolCache.get(cacheKey);
    if (cached) {
      stats.cacheHits += 1;
      return cached;
    }

    if (!toolName || /[\\/\0]/.test(toolName)) {
      const invalid: ResolvedExecutable = {
        status: "disallowed_path",
        path: null,
        kind: null,
        reason: "Nombre de herramienta invalido.",
      };
      toolCache.set(cacheKey, invalid);
      return invalid;
    }

    let disallowedReason: string | undefined;

    for (const dirEntry of dirs) {
      const candidateNames: string[] = [];
      if (platform === "win32") {
        const lowerName = toolName.toLowerCase();
        const hasAllowedExt = pathext.some((ext) => lowerName.endsWith(ext));
        if (hasAllowedExt) {
          candidateNames.push(lowerName);
        } else {
          for (const ext of pathext) {
            candidateNames.push(`${lowerName}${ext}`);
          }
        }
      } else {
        candidateNames.push(toolName);
      }

      for (const lookupKey of candidateNames) {
        const actualFileName = dirEntry.files.get(lookupKey);
        if (!actualFileName) {
          continue;
        }
        const fullPath = path.join(dirEntry.dirPath, actualFileName);
        if (!isExecutableFile(fullPath)) {
          continue;
        }

        if (dirEntry.blocked) {
          disallowedReason ??=
            "Herramienta encontrada en el directorio actual o del proyecto; ejecucion automatica bloqueada por seguridad.";
          continue;
        }

        const isBatch = platform === "win32" && /\.(cmd|bat)$/i.test(actualFileName);
        if (isBatch && !isSafeWindowsBatchPath(fullPath)) {
          disallowedReason ??=
            "Ruta de script Windows (.cmd/.bat) contiene metacaracteres no admitidos por seguridad.";
          continue;
        }

        const found: ResolvedExecutable = {
          status: "found",
          path: fullPath,
          kind: isBatch ? "windows_batch" : "direct",
        };
        toolCache.set(cacheKey, found);
        return found;
      }
    }

    const finalRes: ResolvedExecutable = disallowedReason
      ? { status: "disallowed_path", path: null, kind: null, reason: disallowedReason }
      : { status: "absent", path: null, kind: null };

    toolCache.set(cacheKey, finalRes);
    return finalRes;
  };

  return { resolve, stats };
}
