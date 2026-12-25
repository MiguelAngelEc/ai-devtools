import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { LIMITS } from "./limits.ts";
import { SecurityGuardError } from "./types.ts";

const SAFE_ENV_TEMPLATE_RE = /^\.env\.(example|sample|template|dist)$/i;
const SENSITIVE_BASENAME_PATTERNS: RegExp[] = [
  /^\.env$/i,
  /^\.env\..+/i,
  /\.(p12|pfx|pem|key|jks|keystore|kdbx|crt|cer|der)$/i,
  /^(id_rsa|id_dsa|id_ecdsa|id_ed25519)(\.pub)?$/i,
  /^\.(npmrc|netrc|pypirc|pgpass|dockerconfigjson)$/i,
  /^config\.json\.backup/i,
  /^secrets?\.(json|ya?ml|toml|env|txt)$/i,
  /credentials?\.(json|ya?ml|toml|txt)$/i,
  /service[-_]?account.*\.json$/i,
  /\.(sqlite|sqlite3|db|db-wal|db-shm|dump|bak)$/i,
];

const SENSITIVE_SEGMENT_PATTERNS: RegExp[] = [
  /^\.auth$/i,
  /^certificates$/i,
  /^private[_-]?keys?$/i,
];

const BINARY_EXTENSIONS = new Set([
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".bin",
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".ico",
  ".bmp",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".7z",
  ".rar",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp3",
  ".mp4",
  ".wav",
  ".mov",
  ".avi",
  ".xls",
  ".xlsx",
  ".doc",
  ".docx",
  ".p12",
  ".pfx",
  ".jks",
  ".sqlite",
  ".db",
]);

export function normalizePosixPath(filePath: string): string {
  return filePath.replace(/\\/g, "/").replace(/^\.\//, "");
}

export function isSensitivePath(filePath: string): boolean {
  const normalized = normalizePosixPath(filePath);
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) {
    return false;
  }

  const base = segments[segments.length - 1] ?? "";
  if (SAFE_ENV_TEMPLATE_RE.test(base)) {
    return false;
  }

  for (const seg of segments.slice(0, -1)) {
    if (SENSITIVE_SEGMENT_PATTERNS.some((re) => re.test(seg))) {
      return true;
    }
  }

  return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base));
}

