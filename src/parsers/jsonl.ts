import { streamFileLines } from "../core/fs.ts";
import {
  isPlainObject,
  pushBoundedIncomplete,
  REPORT_FIELD_LIMITS,
  sanitizeReportField,
  type FailureDetail,
  type IncompleteReportIssue,
  type ParsedReportResult,
} from "./shared.ts";

function recordJsonlFailure(
  failures: FailureDetail[],
  maxFailures: number,
  relSource: string,
  rawSuite: string,
  rec: Record<string, unknown>,
  fallbackMessage: (safeSuite: string) => string,
): number {
  if (failures.length >= maxFailures) {
    return 0;
  }
  const safeSuite = sanitizeReportField(rawSuite, REPORT_FIELD_LIMITS.suite);
  const msgRaw =
    typeof rec["error"] === "string"
      ? rec["error"]
      : typeof rec["reason"] === "string"
        ? rec["reason"]
        : fallbackMessage(safeSuite.text);
  const safeMsg = sanitizeReportField(msgRaw, REPORT_FIELD_LIMITS.message);
  const recAttempts = typeof rec["attempts"] === "number" ? rec["attempts"] : undefined;
  const recRetries = typeof rec["retries"] === "number" ? rec["retries"] : undefined;
  failures.push({
    source: relSource,
    framework: "jsonl",
    suite: safeSuite.text,
    title: safeSuite.text,
    ...(recAttempts !== undefined ? { attempts: recAttempts } : {}),
    ...(recRetries !== undefined ? { retries: recRetries } : {}),
    message: safeMsg.text,
  });
  return safeSuite.redactions + safeMsg.redactions;
}

/**
 * Incrementally streams JSONL lines without buffering the entire file in memory.
 * Global totals remain accurate even when `--limit` bounds emitted failure details.
 */
export async function parseJsonlReport(
  projectRoot: string,
  relSource: string,
  maxBytes: number,
  maxFailures: number,
): Promise<ParsedReportResult> {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let notRun = 0;
  let durationMs = 0;
  let retriedTests = 0;
  let malformedLines = 0;
  let totalFailuresFound = 0;
  let redactions = 0;
  const failures: FailureDetail[] = [];
  const incomplete: IncompleteReportIssue[] = [];

  const streamRes = await streamFileLines(projectRoot, relSource, maxBytes, (line, lineNum) => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    let rec: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (!isPlainObject(parsed)) {
        malformedLines += 1;
        return;
      }
      rec = parsed;
    } catch {
      malformedLines += 1;
      return;
    }

    const rawSuite =
      typeof rec["suite"] === "string" && rec["suite"].trim().length > 0 ? rec["suite"] : `line:${lineNum}`;
    const status = typeof rec["status"] === "string" ? rec["status"].toLowerCase() : "";

    if (typeof rec["durationMs"] === "number" && Number.isFinite(rec["durationMs"])) {
      durationMs += rec["durationMs"];
    } else if (typeof rec["durationSec"] === "number" && Number.isFinite(rec["durationSec"])) {
      durationMs += rec["durationSec"] * 1000;
    }

    if (typeof rec["retries"] === "number" && rec["retries"] > 0) {
      retriedTests += rec["retries"];
    }

    if (status === "no_ejecutada" || status === "not_run" || status === "aborted" || status === "timeout") {
      notRun += 1;
      // H3 & H13: sanitize BOTH suite and reason before truncating so secrets/ANSI never leak.
      const safeSuite = sanitizeReportField(rawSuite, REPORT_FIELD_LIMITS.suite);
      const rawReason = typeof rec["reason"] === "string" ? rec["reason"] : "";
      const combined = rawReason
        ? `suite_${status}:${safeSuite.text} (${rawReason})`
        : `suite_${status}:${safeSuite.text}`;
      redactions += safeSuite.redactions + pushBoundedIncomplete(incomplete, relSource, combined);
      return;
    }

    const hasNumericCounts =
      typeof rec["passed"] === "number" ||
      typeof rec["failed"] === "number" ||
      typeof rec["skipped"] === "number";

    if (hasNumericCounts) {
      const p = typeof rec["passed"] === "number" ? rec["passed"] : 0;
      const f = typeof rec["failed"] === "number" ? rec["failed"] : 0;
      const s = typeof rec["skipped"] === "number" ? rec["skipped"] : 0;
      passed += p;
      failed += f;
      skipped += s;
      if (f > 0 || status === "failed" || status === "fail") {
        totalFailuresFound += 1;
        redactions += recordJsonlFailure(
          failures,
          maxFailures,
          relSource,
          rawSuite,
          rec,
          (safeSuite) => `${f} prueba(s) fallida(s) en ${safeSuite}`,
        );
      }
    } else if (status === "passed" || status === "ok" || status === "pass") {
      passed += 1;
    } else if (status === "skipped") {
      skipped += 1;
    } else if (status === "failed" || status === "fail" || status === "error") {
      failed += 1;
      totalFailuresFound += 1;
      redactions += recordJsonlFailure(
        failures,
        maxFailures,
        relSource,
        rawSuite,
        rec,
        (safeSuite) => `Suite ${safeSuite} fallo`,
      );
    } else {
      notRun += 1;
    }
  });

  if (streamRes.linesRead === 0) {
    incomplete.push({ source: relSource, reason: "empty_file" });
  }
  if (streamRes.truncated) {
    incomplete.push({ source: relSource, reason: `read_truncated_at_${streamRes.bytesRead}_bytes` });
  }
  if (malformedLines > 0) {
    incomplete.push({ source: relSource, reason: `malformed_jsonl_lines:${malformedLines}` });
  }

  return {
    summary: {
      source: relSource,
      framework: "jsonl",
      passed,
      failed,
      skipped,
      notRun,
      total: passed + failed + skipped + notRun,
      durationMs: Math.round(durationMs),
      retriedTests,
      incomplete: incomplete.length > 0,
    },
    failures,
    totalFailuresFound,
    incomplete,
    redactions,
  };
}
