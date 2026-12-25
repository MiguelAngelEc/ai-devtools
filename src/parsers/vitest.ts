import {
  isPlainObject,
  pushBoundedIncomplete,
  REPORT_FIELD_LIMITS,
  sanitizeReportField,
  type FailureDetail,
  type IncompleteReportIssue,
  type ParsedReportResult,
} from "./shared.ts";

export function parseVitestJson(
  relSource: string,
  parsed: Record<string, unknown>,
  maxFailures: number,
): ParsedReportResult {
  const testResults = Array.isArray(parsed["testResults"]) ? parsed["testResults"] : null;
  const incomplete: IncompleteReportIssue[] = [];
  const failures: FailureDetail[] = [];
  let totalFailuresFound = 0;
  let redactions = 0;

  let passed = typeof parsed["numPassedTests"] === "number" ? parsed["numPassedTests"] : 0;
  let failed = typeof parsed["numFailedTests"] === "number" ? parsed["numFailedTests"] : 0;
  let skipped =
    (typeof parsed["numPendingTests"] === "number" ? parsed["numPendingTests"] : 0) +
    (typeof parsed["numTodoTests"] === "number" ? parsed["numTodoTests"] : 0);
  let notRun = 0;
  let durationMs = 0;
  let retriedTests = 0;

  if (!testResults) {
    incomplete.push({ source: relSource, reason: "missing_testResults_array" });
  } else {
    let countedFromAssertions = false;
    let calcPassed = 0;
    let calcFailed = 0;
    let calcSkipped = 0;

    for (const suiteItem of testResults) {
      if (!isPlainObject(suiteItem)) {
        continue;
      }
      const rawSuiteName = typeof suiteItem["name"] === "string" ? suiteItem["name"] : relSource;
      const startTime = typeof suiteItem["startTime"] === "number" ? suiteItem["startTime"] : 0;
      const endTime = typeof suiteItem["endTime"] === "number" ? suiteItem["endTime"] : 0;
      if (endTime > startTime) {
        durationMs += endTime - startTime;
      }

      const assertions = Array.isArray(suiteItem["assertionResults"]) ? suiteItem["assertionResults"] : [];
      if (suiteItem["status"] === "failed" && assertions.length === 0) {
        totalFailuresFound += 1;
        const msgRaw =
          typeof suiteItem["message"] === "string"
            ? suiteItem["message"]
            : "Suite fallo antes de ejecutar casos.";
        const safeSuite = sanitizeReportField(rawSuiteName, REPORT_FIELD_LIMITS.suite);
        const safeFile = sanitizeReportField(rawSuiteName, REPORT_FIELD_LIMITS.file);
        const safeMsg = sanitizeReportField(msgRaw, REPORT_FIELD_LIMITS.message);
        redactions += safeSuite.redactions + safeFile.redactions + safeMsg.redactions;
        if (failures.length < maxFailures) {
          failures.push({
            source: relSource,
            framework: "vitest",
            suite: safeSuite.text,
            title: "(suite error)",
            file: safeFile.text,
            message: safeMsg.text,
          });
        }
        redactions += pushBoundedIncomplete(
          incomplete,
          relSource,
          `suite_failed_without_assertions:${rawSuiteName}`,
        );
      }

      for (const assertion of assertions) {
        if (!isPlainObject(assertion)) {
          continue;
        }
        countedFromAssertions = true;
        const status = typeof assertion["status"] === "string" ? assertion["status"] : "unknown";
        const retryReasons = Array.isArray(assertion["retryReasons"]) ? assertion["retryReasons"] : [];
        const invocations =
          typeof assertion["invocations"] === "number"
            ? assertion["invocations"]
            : retryReasons.length > 0
              ? retryReasons.length + 1
              : 1;
        const retries = Math.max(0, invocations - 1);
        if (retries > 0) {
          retriedTests += 1;
        }

        if (status === "passed") {
          calcPassed += 1;
        } else if (status === "failed") {
          calcFailed += 1;
          totalFailuresFound += 1;
          if (failures.length < maxFailures) {
            const failMsgs = Array.isArray(assertion["failureMessages"])
              ? assertion["failureMessages"].map(String).join(" | ")
              : "Fallo sin mensaje";
            const rawTitle =
              typeof assertion["fullName"] === "string"
                ? assertion["fullName"]
                : String(assertion["title"] ?? "unnamed");
            const safeSuite = sanitizeReportField(rawSuiteName, REPORT_FIELD_LIMITS.suite);
            const safeTitle = sanitizeReportField(rawTitle, REPORT_FIELD_LIMITS.title);
            const safeFile = sanitizeReportField(rawSuiteName, REPORT_FIELD_LIMITS.file);
            const safeMsg = sanitizeReportField(failMsgs, REPORT_FIELD_LIMITS.message);
            redactions += safeSuite.redactions + safeTitle.redactions + safeFile.redactions + safeMsg.redactions;
            const loc = isPlainObject(assertion["location"]) ? assertion["location"] : null;
            const locLine = typeof loc?.["line"] === "number" ? loc["line"] : undefined;
            failures.push({
              source: relSource,
              framework: "vitest",
              suite: safeSuite.text,
              title: safeTitle.text,
              file: safeFile.text,
              ...(locLine !== undefined ? { line: locLine } : {}),
              attempts: invocations,
              retries,
              message: safeMsg.text,
            });
          }
        } else if (status === "pending" || status === "skipped" || status === "todo") {
          calcSkipped += 1;
        } else {
          notRun += 1;
        }
      }
    }

    if (countedFromAssertions && passed === 0 && failed === 0 && skipped === 0) {
      passed = calcPassed;
      failed = calcFailed;
      skipped = calcSkipped;
    }
  }

  if (typeof parsed["numTotalTests"] !== "number" && !testResults) {
    incomplete.push({ source: relSource, reason: "missing_summary_fields" });
  }

  const countedTotal = passed + failed + skipped + notRun;
  const total =
    typeof parsed["numTotalTests"] === "number"
      ? Math.max(parsed["numTotalTests"], countedTotal)
      : countedTotal;
  if (total > countedTotal) {
    notRun += total - countedTotal;
    incomplete.push({ source: relSource, reason: "reported_total_exceeds_counted_results" });
  }

  return {
    summary: {
      source: relSource,
      framework: "vitest",
      passed,
      failed,
      skipped,
      notRun,
      total,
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