export function isBinaryPath(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

export function isBinaryBuffer(buffer: Buffer): boolean {
  const sampleLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

export function isPathInsideRoot(rootRealPath: string, candidateRealPath: string): boolean {
  const rootCmp = process.platform === "win32" ? rootRealPath.toLowerCase() : rootRealPath;
  const candCmp = process.platform === "win32" ? candidateRealPath.toLowerCase() : candidateRealPath;
  const rel = path.relative(rootCmp, candCmp);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function resolveSafeProjectRoot(projectInput?: string): string {
  const candidate = path.resolve(projectInput ?? process.cwd());
  if (!fs.existsSync(candidate)) {
    throw new SecurityGuardError(`Directorio de proyecto inexistente: ${candidate}`);
  }
  const realRoot = fs.realpathSync(candidate);
  const stat = fs.statSync(realRoot);
  if (!stat.isDirectory()) {
    throw new SecurityGuardError(`La ruta --project no es un directorio: ${candidate}`);
  }
  return realRoot;
}

export function resolveSafeProjectPath(
  projectRoot: string,
  targetPath: string,
  options: { allowSensitive?: boolean; mustExist?: boolean } = {},
): string {
  const realRoot = fs.realpathSync(projectRoot);
  const resolved = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(realRoot, targetPath);

  if (!isPathInsideRoot(realRoot, resolved)) {
    throw new SecurityGuardError(`Ruta fuera del limite del proyecto bloqueada: ${targetPath}`);
  }

  const exists = fs.existsSync(resolved);
  if (!exists && options.mustExist) {
    throw new SecurityGuardError(`Ruta inexistente dentro del proyecto: ${targetPath}`);
  }

  if (exists) {
    const lstat = fs.lstatSync(resolved);
    const realTarget = fs.realpathSync(resolved);
    if (!isPathInsideRoot(realRoot, realTarget)) {
      const kind = lstat.isSymbolicLink() ? "Enlace simbolico" : "Ruta resuelta";
      throw new SecurityGuardError(`${kind} apunta fuera del proyecto y fue bloqueado: ${targetPath}`);
    }
    if (!options.allowSensitive && (isSensitivePath(targetPath) || isSensitivePath(realTarget))) {
      throw new SecurityGuardError(`Acceso bloqueado a archivo sensible: ${normalizePosixPath(path.relative(realRoot, realTarget))}`);
    }
    return realTarget;
  }

  if (!options.allowSensitive && isSensitivePath(targetPath)) {
    throw new SecurityGuardError(`Acceso bloqueado a ruta sensible: ${targetPath}`);
  }
  return resolved;
}

export function isPathInExcludedDir(relPath: string, excludedDirs: string[]): boolean {
  const normalized = normalizePosixPath(relPath);
  const segments = normalized.split("/").filter(Boolean);
  const excludedSet = new Set(excludedDirs.map((d) => normalizePosixPath(d).replace(/\/+$/, "").toLowerCase()));
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]?.toLowerCase() ?? "";
    if (excludedSet.has(seg)) {
      return true;
    }
    const prefix = segments
      .slice(0, i + 1)
      .join("/")
      .toLowerCase();
    if (excludedSet.has(prefix)) {
      return true;
    }
  }
  return false;
}

export interface RedactionResult {
  text: string;
  redactionsCount: number;
}

export interface SanitizeTextOptions {
  maxChars?: number;
  singleLine?: boolean;
  redact?: boolean;
}

export interface SanitizeTextResult {
  text: string;
  redactionsCount: number;
  truncated: boolean;
}

// Linear-time ANSI CSI/OSC and ASCII control character stripping (no nested quantifiers).
const ANSI_CSI_RE = /\x1B\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

interface RedactionRule {
  pattern: RegExp;
  format: (match: string, ...groups: string[]) => string;
}

const REDACTION_RULES: RedactionRule[] = [
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    format: () => "[REDACTED_PRIVATE_KEY]",
  },
  {
    // H20: Use ASCII alphanumeric boundaries (?<![A-Za-z0-9]) instead of \b so underscore-prefixed
    // identifiers/filenames (e.g. backup_postgresql://..., nota_sk_live_...) are also redacted.
    pattern: /(?<![A-Za-z0-9])(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/([^:\s/@"'`]+):([^@\s/"'`]+)@/gi,
    format: (_m, proto) => `${proto}://[REDACTED_CREDENTIALS]@`,
  },
  {
    pattern: /(?<![A-Za-z0-9])(Authorization\s*[:=]\s*(?:Bearer|Basic)\s+)[A-Za-z0-9._\-+/=]{8,}/gi,
    format: (_m, prefix) => `${prefix}[REDACTED]`,
  },
  {
    // H7 & H20: Case-insensitive Bearer token redaction (does not match generic prose like "Basic authentication").
    pattern: /(?<![A-Za-z0-9])(Bearer)\s+[A-Za-z0-9._\-+/=]{12,}/gi,
    format: (_m, scheme) => `${scheme} [REDACTED]`,
  },
  {
    pattern: /(?<![A-Za-z0-9])(sk_(?:live|test)_[A-Za-z0-9_-]{10,}|pk_(?:live|test)_[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z\-_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})(?![A-Za-z0-9])/g,
    format: () => "[REDACTED_TOKEN]",
  },
  {
    pattern: /(?<![A-Za-z0-9])(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})(?![A-Za-z0-9])/g,
    format: () => "[REDACTED_JWT]",
  },
  {
    pattern:
      /\b([A-Z0-9_]*(?:API_KEY|SECRET_KEY|SECRET|ACCESS_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|ENCRYPTION_KEY|CLERK_SECRET_KEY|DATABASE_URL(?:_[A-Z0-9]+)?|CLIENT_SECRET))(\s*[:=]\s*["']?)([^\s"',;}\r\n]{6,})/gi,
    format: (_m, key, sep) => `${key}${sep}[REDACTED]`,
  },
];

export function redactSecrets(input: string): RedactionResult {
  if (!input) {
    return { text: input, redactionsCount: 0 };
  }
  let text = input;
  let redactionsCount = 0;

  for (const rule of REDACTION_RULES) {
    text = text.replace(rule.pattern, (match: string, ...args: unknown[]) => {
      if (match.includes("[REDACTED")) {
        return match;
      }
      redactionsCount += 1;
      const groups = args.filter((a): a is string => typeof a === "string");
      return rule.format(match, ...groups);
    });
  }

  return { text, redactionsCount };
}

/**
 * Centralized protection for untrusted external text (commit subjects, report fields, error messages).
 * Order of operations:
 *   1) Strip ANSI escapes and ASCII control chars (preserves Unicode/Spanish).
 *   2) Redact secrets BEFORE truncating so secrets crossing truncation boundaries cannot partially leak.
 *   3) Truncate cleanly to `maxChars`.
 */
export function sanitizeExternalText(raw: string, options: SanitizeTextOptions = {}): SanitizeTextResult {
  const singleLine = options.singleLine ?? true;
  const shouldRedact = options.redact ?? true;
  const maxChars = options.maxChars;

  let cleaned = raw
    .replace(ANSI_OSC_RE, "")
    .replace(ANSI_CSI_RE, "")
    .replace(CONTROL_CHARS_RE, "");

  if (singleLine) {
    cleaned = cleaned.replace(/\r?\n+/g, " | ").trim();
  } else {
    cleaned = cleaned.trim();
  }

  let redactionsCount = 0;
  if (shouldRedact && cleaned.length > 0) {
    const red = redactSecrets(cleaned);
    cleaned = red.text;
    redactionsCount = red.redactionsCount;
  }

  let truncated = false;
  if (maxChars !== undefined && maxChars >= 4 && cleaned.length > maxChars) {
    cleaned = `${cleaned.slice(0, maxChars - 3)}...`;
    truncated = true;
  }

  return { text: cleaned, redactionsCount, truncated };
}

export interface ExecSafeResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  notFound: boolean;
  terminated?: boolean;
  bufferExceeded?: boolean;
  disallowed?: boolean;
  pid?: number;
}

export interface ExecSafeOptions {
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
  windowsVerbatimArguments?: boolean;
  env?: NodeJS.ProcessEnv;
}

// Conservative Windows cmd.exe metacharacter guard for .cmd/.bat paths and arguments.
// Blocks command chaining, redirection, piping, variable expansion (%VAR%, !VAR!), quotes, and control chars.
const WINDOWS_BATCH_UNSAFE_RE = /[&|<>^%"!`;$\r\n\x00-\x1F\x7F]/;

export function isSafeWindowsBatchPath(filePath: string): boolean {
  if (!filePath || filePath.trim() === "" || filePath.endsWith("\\")) {
    return false;
  }
  return !WINDOWS_BATCH_UNSAFE_RE.test(filePath);
}

export function isSafeWindowsBatchArg(arg: string): boolean {
  if (arg === "") {
    return false;
  }
  return !WINDOWS_BATCH_UNSAFE_RE.test(arg);
}

export function getWindowsSystemExe(exeName: "cmd.exe" | "taskkill.exe"): string {
  const sysRoot = process.env["SystemRoot"] || process.env["WINDIR"] || "C:\\Windows";
  const candidate = path.join(sysRoot, "System32", exeName);
  try {
    if (fs.statSync(candidate).isFile()) {
      return candidate;
    }
  } catch {
    // Fallback to basename lookup if SystemRoot layout differs.
  }
  return exeName;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

async function terminateProcessTree(child: ChildProcess): Promise<boolean> {
  const pid = child.pid;
  if (!pid || pid <= 0) {
    return true;
  }

  if (process.platform === "win32") {
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (!settled) {
          settled = true;
          clearTimeout(guardTimer);
          resolve();
        }
      };
      const guardTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may already be gone.
        }
        done();
      }, 6000);
      guardTimer.unref();

      try {
        // Strictly target ONLY our own spawned child PID and its descendants (/T /F); never by image name.
        const killer = spawn(getWindowsSystemExe("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
          shell: false,
        });
        killer.once("error", () => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Process may already be gone.
          }
          done();
        });
        killer.once("close", done);
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may already be gone.
        }
        done();
      }
    });
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    }
    if (isPidAlive(pid)) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 150);
        t.unref();
      });
      if (isPidAlive(pid)) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            // Already exited.
          }
        }
      }
    }
  }

  // Allow a brief OS teardown settle window (up to 100 ms) so process-exit verification is accurate.
  for (let i = 0; i < 5 && isPidAlive(pid); i += 1) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 20);
      t.unref();
    });
  }

  return !isPidAlive(pid);
}

