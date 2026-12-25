import { sanitizeExternalText } from "../core/security.ts";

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

export interface ParsedReportResult {
  summary: ReportSourceSummary;
  failures: FailureDetail[];
  totalFailuresFound: number;
  incomplete: IncompleteReportIssue[];
  redactions: number;
}

export const REPORT_FIELD_LIMITS = {
  suite: 120,
  title: 160,
  file: 200,
  message: 240,
  incompleteReason: 200,
  maxIncompleteIssues: 50,
} as const;

/** Shared narrowing guard replacing repetitive `as Record<string, unknown>` casts. */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sanitizeReportField(raw: string, maxChars: number): { text: string; redactions: number } {
  const res = sanitizeExternalText(raw, { maxChars, singleLine: true });
  return { text: res.text, redactions: res.redactionsCount };
}

export function makeUnknownReportSummary(source: string): ReportSourceSummary {
  return {
    source,
    framework: "unknown",
    passed: 0,
    failed: 0,
    skipped: 0,
    notRun: 0,
    total: 0,
    durationMs: 0,
    retriedTests: 0,
    incomplete: true,
  };
}

export function pushBoundedIncomplete(
  incomplete: IncompleteReportIssue[],
  source: string,
  rawReason: string,
): number {
  const safe = sanitizeReportField(rawReason, REPORT_FIELD_LIMITS.incompleteReason);
  if (incomplete.length < REPORT_FIELD_LIMITS.maxIncompleteIssues) {
    incomplete.push({ source, reason: safe.text });
  }
  return safe.redactions;
}
