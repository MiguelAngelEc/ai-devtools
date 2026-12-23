import fs from "node:fs";
import path from "node:path";
import { getStringArrayFlag, getStringFlag } from "../core/args.ts";
import { loadProjectConfig } from "../core/config.ts";
import { readFileBounded, streamFileLines, walkProjectFiles } from "../core/fs.ts";
import { estimateApproxTokens } from "../core/output.ts";
import { normalizePosixPath, redactSecrets, resolveSafeProjectPath } from "../core/security.ts";
import {
  EXIT_CODE,
  RuntimeCommandError,
  type CommandResult,
  type ParsedArgs,
  type TokenEstimate,
} from "../core/types.ts";

export interface FailureDetail {
  source: string;
  framework: "vitest" | "playwright" | "jsonl";
  suite: string;
  title: string;
  file?: string;
  line?: number;
  attempts?: number;
  retries?: number;
  message: string;
}

export interface IncompleteReportIssue {
  source: string;
  reason: string;
}

export interface ReportSourceSummary {
  source: string;
  framework: "vitest" | "playwright" | "jsonl" | "unknown";
  passed: number;
  failed: number;
  skipped: number;
  notRun: number;
  total: number;
  durationMs: number;
  retriedTests: number;
  incomplete: boolean;
}

export interface ReportsSummaryData {
  reportsAnalyzed: number;
  totals: {
    passed: number;
    failed: number;
    skipped: number;
    notRun: number;
    total: number;
    durationMs: number;
    retriedTests: number;
  };
  hasFailures: boolean;
  hasIncompleteReports: boolean;
  sources: ReportSourceSummary[];
  failures: FailureDetail[];
  failuresTruncated: boolean;
  incompleteReports: IncompleteReportIssue[];
  redactionsCount: number;
  tokenEstimate: TokenEstimate;
}

export const REPORTS_SUMMARY_HELP = `Uso: aidev reports summary [opciones]

Lee y resume reportes existentes de Vitest, Playwright y JSONL sin ejecutar pruebas (solo lectura).

Opciones:
  --file <ruta>      Archivo de reporte especifico (repetible, dentro de --project)
  --dir <ruta>       Directorio con reportes JSON/JSONL (dentro de --project)
  --limit <n>        Maximo de fallos detallados devueltos (defecto: config limits.maxItems)
  --max-bytes <n>    Limite de bytes leidos por archivo de reporte (defecto: config limits.maxReportBytes)
  --project <ruta>   Proyecto a inspeccionar (defecto: CWD)
  --config <ruta>    Ruta a aidev.config.json
  --json             Salida JSON estructurada
  --compact          Salida minima optimizada para agentes IA
  --help, -h         Muestra esta ayuda
`;