export async function execFileSafe(
  command: string,
  args: string[],
  options: ExecSafeOptions = {},
): Promise<ExecSafeResult> {
  if (!command || command.includes("\0") || args.some((a) => a.includes("\0"))) {
    return {
      ok: false,
      stdout: "",
      stderr: "Comando o argumentos con caracter nulo bloqueados por seguridad.",
      exitCode: null,
      timedOut: false,
      notFound: false,
      disallowed: true,
    };
  }

  const timeoutMs = options.timeoutMs ?? 8000;
  const maxBuffer = options.maxBuffer ?? LIMITS.subprocess.defaultMaxBufferBytes;

  return new Promise<ExecSafeResult>((resolve) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let bufferExceeded = false;
    let terminating = false;
    let terminated = false;
    let terminationPromise: Promise<boolean> | null = null;
    let resolved = false;
    let closeGuardTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;

    let child: ChildProcess;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        windowsHide: true,
        windowsVerbatimArguments: options.windowsVerbatimArguments,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err: unknown) {
      const e = err as NodeJS.ErrnoException;
      resolve({
        ok: false,
        stdout: "",
        stderr: e.message ?? String(err),
        exitCode: null,
        timedOut: false,
        notFound: e.code === "ENOENT",
        terminated: false,
      });
      return;
    }

    const childPid = child.pid;

    const finalize = (result: ExecSafeResult): void => {
      if (resolved) {
        return;
      }
      resolved = true;
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }
      if (closeGuardTimer) {
        clearTimeout(closeGuardTimer);
      }
      resolve(result);
    };

    const triggerTermination = (reason: "timeout" | "buffer"): void => {
      if (terminating || resolved) {
        return;
      }
      terminating = true;
      if (reason === "timeout") {
        timedOut = true;
      } else {
        bufferExceeded = true;
      }
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
      }

      terminationPromise = terminateProcessTree(child).then((isDead) => {
        terminated = isDead;
        // Destroy pipes only after process-tree termination so no orphaned handle keeps the event loop open.
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
        } catch {
          // Streams already closed.
        }
        // Failsafe if OS delays 'close' after process tree is killed.
        closeGuardTimer = setTimeout(() => {
          const finalDead = childPid ? !isPidAlive(childPid) : true;
          finalize({
            ok: false,
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr:
              Buffer.concat(stderrChunks).toString("utf8") ||
              (timedOut ? `Subproceso agoto el tiempo limite (${timeoutMs} ms).` : `Limite de salida excedido (${maxBuffer} bytes).`),
            exitCode: null,
            timedOut,
            notFound: false,
            terminated: finalDead,
            bufferExceeded,
            ...(childPid !== undefined ? { pid: childPid } : {}),
          });
        }, 1200);
        closeGuardTimer.unref();
        return isDead;
      });
    };

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        triggerTermination("timeout");
      }, timeoutMs);
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (bufferExceeded || timedOut) {
        return;
      }
      if (stdoutBytes + chunk.length > maxBuffer) {
        const remaining = Math.max(0, maxBuffer - stdoutBytes);
        if (remaining > 0) {
          stdoutChunks.push(chunk.subarray(0, remaining));
          stdoutBytes += remaining;
        }
        triggerTermination("buffer");
        return;
      }
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (bufferExceeded || timedOut) {
        return;
      }
      if (stderrBytes + chunk.length > maxBuffer) {
        const remaining = Math.max(0, maxBuffer - stderrBytes);
        if (remaining > 0) {
          stderrChunks.push(chunk.subarray(0, remaining));
          stderrBytes += remaining;
        }
        triggerTermination("buffer");
        return;
      }
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
    });

    child.once("error", (err: NodeJS.ErrnoException) => {
      finalize({
        ok: false,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8") || err.message,
        exitCode: null,
        timedOut,
        notFound: err.code === "ENOENT",
        terminated: childPid ? !isPidAlive(childPid) : true,
        bufferExceeded,
        ...(childPid !== undefined ? { pid: childPid } : {}),
      });
    });

    child.once("close", (code) => {
      const complete = (): void => {
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        const finalDead = childPid ? !isPidAlive(childPid) : true;
        const ok = !timedOut && !bufferExceeded && code === 0;
        finalize({
          ok,
          stdout,
          stderr:
            stderr ||
            (timedOut
              ? `Subproceso agoto el tiempo limite (${timeoutMs} ms).`
              : bufferExceeded
                ? `Limite de salida excedido (${maxBuffer} bytes).`
                : ""),
          exitCode: typeof code === "number" ? code : null,
          timedOut,
          notFound: false,
          terminated: timedOut || bufferExceeded ? terminated || finalDead : false,
          bufferExceeded,
          ...(childPid !== undefined ? { pid: childPid } : {}),
        });
      };

      if (terminationPromise) {
        // Ensure process-tree cleanup (including grandchildren on Windows) finishes before resolving.
        void terminationPromise.finally(complete);
      } else {
        complete();
      }
    });
  });
}

