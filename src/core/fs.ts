import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  isBinaryBuffer,
  isBinaryPath,
  isPathInExcludedDir,
  isPathInsideRoot,
  isSensitivePath,
  normalizePosixPath,
  resolveSafeProjectPath,
} from "./security.ts";

export interface BoundedReadResult {
  content: string;
  totalBytes: number;
  readBytes: number;
  truncated: boolean;
  isBinary: boolean;
}

export function readFileBounded(projectRoot: string, targetPath: string, maxBytes: number): BoundedReadResult {
  const safePath = resolveSafeProjectPath(projectRoot, targetPath, { mustExist: true });
  const stat = fs.statSync(safePath);

  if (isBinaryPath(safePath)) {
    return {
      content: "",
      totalBytes: stat.size,
      readBytes: 0,
      truncated: false,
      isBinary: true,
    };
  }

  const bytesToRead = Math.min(stat.size, maxBytes);
  const buffer = Buffer.alloc(bytesToRead);
  const fd = fs.openSync(safePath, "r");
  try {
    const bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, 0);
    const slice = buffer.subarray(0, bytesRead);
    if (isBinaryBuffer(slice)) {
      return {
        content: "",
        totalBytes: stat.size,
        readBytes: bytesRead,
        truncated: false,
        isBinary: true,
      };
    }
    return {
      content: slice.toString("utf8"),
      totalBytes: stat.size,
      readBytes: bytesRead,
      truncated: stat.size > bytesRead,
      isBinary: false,
    };
  } finally {
    fs.closeSync(fd);
  }
}

export interface StreamLinesResult {
  linesRead: number;
  bytesRead: number;
  truncated: boolean;
}

export async function streamFileLines(
  projectRoot: string,
  targetPath: string,
  maxBytes: number,
  onLine: (line: string, lineNumber: number) => void,
): Promise<StreamLinesResult> {
  const safePath = resolveSafeProjectPath(projectRoot, targetPath, { mustExist: true });
  const stream = fs.createReadStream(safePath, { encoding: "utf8", highWaterMark: 32 * 1024 });
  const rl = readline.createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY });

  let linesRead = 0;
  let bytesRead = 0;
  let truncated = false;

  try {
    for await (const line of rl) {
      const lineBytes = Buffer.byteLength(line, "utf8") + 1;
      if (bytesRead + lineBytes > maxBytes) {
        truncated = true;
        break;
      }
      linesRead += 1;
      bytesRead += lineBytes;
      onLine(line, linesRead);
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return { linesRead, bytesRead, truncated };
}

export function walkProjectFiles(
  projectRoot: string,
  startDir: string,
  excludedDirs: string[],
  options: { maxFiles?: number; extensions?: Set<string> } = {},
): { files: string[]; truncated: boolean } {
  const realRoot = fs.realpathSync(projectRoot);
  const safeStart = resolveSafeProjectPath(realRoot, startDir, { mustExist: true });
  const maxFiles = options.maxFiles ?? 500;
  const files: string[] = [];
  let truncated = false;

  const stack: string[] = [safeStart];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) {
      break;
    }

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const full = path.join(current, entry.name);
      const rel = normalizePosixPath(path.relative(realRoot, full));

      if (entry.isSymbolicLink()) {
        // Never follow symlinks during recursive discovery to prevent loops/escapes.
        continue;
      }

      if (entry.isDirectory()) {
        if (isPathInExcludedDir(rel, excludedDirs)) {
          continue;
        }
        stack.push(full);
        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (isPathInExcludedDir(rel, excludedDirs) || isSensitivePath(rel)) {
        continue;
      }

      if (options.extensions && !options.extensions.has(path.extname(entry.name).toLowerCase())) {
        continue;
      }

      if (!isPathInsideRoot(realRoot, full)) {
        continue;
      }

      if (files.length >= maxFiles) {
        truncated = true;
        return { files, truncated };
      }

      files.push(rel);
    }
  }

  return { files, truncated };
}