function sanitizeMessage(raw: string): { text: string; redactions: number } {
  const noAnsi = raw.replace(/\x1B\[[0-9;]*m/g, "").replace(/\r?\n+/g, " | ").trim();
  const capped = noAnsi.length > 240 ? `${noAnsi.slice(0, 237)}...` : noAnsi;
  const red = redactSecrets(capped);
  return { text: red.text, redactions: red.redactionsCount };
}

function parseVitestJson(
  relSource: string,
  parsed: Record<string, unknown>,
): { summary: ReportSourceSummary; failures: FailureDetail[]; incomplete: IncompleteReportIssue[]; redactions: number } {
  const testResults = Array.isArray(parsed["testResults"]) ? parsed["testResults"] : null;
  const incomplete: IncompleteReportIssue[] = [];
  const failures: FailureDetail[] = [];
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
      if (typeof suiteItem !== "object" || suiteItem === null) {
        continue;
      }
      const suiteObj = suiteItem as Record<string, unknown>;
      const suiteName = typeof suiteObj["name"] === "string" ? suiteObj["name"] : relSource;
      const startTime = typeof suiteObj["startTime"] === "number" ? suiteObj["startTime"] : 0;
      const endTime = typeof suiteObj["endTime"] === "number" ? suiteObj["endTime"] : 0;
      if (endTime > startTime) {
        durationMs += endTime - startTime;
      }
      if (suiteObj["status"] === "failed" && (!Array.isArray(suiteObj["assertionResults"]) || suiteObj["assertionResults"].length === 0)) {
        const msgRaw = typeof suiteObj["message"] === "string" ? suiteObj["message"] : "Suite fallo antes de ejecutar casos.";
        const san = sanitizeMessage(msgRaw);
        redactions += san.redactions;
        failures.push({
          source: relSource,
          framework: "vitest",
          suite: suiteName,
          title: "(suite error)",
          file: suiteName,
          message: san.text,
        });
        incomplete.push({ source: relSource, reason: `suite_failed_without_assertions:${suiteName}` });
      }

      const assertions = Array.isArray(suiteObj["assertionResults"]) ? suiteObj["assertionResults"] : [];
      for (const a of assertions) {
        if (typeof a !== "object" || a === null) {
          continue;
        }
        countedFromAssertions = true;
        const ao = a as Record<string, unknown>;
        const status = typeof ao["status"] === "string" ? ao["status"] : "unknown";
        const retryReasons = Array.isArray(ao["retryReasons"]) ? ao["retryReasons"] : [];
        const invocations = typeof ao["invocations"] === "number" ? ao["invocations"] : retryReasons.length > 0 ? retryReasons.length + 1 : 1;
        const retries = Math.max(0, invocations - 1);
        if (retries > 0) {
          retriedTests += 1;
        }

        if (status === "passed") {
          calcPassed += 1;
        } else if (status === "failed") {
          calcFailed += 1;
          const failMsgs = Array.isArray(ao["failureMessages"]) ? ao["failureMessages"].map(String).join(" | ") : "Fallo sin mensaje";
          const san = sanitizeMessage(failMsgs);
          redactions += san.redactions;
          const loc = typeof ao["location"] === "object" && ao["location"] !== null ? (ao["location"] as Record<string, unknown>) : null;
          failures.push({
            source: relSource,
            framework: "vitest",
            suite: suiteName,
            title: typeof ao["fullName"] === "string" ? ao["fullName"] : String(ao["title"] ?? "unnamed"),
            file: suiteName,
            line: typeof loc?.["line"] === "number" ? loc["line"] : undefined,
            attempts: invocations,
            retries,
            message: san.text,
          });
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

  const total =
    typeof parsed["numTotalTests"] === "number"
      ? Math.max(parsed["numTotalTests"], passed + failed + skipped + notRun)
      : passed + failed + skipped + notRun;
  if (total > passed + failed + skipped + notRun) {
    notRun += total - (passed + failed + skipped + notRun);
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
    incomplete,
    redactions,
  };
}

function parsePlaywrightJson(
  relSource: string,
  parsed: Record<string, unknown>,
): { summary: ReportSourceSummary; failures: FailureDetail[]; incomplete: IncompleteReportIssue[]; redactions: number } {
  const incomplete: IncompleteReportIssue[] = [];
  const failures: FailureDetail[] = [];
  let redactions = 0;

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let notRun = 0;
  let durationMs = 0;
  let retriedTests = 0;

  const visitSuite = (suite: unknown, parentTitle: string): void => {
    if (typeof suite !== "object" || suite === null) {
      return;
    }
    const s = suite as Record<string, unknown>;
    const title = typeof s["title"] === "string" && s["title"] ? (parentTitle ? `${parentTitle} > ${s["title"]}` : s["title"]) : parentTitle;
    const suiteFile = typeof s["file"] === "string" ? s["file"] : undefined;

    const specs = Array.isArray(s["specs"]) ? s["specs"] : [];
    for (const sp of specs) {
      if (typeof sp !== "object" || sp === null) {
        continue;
      }
      const specObj = sp as Record<string, unknown>;
      const specTitle = typeof specObj["title"] === "string" ? specObj["title"] : "unnamed";
      const specFile = typeof specObj["file"] === "string" ? specObj["file"] : suiteFile;
      const specLine = typeof specObj["line"] === "number" ? specObj["line"] : undefined;
      const tests = Array.isArray(specObj["tests"]) ? specObj["tests"] : [];

      for (const t of tests) {
        if (typeof t !== "object" || t === null) {
          continue;
        }
        const testObj = t as Record<string, unknown>;
        const testStatus = typeof testObj["status"] === "string" ? testObj["status"] : "";
        const results = Array.isArray(testObj["results"]) ? testObj["results"] : [];
        const attempts = results.length;
        const retries = Math.max(0, attempts - 1);
        if (retries > 0) {
          retriedTests += 1;
        }

        let lastErrorMsg = "";
        let sawInterrupted = false;

        for (const r of results) {
          if (typeof r !== "object" || r === null) {
            continue;
          }
          const ro = r as Record<string, unknown>;
          if (typeof ro["duration"] === "number") {
            durationMs += ro["duration"];
          }
          if (ro["status"] === "interrupted" || ro["status"] === "timedOut") {
            sawInterrupted = true;
          }
          const errObj = typeof ro["error"] === "object" && ro["error"] !== null ? (ro["error"] as Record<string, unknown>) : null;
          if (errObj && typeof errObj["message"] === "string") {
            lastErrorMsg = errObj["message"];
          } else if (Array.isArray(ro["errors"]) && ro["errors"].length > 0) {
            const firstErr = ro["errors"][0] as Record<string, unknown> | undefined;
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
          const san = sanitizeMessage(lastErrorMsg || "Playwright test fallo sin mensaje.");
          redactions += san.redactions;
          failures.push({
            source: relSource,
            framework: "playwright",
            suite: title || specFile || relSource,
            title: specTitle,
            file: specFile,
            line: specLine,
            attempts,
            retries,
            message: san.text,
          });
        } else if (attempts === 0 || sawInterrupted) {
          notRun += 1;
        } else {
          const lastStatus = (results[results.length - 1] as Record<string, unknown> | undefined)?.["status"];
          if (lastStatus === "passed") {
            passed += 1;
          } else if (lastStatus === "skipped") {
            skipped += 1;
          } else if (lastStatus === "failed" || lastStatus === "timedOut") {
            failed += 1;
            const san = sanitizeMessage(lastErrorMsg || `Estado final: ${String(lastStatus)}`);
            redactions += san.redactions;
            failures.push({
              source: relSource,
              framework: "playwright",
              suite: title || specFile || relSource,
              title: specTitle,
              file: specFile,
              line: specLine,
              attempts,
              retries,
              message: san.text,
            });
          } else {
            notRun += 1;
          }
        }

        if (sawInterrupted) {
          incomplete.push({ source: relSource, reason: `interrupted_or_timed_out:${specTitle}` });
        }
      }
    }

    const childSuites = Array.isArray(s["suites"]) ? s["suites"] : [];
    for (const child of childSuites) {
      visitSuite(child, title);
    }
  };

  const suites = Array.isArray(parsed["suites"]) ? parsed["suites"] : [];
  for (const s of suites) {
    visitSuite(s, "");
  }

  const stats = typeof parsed["stats"] === "object" && parsed["stats"] !== null ? (parsed["stats"] as Record<string, unknown>) : null;
  if (!stats) {
    incomplete.push({ source: relSource, reason: "missing_playwright_stats" });
  } else {
    if (typeof stats["duration"] === "number" && stats["duration"] > 0) {
      durationMs = stats["duration"];
    }
    if (passed === 0 && failed === 0 && skipped === 0) {
      passed = (typeof stats["expected"] === "number" ? stats["expected"] : 0) + (typeof stats["flaky"] === "number" ? stats["flaky"] : 0);
      failed = typeof stats["unexpected"] === "number" ? stats["unexpected"] : 0;
      skipped = typeof stats["skipped"] === "number" ? stats["skipped"] : 0;
    }
  }

  const topErrors = Array.isArray(parsed["errors"]) ? parsed["errors"] : [];
  if (topErrors.length > 0) {
    incomplete.push({ source: relSource, reason: `global_playwright_errors:${topErrors.length}` });
    for (const te of topErrors) {
      const msg = typeof te === "object" && te !== null && typeof (te as Record<string, unknown>)["message"] === "string"
        ? String((te as Record<string, unknown>)["message"])
        : String(te);
      const san = sanitizeMessage(msg);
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
    incomplete,
    redactions,
  };
}

async function parseJsonlReport(
  projectRoot: string,
  relSource: string,
  maxBytes: number,
): Promise<{ summary: ReportSourceSummary; failures: FailureDetail[]; incomplete: IncompleteReportIssue[]; redactions: number }> {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  let notRun = 0;
  let durationMs = 0;
  let retriedTests = 0;
  let malformedLines = 0;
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
      const parsed = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        malformedLines += 1;
        return;
      }
      rec = parsed as Record<string, unknown>;
    } catch {
      malformedLines += 1;
      return;
    }

    const suite = typeof rec["suite"] === "string" ? rec["suite"] : `line:${lineNum}`;
    const status = typeof rec["status"] === "string" ? rec["status"].toLowerCase() : "";

    if (typeof rec["durationMs"] === "number") {
      durationMs += rec["durationMs"];
    } else if (typeof rec["durationSec"] === "number") {
      durationMs += rec["durationSec"] * 1000;
    }

    if (typeof rec["retries"] === "number" && rec["retries"] > 0) {
      retriedTests += rec["retries"];
    }

    if (status === "no_ejecutada" || status === "not_run" || status === "aborted" || status === "timeout") {
      notRun += 1;
      incomplete.push({
        source: relSource,
        reason: `suite_${status}:${suite}${typeof rec["reason"] === "string" ? ` (${rec["reason"]})` : ""}`,
      });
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
        const msgRaw = typeof rec["error"] === "string" ? rec["error"] : typeof rec["reason"] === "string" ? rec["reason"] : `${f} prueba(s) fallida(s) en ${suite}`;
        const san = sanitizeMessage(msgRaw);
        redactions += san.redactions;
        failures.push({
          source: relSource,
          framework: "jsonl",
          suite,
          title: suite,
          attempts: typeof rec["attempts"] === "number" ? rec["attempts"] : undefined,
          retries: typeof rec["retries"] === "number" ? rec["retries"] : undefined,
          message: san.text,
        });
      }
    } else if (status === "passed" || status === "ok" || status === "pass") {
      passed += 1;
    } else if (status === "skipped") {
      skipped += 1;
    } else if (status === "failed" || status === "fail" || status === "error") {
      failed += 1;
      const msgRaw = typeof rec["error"] === "string" ? rec["error"] : typeof rec["reason"] === "string" ? rec["reason"] : `Suite ${suite} fallo`;
      const san = sanitizeMessage(msgRaw);
      redactions += san.redactions;
      failures.push({
        source: relSource,
        framework: "jsonl",
        suite,
        title: suite,
        message: san.text,
      });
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
    incomplete,
    redactions,
  };
}

function discoverCandidateReportFiles(
  projectRoot: string,
  explicitFiles: string[],
  explicitDir: string | undefined,
  configPaths: string[],
  excludedDirs: string[],
): string[] {
  const found = new Set<string>();
  const exts = new Set([".json", ".jsonl"]);

  for (const f of explicitFiles) {
    const safe = resolveSafeProjectPath(projectRoot, f, { mustExist: true });
    found.add(normalizePosixPath(path.relative(projectRoot, safe)));
  }

  if (explicitDir) {
    const walked = walkProjectFiles(projectRoot, explicitDir, excludedDirs, { maxFiles: 100, extensions: exts });
    for (const rel of walked.files) {
      found.add(rel);
    }
  }

  if (explicitFiles.length === 0 && !explicitDir) {
    for (const candidate of configPaths) {
      const abs = path.resolve(projectRoot, candidate);
      if (!fs.existsSync(abs)) {
        continue;
      }
      const safe = resolveSafeProjectPath(projectRoot, candidate, { mustExist: true });
      const stat = fs.statSync(safe);
      if (stat.isFile()) {
        found.add(normalizePosixPath(path.relative(projectRoot, safe)));
      } else if (stat.isDirectory()) {
        const walked = walkProjectFiles(projectRoot, candidate, excludedDirs, { maxFiles: 50, extensions: exts });
        for (const rel of walked.files) {
          found.add(rel);
        }
      }
    }
  }

  return [...found].sort();
}

export async function runReportsSummary(parsed: ParsedArgs): Promise<CommandResult<ReportsSummaryData>> {
  const loaded = loadProjectConfig(parsed.global.project, parsed.global.config);
  const explicitFiles = getStringArrayFlag(parsed, "file");
  const explicitDir = getStringFlag(parsed, "dir");
  const limit = parsed.global.limit ?? loaded.config.limits.maxItems;
  const maxReportBytes = parsed.global.maxBytes ?? loaded.config.limits.maxReportBytes;

  const defaultCandidates = [
    ...loaded.config.reports.vitestPaths,
    ...loaded.config.reports.playwrightPaths,
    ...loaded.config.reports.jsonlPaths,
  ];

  const reportFiles = discoverCandidateReportFiles(
    loaded.projectRoot,
    explicitFiles,
    explicitDir,
    defaultCandidates,
    loaded.config.excludedDirs,
  );

  if (reportFiles.length === 0) {
    throw new RuntimeCommandError(
      "No se encontraron reportes de Vitest, Playwright o JSONL. Pasa --file <ruta> o --dir <carpeta>, o configura 'reports' en aidev.config.json.",
    );
  }

  const sources: ReportSourceSummary[] = [];
  const allFailures: FailureDetail[] = [];
  const incompleteReports: IncompleteReportIssue[] = [];
  let redactionsCount = 0;

  for (const relSource of reportFiles) {
    const ext = path.extname(relSource).toLowerCase();
    if (ext === ".jsonl") {
      const res = await parseJsonlReport(loaded.projectRoot, relSource, maxReportBytes);
      sources.push(res.summary);
      allFailures.push(...res.failures);
      incompleteReports.push(...res.incomplete);
      redactionsCount += res.redactions;
      continue;
    }

    const read = readFileBounded(loaded.projectRoot, relSource, maxReportBytes);
    if (read.isBinary) {
      incompleteReports.push({ source: relSource, reason: "binary_file" });
      continue;
    }
    if (read.totalBytes === 0) {
      sources.push({
        source: relSource,
        framework: "unknown",
        passed: 0,
        failed: 0,
        skipped: 0,
        notRun: 0,
        total: 0,
        durationMs: 0,
        retriedTests: 0,
        incomplete: true,
      });
      incompleteReports.push({ source: relSource, reason: "empty_file" });
      continue;
    }
    if (read.truncated) {
      sources.push({
        source: relSource,
        framework: "unknown",
        passed: 0,
        failed: 0,
        skipped: 0,
        notRun: 0,
        total: 0,
        durationMs: 0,
        retriedTests: 0,
        incomplete: true,
      });
      incompleteReports.push({ source: relSource, reason: `report_exceeds_max_bytes:${read.totalBytes}>${maxReportBytes}` });
      continue;
    }

    let parsedObj: unknown;
    try {
      parsedObj = JSON.parse(read.content);
    } catch {
      sources.push({
        source: relSource,
        framework: "unknown",
        passed: 0,
        failed: 0,
        skipped: 0,
        notRun: 0,
        total: 0,
        durationMs: 0,
        retriedTests: 0,
        incomplete: true,
      });
      incompleteReports.push({ source: relSource, reason: "truncated_or_invalid_json" });
      continue;
    }

    if (typeof parsedObj !== "object" || parsedObj === null || Array.isArray(parsedObj)) {
      incompleteReports.push({ source: relSource, reason: "unexpected_json_root" });
      continue;
    }

    const obj = parsedObj as Record<string, unknown>;
    const looksVitest = "testResults" in obj || "numTotalTests" in obj || "numPassedTests" in obj;
    const looksPlaywright = "suites" in obj || ("stats" in obj && typeof obj["stats"] === "object");

    if (looksVitest) {
      const res = parseVitestJson(relSource, obj);
      sources.push(res.summary);
      allFailures.push(...res.failures);
      incompleteReports.push(...res.incomplete);
      redactionsCount += res.redactions;
    } else if (looksPlaywright) {
      const res = parsePlaywrightJson(relSource, obj);
      sources.push(res.summary);
      allFailures.push(...res.failures);
      incompleteReports.push(...res.incomplete);
      redactionsCount += res.redactions;
    } else {
      sources.push({
        source: relSource,
        framework: "unknown",
        passed: 0,
        failed: 0,
        skipped: 0,
        notRun: 0,
        total: 0,
        durationMs: 0,
        retriedTests: 0,
        incomplete: true,
      });
      incompleteReports.push({ source: relSource, reason: "unrecognized_report_format" });
    }
  }

  const totals = sources.reduce(
    (acc, s) => ({
      passed: acc.passed + s.passed,
      failed: acc.failed + s.failed,
      skipped: acc.skipped + s.skipped,
      notRun: acc.notRun + s.notRun,
      total: acc.total + s.total,
      durationMs: acc.durationMs + s.durationMs,
      retriedTests: acc.retriedTests + s.retriedTests,
    }),
    { passed: 0, failed: 0, skipped: 0, notRun: 0, total: 0, durationMs: 0, retriedTests: 0 },
  );

  const failures = allFailures.slice(0, limit);
  const failuresTruncated = allFailures.length > limit;
  const warnings: string[] = [];

  if (incompleteReports.length > 0) {
    warnings.push(`Se detectaron ${incompleteReports.length} incidencia(s) de reportes incompletos.`);
  }
  if (redactionsCount > 0) {
    warnings.push(`Se redactaron ${redactionsCount} posible(s) secreto(s) en mensajes de fallo.`);
  }

  const approxPayloadBytes = Buffer.byteLength(JSON.stringify({ totals, sources, failures, incompleteReports }), "utf8");

  const data: ReportsSummaryData = {
    reportsAnalyzed: sources.length,
    totals,
    hasFailures: totals.failed > 0 || allFailures.length > 0,
    hasIncompleteReports: incompleteReports.length > 0,
    sources,
    failures,
    failuresTruncated,
    incompleteReports,
    redactionsCount,
    tokenEstimate: estimateApproxTokens(approxPayloadBytes),
  };

  return {
    command: "reports summary",
    ok: true,
    exitCode: EXIT_CODE.OK,
    projectRoot: loaded.projectRoot,
    warnings,
    truncated: failuresTruncated,
    data,
    formatCompactJson: () => ({
      reports: data.reportsAnalyzed,
      totals: data.totals,
      hasFailures: data.hasFailures,
      incomplete: data.incompleteReports,
      failures: data.failures.map((f) => ({
        fw: f.framework,
        title: f.title,
        ...(f.file ? { file: f.line ? `${f.file}:${f.line}` : f.file } : {}),
        ...(f.retries ? { retries: f.retries } : {}),
        msg: f.message,
      })),
    }),
    formatHuman: (compact) => {
      const durationSec = (data.totals.durationMs / 1000).toFixed(2);
      if (compact) {
        const lines = [
          `REPORTS files=${data.reportsAnalyzed} total=${data.totals.total} pass=${data.totals.passed} fail=${data.totals.failed} skip=${data.totals.skipped} notRun=${data.totals.notRun} retries=${data.totals.retriedTests} dur=${durationSec}s incomplete=${data.incompleteReports.length}`,
        ];
        for (const f of data.failures) {
          const loc = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : "";
          const retryTag = f.retries ? ` [retries:${f.retries}]` : "";
          lines.push(`FAIL [${f.framework}] ${f.title}${loc}${retryTag}: ${f.message}`);
        }
        for (const inc of data.incompleteReports) {
          lines.push(`INCOMPLETE ${inc.source}: ${inc.reason}`);
        }
        return lines.join("\n");
      }

      const lines = [
        `Resumen de Reportes (${data.reportsAnalyzed} archivo(s))`,
        `  Totales:     total=${data.totals.total}, aprobadas=${data.totals.passed}, fallidas=${data.totals.failed}, omitidas=${data.totals.skipped}, no_ejecutadas=${data.totals.notRun}`,
        `  Duracion:    ${durationSec} s | Reintentos detectados: ${data.totals.retriedTests}`,
        "  Fuentes:",
      ];
      for (const s of data.sources) {
        lines.push(
          `    - ${s.source} [${s.framework}]: pass=${s.passed}, fail=${s.failed}, skip=${s.skipped}, notRun=${s.notRun}, dur=${(s.durationMs / 1000).toFixed(2)}s${s.incomplete ? " (INCOMPLETO)" : ""}`,
        );
      }
      if (data.failures.length > 0) {
        lines.push(`  Fallos relevantes (${data.failures.length}${data.failuresTruncated ? "+ truncados" : ""}):`);
        for (const f of data.failures) {
          const loc = f.file ? ` @ ${f.file}${f.line ? `:${f.line}` : ""}` : "";
          const att = f.attempts ? ` [intentos=${f.attempts}, reintentos=${f.retries ?? 0}]` : "";
          lines.push(`    - [${f.framework}] ${f.title}${loc}${att}: ${f.message}`);
        }
      }
      if (data.incompleteReports.length > 0) {
        lines.push("  Reportes incompletos:");
        for (const inc of data.incompleteReports) {
          lines.push(`    - ${inc.source}: ${inc.reason}`);
        }
      }
      return lines.join("\n");
    },
  };
}