/**
 * Executes a resolved local tool safely:
 * - Direct executables (.exe, .com, POSIX binaries): executed with shell: false (no cmd.exe).
 * - Windows batch shims (.cmd, .bat): strictly validated against cmd.exe metacharacters before
 *   invoking System32\cmd.exe /d /s /c with windowsVerbatimArguments.
 */
export async function execResolvedToolSafe(
  resolvedPath: string,
  args: string[],
  options: ExecSafeOptions = {},
): Promise<ExecSafeResult> {
  if (!resolvedPath || resolvedPath.includes("\0")) {
    return {
      ok: false,
      stdout: "",
      stderr: "Ruta de ejecutable invalida.",
      exitCode: null,
      timedOut: false,
      notFound: false,
      disallowed: true,
    };
  }

  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(resolvedPath)) {
    if (!isSafeWindowsBatchPath(resolvedPath) || !args.every(isSafeWindowsBatchArg)) {
      return {
        ok: false,
        stdout: "",
        stderr: "Ruta o argumentos de script Windows (.cmd/.bat) rechazados por contener metacaracteres no seguros.",
        exitCode: null,
        timedOut: false,
        notFound: false,
        disallowed: true,
      };
    }

    const formattedArgs = args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ");
    const cmdLine = formattedArgs ? `""${resolvedPath}" ${formattedArgs}"` : `""${resolvedPath}""`;
    return execFileSafe(getWindowsSystemExe("cmd.exe"), ["/d", "/s", "/c", cmdLine], {
      ...options,
      windowsVerbatimArguments: true,
    });
  }

  return execFileSafe(resolvedPath, args, options);
}
