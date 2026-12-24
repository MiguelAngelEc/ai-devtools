import { CliUsageError } from "./types.ts";

export interface NumericRange {
  readonly min: number;
  readonly max: number;
}

/**
 * Single source of truth for all default limits, config validation ranges,
 * per-command CLI --max-bytes ceilings, and subprocess capture buffers.
 *
 * Separates four distinct concerns:
 *  1) Input/processing limits (config.limits.maxFileBytes, config.limits.maxReportBytes, reports --max-bytes)
 *  2) Delivered diff/presentation limits (config.limits.maxDiffBytes, git diff --max-bytes, human output)
 *  3) Subprocess capture buffers (execFileSafe / git diff patch capture)
 *  4) Item counts (config.limits.maxItems, CLI --limit)
 */
export const LIMITS = {
  defaults: {
    maxItems: 30,
    maxDiffBytes: 32_768,
    maxCompactDiffBytes: 12_288,
    maxFileBytes: 65_536,
    maxReportBytes: 2_097_152,
  },
  configRanges: {
    maxItems: { min: 1, max: 1_000 },
    maxDiffBytes: { min: 512, max: 2_000_000 },
    maxFileBytes: { min: 512, max: 2_000_000 },
    maxReportBytes: { min: 1_024, max: 20_000_000 },
  },
  cliRanges: {
    limit: { min: 1, max: 1_000 },
    maxBytesAbsolute: { min: 256, max: 20_000_000 },
    gitDiffMaxBytes: { min: 256, max: 5_000_000 },
    reportsMaxBytes: { min: 256, max: 20_000_000 },
    humanOutputMaxBytes: { min: 256, max: 5_000_000 },
  },
  subprocess: {
    defaultMaxBufferBytes: 8 * 1024 * 1024,
    doctorVersionMaxBufferBytes: 256 * 1024,
    gitDiffMinBufferBytes: 4 * 1024 * 1024,
    gitDiffMaxBufferBytes: 8 * 1024 * 1024,
    gitDiffBufferHeadroomBytes: 1024 * 1024,
  },
} as const;

export function getCommandMaxBytesRange(commandKey: string): NumericRange {
  if (commandKey === "reports summary") {
    return LIMITS.cliRanges.reportsMaxBytes;
  }
  if (commandKey === "git diff") {
    return LIMITS.cliRanges.gitDiffMaxBytes;
  }
  return LIMITS.cliRanges.humanOutputMaxBytes;
}

export function validateCommandMaxBytes(commandKey: string, maxBytes: number | undefined): number | undefined {
  if (maxBytes === undefined) {
    return undefined;
  }
  const range = getCommandMaxBytesRange(commandKey);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < range.min || maxBytes > range.max) {
    throw new CliUsageError(
      `Flag --max-bytes fuera de rango permitido para '${commandKey}' [${range.min}..${range.max}] (recibido: ${maxBytes}).`,
    );
  }
  return maxBytes;
}

/**
 * Computes a bounded Git patch subprocess buffer:
 * - Preserves at least 4 MiB headroom so small --max-bytes values (e.g. 256 B / 32 KB)
 *   capture normal patches and truncate cleanly with accurate omittedBytes instead of failing.
 * - Never exceeds 8 MiB (prevents the previous unbounded maxDiffBytes * 4 up to 80 MB).
 */
export function computeGitDiffSubprocessMaxBuffer(maxDiffBytes: number): number {
  const withHeadroom = maxDiffBytes + LIMITS.subprocess.gitDiffBufferHeadroomBytes;
  return Math.min(
    LIMITS.subprocess.gitDiffMaxBufferBytes,
    Math.max(LIMITS.subprocess.gitDiffMinBufferBytes, withHeadroom),
  );
}
