import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { SecurityGuardError } from "./types.ts";

const execFileAsync = promisify(execFile);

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
    pattern: /\b(postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|https?):\/\/([^:\s/@"'`]+):([^@\s/"'`]+)@/gi,
    format: (_m, proto) => `${proto}://[REDACTED_CREDENTIALS]@`,
  },
  {
    pattern: /\b(Authorization\s*[:=]\s*(?:Bearer|Basic)\s+)[A-Za-z0-9._\-+/=]{8,}/gi,
    format: (_m, prefix) => `${prefix}[REDACTED]`,
  },
  {
    // H7: Case-insensitive Bearer token redaction (does not match generic prose like "Basic authentication").
    pattern: /\b(Bearer)\s+[A-Za-z0-9._\-+/=]{12,}/gi,
    format: (_m, scheme) => `${scheme} [REDACTED]`,
  },
  {
    pattern: /\b(sk_(?:live|test)_[A-Za-z0-9_-]{10,}|pk_(?:live|test)_[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z\-_]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
    format: () => "[REDACTED_TOKEN]",
  },
  {
    pattern: /\b(eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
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
}

export async function execFileSafe(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    timeoutMs?: number;
    maxBuffer?: number;
    windowsVerbatimArguments?: boolean;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ExecSafeResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 8000,
      maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
      windowsHide: true,
      windowsVerbatimArguments: options.windowsVerbatimArguments,
      env: options.env,
      encoding: "utf8",
    });
    return {
      ok: true,
      stdout: stdout ?? "",
      stderr: stderr ?? "",
      exitCode: 0,
      timedOut: false,
      notFound: false,
    };
  } catch (err: unknown) {
    const e = err as NodeJS.ErrnoException & {
      stdout?: string | Buffer;
      stderr?: string | Buffer;
      code?: string | number;
      killed?: boolean;
      signal?: string;
    };
    const notFound = e.code === "ENOENT";
    const timedOut = Boolean(e.killed && e.signal === "SIGTERM");
    const exitCode = typeof e.code === "number" ? e.code : null;
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : Buffer.isBuffer(e.stdout) ? e.stdout.toString("utf8") : "",
      stderr: typeof e.stderr === "string" ? e.stderr : Buffer.isBuffer(e.stderr) ? e.stderr.toString("utf8") : e.message,
      exitCode,
      timedOut,
      notFound,
    };
  }
}
