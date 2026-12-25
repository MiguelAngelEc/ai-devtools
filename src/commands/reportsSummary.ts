import fs from "node:fs";
import path from "node:path";
import { getStringArrayFlag, getStringFlag } from "../core/args.ts";
import { loadProjectConfig } from "../core/config.ts";
import { readFileBounded, walkProjectFiles } from "../core/fs.ts";
import { validateCommandMaxBytes } from "../core/limits.ts";
import { estimateApproxTokens } from "../core/output.ts";
import { normalizePosixPath, resolveSafeProjectPath } from "../core/security.ts";
import {
  EXIT_CODE,
  RuntimeCommandError,
  type CommandResult,
  type ParsedArgs,
  type TokenEstimate,
} from "../core/types.ts";
import {
  isPlainObject,
  makeUnknownReportSummary,
  REPORT_FIELD_LIMITS,
  type FailureDetail,
  type IncompleteReportIssue,
  type ParsedReportResult,
  type ReportSourceSummary,
} from "../parsers/shared.ts";
import { REPORTS_SUMMARY_HELP } from "./help.ts";

export { REPORT_FIELD_LIMITS, REPORTS_SUMMARY_HELP };
export type { FailureDetail, IncompleteReportIssue, ReportSourceSummary };

export interface ReportsSummaryData {
  reportsAnalyzed: number;
  ignoredNonReportsCount: number;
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
  incompleteTruncated: boolean;
  redactionsCount: number;
  tokenEstimate: TokenEstimate;
}

const KNOWN_NON_REPORT_JSON_PATTERNS: RegExp[] = [
  /^package(-lock)?\.json$/i,
  /^tsconfig(\..+)?\.json$/i,
  /^jsconfig\.json$/i,
  /^(.*\.)?aidev\.config\.json$/i,
  /^skills-lock\.json$/i,
  /^components\.json$/i,
  /^\.?eslintrc\.json$/i,
  /^(vercel|railway|railpack|manifest)\.json$/i,
];

function isKnownNonReportJson(relPath: string): boolean {
  const base = path.posix.basename(normalizePosixPath(relPath));
  return KNOWN_NON_REPORT_JSON_PATTERNS.some((re) => re.test(base));
}

interface DiscoveredReports {
  files: string[];
  explicitSet: Set<string>;
}

