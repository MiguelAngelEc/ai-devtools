import {
  isPlainObject,
  pushBoundedIncomplete,
  REPORT_FIELD_LIMITS,
  sanitizeReportField,
  type FailureDetail,
  type IncompleteReportIssue,
  type ParsedReportResult,
} from "./shared.ts";

function recordPlaywrightFailure(
  failures: FailureDetail[],
  maxFailures: number,
  relSource: string,
  rawSuite: string,
  rawTitle: string,
  rawFile: string | undefined,
  line: number | undefined,
  attempts: number,
  retries: number,
  rawMessage: string,
): number {
  if (failures.length >= maxFailures) {
    return 0;
  }
  const safeSuite = sanitizeReportField(rawSuite, REPORT_FIELD_LIMITS.suite);
  const safeTitle = sanitizeReportField(rawTitle, REPORT_FIELD_LIMITS.title);
  const safeFile = rawFile ? sanitizeReportField(rawFile, REPORT_FIELD_LIMITS.file) : null;
  const safeMsg = sanitizeReportField(rawMessage, REPORT_FIELD_LIMITS.message);
  failures.push({
    source: relSource,
    framework: "playwright",
    suite: safeSuite.text,
    title: safeTitle.text,
    ...(safeFile ? { file: safeFile.text } : {}),
    ...(line !== undefined ? { line } : {}),
    attempts,
    retries,
    message: safeMsg.text,
  });
  return safeSuite.redactions + safeTitle.redactions + (safeFile?.redactions ?? 0) + safeMsg.redactions;
}

export function parsePlaywrightJson(
  relSource: string,
  parsed: Record<string, unknown>,
  maxFailures: number,
): ParsedReportResult {
  const incomplete: IncompleteReportIssue[] = [];
  const failures: FailureDetail[] = [];
  let totalFailuresFound = 0;
  let redactions = 0;

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let notRun = 0;
  let durationMs = 0;
  let retriedTests = 0;

  const visitSuite = (suite: unknown, parentTitle: string): void => {
    if (!isPlainObject(suite)) {
      return;
    }
    const rawTitle = typeof suite["title"] === "string" ? suite["title"] : "";
    const title = rawTitle ? (parentTitle ? `${parentTitle} > ${rawTitle}` : rawTitle) : parentTitle;
    const suiteFile = typeof suite["file"] === "string" ? suite["file"] : undefined;

    const specs = Array.isArray(suite["specs"]) ? suite["specs"] : [];
    for (const sp of specs) {
      if (!isPlainObject(sp)) {
        continue;
      }
      const specTitle = typeof sp["title"] === "string" ? sp["title"] : "unnamed";
      const specFile = typeof sp["file"] === "string" ? sp["file"] : suiteFile;
      const specLine = typeof sp["line"] === "number" ? sp["line"] : undefined;
      const tests = Array.isArray(sp["tests"]) ? sp["tests"] : [];

      for (const t of tests) {
        if (!isPlainObject(t)) {
          continue;
        }
        const testStatus = typeof t["status"] === "string" ? t["status"] : "";
        const results = Array.isArray(t["results"]) ? t["results"] : [];
        const attempts = results.length;
        const retries = Math.max(0, attempts - 1);
        if (retries > 0) {
          retriedTests += 1;
        }

        let lastErrorMsg = "";
        let sawInterrupted = false;
        let lastResultStatus: unknown = undefined;

        for (const r of results) {
          if (!isPlainObject(r)) {
            continue;
          }
          lastResultStatus = r["status"];
          if (typeof r["duration"] === "number") {
            durationMs += r["duration"];
          }
          if (r["status"] === "interrupted" || r["status"] === "timedOut") {
            sawInterrupted = true;
          }
          const errObj = isPlainObject(r["error"]) ? r["error"] : null;
          if (errObj && typeof errObj["message"] === "string") {
            lastErrorMsg = errObj["message"];
          } else if (Array.isArray(r["errors"]) && r["errors"].length > 0) {
            const firstErr = isPlainObject(r["errors"][0]) ? r["errors"][0] : null;
            if (firstErr && typeof firstErr["message"] === "string") {
              lastErrorMsg = firstErr["message"];
            }
          }
        }

        if (testStatus === "expected" || testStatus === "flaky") {
          passed += 1;
        } else if (testStatus === "skipped") {
          skipped += 1;
        } else if (testStatus === "unexpected") {
          failed += 1;
          totalFailuresFound += 1;
          redactions += recordPlaywrightFailure(
            failures,
            maxFailures,
            relSource,
            title || specFile || relSource,
            specTitle,
            specFile,
            specLine,
            attempts,
            retries,
            lastErrorMsg || "Playwright test fallo sin mensaje.",
          );
        } else if (attempts === 0 || sawInterrupted) {
          notRun += 1;
        } else if (lastResultStatus === "passed") {
          passed += 1;
        } else if (lastResultStatus === "skipped") {
          skipped += 1;
        } else if (lastResultStatus === "failed" || lastResultStatus === "timedOut") {
          failed += 1;
          totalFailuresFound += 1;
          redactions += recordPlaywrightFailure(
            failures,
            maxFailures,
            relSource,
            title || specFile || relSource,
            specTitle,
            specFile,
            specLine,
            attempts,
            retries,
            lastErrorMsg || `Estado final: ${String(lastResultStatus)}`,
          );
        } else {
          notRun += 1;
        }

        if (sawInterrupted) {
          redactions += pushBoundedIncomplete(incomplete, relSource, `interrupted_or_timed_out:${specTitle}`);
        }
      }
    }

    const childSuites = Array.isArray(suite["suites"]) ? suite["suites"] : [];
    for (const child of childSuites) {
      visitSuite(child, title);
    }
  };

  const suites = Array.isArray(parsed["suites"]) ? parsed["suites"] : [];
  for (const s of suites) {
    visitSuite(s, "");
  }

  const stats = isPlainObject(parsed["stats"]) ? parsed["stats"] : null;
  if (!stats) {
    incomplete.push({ source: relSource, reason: "missing_playwright_stats" });
  } else {
    if (typeof stats["duration"] === "number" && stats["duration"] > 0) {
      durationMs = stats["duration"];
    }
    if (passed === 0 && failed === 0 && skipped === 0) {
      passed =
        (typeof stats["expected"] === "number" ? stats["expected"] : 0) +
        (typeof stats["flaky"] === "number" ? stats["flaky"] : 0);
      failed = typeof stats["unexpected"] === "number" ? stats["unexpected"] : 0;
      skipped = typeof stats["skipped"] === "number" ? stats["skipped"] : 0;
    }
  }

  const topErrors = Array.isArray(parsed["errors"]) ? parsed["errors"] : [];
  if (topErrors.length > 0) {
    if (incomplete.length < REPORT_FIELD_LIMITS.maxIncompleteIssues) {
      incomplete.push({ source: relSource, reason: `global_playwright_errors:${topErrors.length}` });
    }
    for (const te of topErrors) {
      totalFailuresFound += 1;
      if (failures.length >= maxFailures) {
        continue;
      }
      const msg = isPlainObject(te) && typeof te["message"] === "string" ? te["message"] : String(te);
      const san = sanitizeReportField(msg, REPORT_FIELD_LIMITS.message);
      redactions += san.redactions;
      failures.push({
        source: relSource,
        framework: "playwright",
        suite: "(global)",
        title: "Playwright top-level error",
        message: san.text,
      });
    }
  }

  return {
    summary: {
      source: relSource,
      framework: "playwright",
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