function discoverCandidateReportFiles(
  projectRoot: string,
  explicitFiles: string[],
  explicitDir: string | undefined,
  configPaths: string[],
  excludedDirs: string[],
): DiscoveredReports {
  const found = new Set<string>();
  const explicitSet = new Set<string>();
  const exts = new Set([".json", ".jsonl"]);

  for (const f of explicitFiles) {
    const safe = resolveSafeProjectPath(projectRoot, f, { mustExist: true });
    const rel = normalizePosixPath(path.relative(projectRoot, safe));
    found.add(rel);
    explicitSet.add(rel);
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

  return { files: [...found].sort(), explicitSet };
}

export async function runReportsSummary(parsed: ParsedArgs): Promise<CommandResult<ReportsSummaryData>> {
  const loaded = loadProjectConfig(parsed.global.project, parsed.global.config);
  const explicitFiles = getStringArrayFlag(parsed, "file");
  const explicitDir = getStringFlag(parsed, "dir");
  const limit = parsed.global.limit ?? loaded.config.limits.maxItems;
  const cliMaxReportBytes = validateCommandMaxBytes("reports summary", parsed.global.maxBytes);
  const maxReportBytes = cliMaxReportBytes ?? loaded.config.limits.maxReportBytes;

  const defaultCandidates = [
    ...loaded.config.reports.vitestPaths,
    ...loaded.config.reports.playwrightPaths,
    ...loaded.config.reports.jsonlPaths,
  ];

  const discovered = discoverCandidateReportFiles(
    loaded.projectRoot,
    explicitFiles,
    explicitDir,
    defaultCandidates,
    loaded.config.excludedDirs,
  );

  if (discovered.files.length === 0) {
    throw new RuntimeCommandError(
      "No se encontraron reportes de Vitest, Playwright o JSONL. Pasa --file <ruta> o --dir <carpeta>, o configura 'reports' en aidev.config.json.",
    );
  }

  const sources: ReportSourceSummary[] = [];
  const allFailures: FailureDetail[] = [];
  const allIncomplete: IncompleteReportIssue[] = [];
  let totalFailuresFound = 0;
  let ignoredNonReportsCount = 0;
  let redactionsCount = 0;

  // Lazy per-format parser cache for the lifetime of this single invocation only.
  let vitestParser: ((rel: string, obj: Record<string, unknown>, max: number) => ParsedReportResult) | null = null;
  let playwrightParser: ((rel: string, obj: Record<string, unknown>, max: number) => ParsedReportResult) | null = null;
  let jsonlParser:
    | ((root: string, rel: string, maxB: number, maxF: number) => Promise<ParsedReportResult>)
    | null = null;

  const appendParsedResult = (res: ParsedReportResult): void => {
    sources.push(res.summary);
    allFailures.push(...res.failures);
    totalFailuresFound += res.totalFailuresFound;
    allIncomplete.push(...res.incomplete);
    redactionsCount += res.redactions;
  };

  for (const relSource of discovered.files) {
    const isExplicit = discovered.explicitSet.has(relSource);
    const ext = path.extname(relSource).toLowerCase();

    // H13: Skip known non-report config/manifest JSON files during directory discovery.
    if (!isExplicit && ext === ".json" && isKnownNonReportJson(relSource)) {
      ignoredNonReportsCount += 1;
      continue;
    }

    const remainingFailureBudget = Math.max(0, limit - allFailures.length);

    if (ext === ".jsonl") {
      jsonlParser ??= (await import("../parsers/jsonl.ts")).parseJsonlReport;
      appendParsedResult(await jsonlParser(loaded.projectRoot, relSource, maxReportBytes, remainingFailureBudget));
      continue;
    }

    const read = readFileBounded(loaded.projectRoot, relSource, maxReportBytes);
    if (read.isBinary) {
      allIncomplete.push({ source: relSource, reason: "binary_file" });
      continue;
    }
    if (read.totalBytes === 0) {
      sources.push(makeUnknownReportSummary(relSource));
      allIncomplete.push({ source: relSource, reason: "empty_file" });
      continue;
    }
    if (read.truncated) {
      sources.push(makeUnknownReportSummary(relSource));
      allIncomplete.push({ source: relSource, reason: `report_exceeds_max_bytes:${read.totalBytes}>${maxReportBytes}` });
      continue;
    }

    let parsedObj: unknown;
    try {
      parsedObj = JSON.parse(read.content);
    } catch {
      sources.push(makeUnknownReportSummary(relSource));
      allIncomplete.push({ source: relSource, reason: "truncated_or_invalid_json" });
      continue;
    }

    if (!isPlainObject(parsedObj)) {
      if (isExplicit) {
        allIncomplete.push({ source: relSource, reason: "unexpected_json_root" });
      } else {
        ignoredNonReportsCount += 1;
      }
      continue;
    }

    const looksVitest = "testResults" in parsedObj || "numTotalTests" in parsedObj || "numPassedTests" in parsedObj;
    const looksPlaywright = "suites" in parsedObj || isPlainObject(parsedObj["stats"]);

    if (looksVitest) {
      vitestParser ??= (await import("../parsers/vitest.ts")).parseVitestJson;
      appendParsedResult(vitestParser(relSource, parsedObj, remainingFailureBudget));
    } else if (looksPlaywright) {
      playwrightParser ??= (await import("../parsers/playwright.ts")).parsePlaywrightJson;
      appendParsedResult(playwrightParser(relSource, parsedObj, remainingFailureBudget));
    } else if (isExplicit) {
      sources.push(makeUnknownReportSummary(relSource));
      allIncomplete.push({ source: relSource, reason: "unrecognized_report_format" });
    } else {
      ignoredNonReportsCount += 1;
    }
  }

  if (sources.length === 0 && allIncomplete.length === 0) {
    throw new RuntimeCommandError(
      `No se encontraron reportes reconocibles de Vitest, Playwright o JSONL (${ignoredNonReportsCount} archivo(s) JSON ajenos omitidos).`,
    );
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
  const failuresTruncated = totalFailuresFound > failures.length;
  const incompleteReports = allIncomplete.slice(0, REPORT_FIELD_LIMITS.maxIncompleteIssues);
  const incompleteTruncated = allIncomplete.length > incompleteReports.length;
  const warnings: string[] = [];

  if (incompleteReports.length > 0) {
    warnings.push(`Se detectaron ${allIncomplete.length} incidencia(s) de reportes incompletos.`);
  }
  if (redactionsCount > 0) {
    warnings.push(`Se redactaron ${redactionsCount} posible(s) secreto(s) en campos de reportes.`);
  }

  const approxPayloadBytes = Buffer.byteLength(
    JSON.stringify({ totals, sources, failures, incompleteReports }),
    "utf8",
  );

  const data: ReportsSummaryData = {
    reportsAnalyzed: sources.length,
    ignoredNonReportsCount,
    totals,
    hasFailures: totals.failed > 0 || totalFailuresFound > 0,
    hasIncompleteReports: incompleteReports.length > 0,
    sources,
    failures,
    failuresTruncated,
    incompleteReports,
    incompleteTruncated,
    redactionsCount,
    tokenEstimate: estimateApproxTokens(approxPayloadBytes),
  };

  return {
    command: "reports summary",
    ok: true,
    exitCode: EXIT_CODE.OK,
    projectRoot: loaded.projectRoot,
    warnings,
    truncated: failuresTruncated || incompleteTruncated,
    data,
    formatCompactJson: () => ({
      reports: data.reportsAnalyzed,
      ...(data.ignoredNonReportsCount > 0 ? { ignoredNonReports: data.ignoredNonReportsCount } : {}),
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
