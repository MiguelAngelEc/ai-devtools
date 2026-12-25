import assert from "node:assert/strict";
import path from "node:path";
import { after, describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import { EXIT_CODE } from "../src/core/types.ts";
import { createTempDir, removeTempDir, writeTextFile } from "./helpers/tempEnv.ts";

describe("reports summary: Vitest, Playwright, JSONL streaming, retries, and incomplete detection", () => {
  const tempDir = createTempDir("aidev-rep-");
  after(() => removeTempDir(tempDir));

  it("parses Vitest JSON, Playwright JSON, and JSONL reports while redacting secrets and flagging incomplete runs", async () => {
    const fakeSecret = "sk_test_FAKE_REPORT_LEAK_1234567890";

    writeTextFile(
      tempDir,
      "reports/vitest.json",
      JSON.stringify({
        numTotalTests: 4,
        numPassedTests: 2,
        numFailedTests: 1,
        numPendingTests: 1,
        numTodoTests: 0,
        testResults: [
          {
            name: "tests/unit/calc.test.ts",
            status: "failed",
            startTime: 1000,
            endTime: 2250,
            assertionResults: [
              { fullName: "calc adds", status: "passed", invocations: 1 },
              { fullName: "calc retries then passes", status: "passed", invocations: 2, retryReasons: ["flaky"] },
              { fullName: "calc skips", status: "pending" },
              {
                fullName: "calc handles auth",
                status: "failed",
                invocations: 2,
                location: { line: 42 },
                failureMessages: [`AssertionError: expected 200 with token ${fakeSecret}`],
              },
            ],
          },
        ],
      }),
    );

    writeTextFile(
      tempDir,
      "reports/playwright.json",
      JSON.stringify({
        stats: { expected: 1, unexpected: 1, skipped: 1, flaky: 1, duration: 8400 },
        suites: [
          {
            title: "checkout.spec.ts",
            file: "e2e/tests/checkout.spec.ts",
            specs: [
              {
                title: "submits order",
                file: "e2e/tests/checkout.spec.ts",
                line: 15,
                tests: [{ status: "expected", results: [{ status: "passed", duration: 1200 }] }],
              },
              {
                title: "flaky reload",
                file: "e2e/tests/checkout.spec.ts",
                line: 30,
                tests: [
                  {
                    status: "flaky",
                    results: [
                      { status: "failed", duration: 1500, error: { message: "transient" } },
                      { status: "passed", duration: 1100 },
                    ],
                  },
                ],
              },
              {
                title: "skipped flow",
                file: "e2e/tests/checkout.spec.ts",
                line: 50,
                tests: [{ status: "skipped", results: [] }],
              },
              {
                title: "fails timeout",
                file: "e2e/tests/checkout.spec.ts",
                line: 72,
                tests: [
                  {
                    status: "unexpected",
                    results: [
                      { status: "failed", duration: 2000, error: { message: "Expect locator visible" } },
                      { status: "timedOut", duration: 2600, error: { message: "Test timeout of 30000ms exceeded" } },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    writeTextFile(
      tempDir,
      "reports/suites.jsonl",
      [
        JSON.stringify({ suite: "ola9-auto", status: "passed", passed: 10, failed: 0, skipped: 0, durationMs: 4200 }),
        JSON.stringify({ suite: "ola9-single", status: "no_ejecutada", reason: "memoria libre 900 MB < 1200 MB" }),
        "{broken-jsonl-line",
      ].join("\n") + "\n",
    );

    writeTextFile(tempDir, "reports/broken.json", '{"numTotalTests": 5, "testResults": [');

    const res = await runCli(["reports", "summary", "--project", tempDir, "--dir", "reports", "--json"]);
    assert.equal(res.exitCode, EXIT_CODE.OK);
    assert.equal(res.stdout.includes(fakeSecret), false, "Fake secret leaked in reports summary!");

    const env = JSON.parse(res.stdout) as {
      data: {
        reportsAnalyzed: number;
        totals: { passed: number; failed: number; skipped: number; notRun: number; retriedTests: number };
        hasFailures: boolean;
        hasIncompleteReports: boolean;
        failures: Array<{ framework: string; attempts?: number; retries?: number; message: string }>;
        incompleteReports: Array<{ source: string; reason: string }>;
        redactionsCount: number;
      };
    };

    assert.equal(env.data.reportsAnalyzed, 4);
    assert.equal(env.data.totals.passed, 2 + 2 + 10);
    assert.equal(env.data.totals.failed, 1 + 1);
    assert.equal(env.data.totals.skipped, 1 + 1);
    assert.equal(env.data.totals.notRun, 1);
    assert.ok(env.data.totals.retriedTests >= 4);
    assert.equal(env.data.hasFailures, true);
    assert.equal(env.data.hasIncompleteReports, true);
    assert.equal(env.data.redactionsCount, 1);

    // Verify incomplete reasons detected
    assert.ok(env.data.incompleteReports.some((i) => i.reason === "truncated_or_invalid_json"));
    assert.ok(env.data.incompleteReports.some((i) => i.reason.startsWith("suite_no_ejecutada:")));
    assert.ok(env.data.incompleteReports.some((i) => i.reason === "malformed_jsonl_lines:1"));
    assert.ok(env.data.incompleteReports.some((i) => i.reason.startsWith("interrupted_or_timed_out:")));

    // Verify retries & attempts captured
    const pwFail = env.data.failures.find((f) => f.framework === "playwright");
    assert.equal(pwFail?.attempts, 2);
    assert.equal(pwFail?.retries, 1);
  });

  it("streams large JSONL files incrementally and respects --limit on failures", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 150; i += 1) {
      lines.push(
        JSON.stringify({
          suite: `suite-${i}`,
          status: i < 10 ? "failed" : "passed",
          passed: i < 10 ? 0 : 3,
          failed: i < 10 ? 1 : 0,
          durationMs: 100,
          error: i < 10 ? `Failure #${i}` : undefined,
        }),
      );
    }
    writeTextFile(tempDir, "large/many.jsonl", lines.join("\n") + "\n");

    const res = await runCli([
      "reports",
      "summary",
      "--project",
      tempDir,
      "--file",
      "large/many.jsonl",
      "--limit",
      "3",
      "--json",
      "--compact",
    ]);
    assert.equal(res.exitCode, EXIT_CODE.OK);
    const payload = JSON.parse(res.stdout) as {
      truncated: boolean;
      data: { totals: { passed: number; failed: number }; failures: unknown[] };
    };
    assert.equal(payload.truncated, true);
    assert.equal(payload.data.totals.passed, 140 * 3);
    assert.equal(payload.data.totals.failed, 10);
    assert.equal(payload.data.failures.length, 3);
  });

  it("H3 & H13 regression: redacts JSONL reason/suite, bounds huge untrusted fields, strips ANSI, and ignores non-report JSON in --dir", async () => {
    const h13Dir = path.join(tempDir, "h13-suite");
    const fakeReasonPass = "FAKE_JSONL_REASON_DBPASS_999";
    const fakeSuiteToken = "sk_live_FAKE_SUITE_TOKEN_9876543210";
    const fakeTitleBearer = "OpaqueTitleBearer1234567890";
    const hugePad = "A".repeat(1200);

    // Non-report JSON files that must NOT be flagged as incomplete reports during --dir scan
    writeTextFile(h13Dir, "package.json", JSON.stringify({ name: "demo", version: "1.0.0" }));
    writeTextFile(h13Dir, "tsconfig.json", JSON.stringify({ compilerOptions: { strict: true } }));
    writeTextFile(h13Dir, "metadata.json", JSON.stringify({ env: "local", note: "not a test report" }));

    // JSONL with secrets in suite & reason, ANSI escapes, and huge strings + null values
    writeTextFile(
      h13Dir,
      "run.jsonl",
      [
        JSON.stringify({
          suite: `\x1b[33msuite-${fakeSuiteToken}-${hugePad}\x1b[0m`,
          status: "no_ejecutada",
          reason: `DB fail postgresql://admin:${fakeReasonPass}@db.invalid:5432/erp ${hugePad}`,
        }),
        JSON.stringify({ suite: null, status: "passed", passed: 2, failed: 0, durationMs: null }),
      ].join("\n") + "\n",
    );

    // Vitest report with huge title/suite/file + ANSI + secret crossing truncation boundary
    writeTextFile(
      h13Dir,
      "vitest.json",
      JSON.stringify({
        numTotalTests: 1,
        numPassedTests: 0,
        numFailedTests: 1,
        testResults: [
          {
            name: `tests/unit/${"dir/".repeat(80)}calc.test.ts`,
            status: "failed",
            assertionResults: [
              {
                fullName: `\x1b[31m${"B".repeat(250)} bearer ${fakeTitleBearer} título español ñ\x1b[0m`,
                status: "failed",
                failureMessages: [`Error ${"C".repeat(235)} bearer ${fakeTitleBearer} fin`],
              },
            ],
          },
        ],
      }),
    );

    for (const flags of [[], ["--json"], ["--compact"], ["--json", "--compact"]]) {
      const res = await runCli(["reports", "summary", "--project", tempDir, "--dir", "h13-suite", ...flags]);
      assert.equal(res.exitCode, EXIT_CODE.OK);
      assert.equal(res.stdout.includes(fakeReasonPass), false, `JSONL reason secret leaked in ${flags.join(" ")}`);
      assert.equal(res.stdout.includes(fakeSuiteToken), false, `JSONL suite secret leaked in ${flags.join(" ")}`);
      assert.equal(res.stdout.includes(fakeTitleBearer), false, `Vitest title/msg bearer leaked in ${flags.join(" ")}`);
      assert.equal(res.stdout.includes("\x1b["), false, `ANSI escaped in ${flags.join(" ")}`);
      assert.equal(res.stderr.includes(fakeReasonPass), false);
    }

    const full = await runCli(["reports", "summary", "--project", tempDir, "--dir", "h13-suite", "--json"]);
    const env = JSON.parse(full.stdout) as {
      data: {
        reportsAnalyzed: number;
        ignoredNonReportsCount: number;
        failures: Array<{ suite: string; title: string; file?: string; message: string }>;
        incompleteReports: Array<{ source: string; reason: string }>;
      };
    };
    assert.equal(env.data.reportsAnalyzed, 2);
    assert.equal(env.data.ignoredNonReportsCount, 3);
    assert.equal(
      env.data.incompleteReports.some((i) => i.source.endsWith("package.json") || i.source.endsWith("metadata.json")),
      false,
      "Non-report JSON files in --dir must not be flagged as incomplete reports",
    );
    assert.ok((env.data.failures[0]?.title.length ?? 999) <= 170, "Failure title should be bounded");
    assert.ok((env.data.failures[0]?.suite.length ?? 999) <= 130, "Failure suite should be bounded");
    assert.ok((env.data.failures[0]?.file?.length ?? 999) <= 210, "Failure file should be bounded");
    assert.ok((env.data.incompleteReports[0]?.reason.length ?? 999) <= 210, "Incomplete reason should be bounded");

    // Explicit --file on a non-report JSON MUST still warn/report as unrecognized_report_format
    const explicitNonReport = await runCli([
      "reports",
      "summary",
      "--project",
      tempDir,
      "--file",
      "h13-suite/metadata.json",
      "--json",
    ]);
    assert.equal(explicitNonReport.exitCode, EXIT_CODE.OK);
    const expEnv = JSON.parse(explicitNonReport.stdout) as {
      data: { incompleteReports: Array<{ reason: string }> };
    };
    assert.ok(expEnv.data.incompleteReports.some((i) => i.reason === "unrecognized_report_format"));
  });

  it("H14 characterization: preserves exact behavior for empty files, malformed/non-object JSON, Unicode paths, suite errors, global errors, retries, absent optional fields, and H20 secrets", async () => {
    const charDir = path.join(tempDir, "h14-char");
    const h20Token = "sk_live_H14_CHAR_TOKEN_1234567890";

    // Empty .json and .jsonl
    writeTextFile(charDir, "empty.json", "");
    writeTextFile(charDir, "empty.jsonl", "\n   \n");

    // Non-object JSON root (array) — ignored in --dir, flagged when passed with --file
    writeTextFile(charDir, "list.json", "[1, 2, 3]");

    // Malformed JSON
    writeTextFile(charDir, "invalid.json", "{bad");

    // Vitest: missing testResults + reported total > counted + suite failure without assertions + Unicode path
    writeTextFile(
      charDir,
      "módulo crédito/vitest-missing.json",
      JSON.stringify({ numTotalTests: 5, numPassedTests: 2, numFailedTests: 0 }),
    );
    writeTextFile(
      charDir,
      "módulo crédito/vitest-suite-err.json",
      JSON.stringify({
        numTotalTests: 1,
        numPassedTests: 0,
        numFailedTests: 1,
        testResults: [
          {
            name: "src/módulo crédito/fallo ñ.test.ts",
            status: "failed",
            message: `Error al importar_mod_${h20Token}`,
            assertionResults: [],
          },
        ],
      }),
    );

    // Playwright: nested suite, missing stats, global errors[], result.errors[], fallback status, absent file/line
    writeTextFile(
      charDir,
      "playwright-edge.json",
      JSON.stringify({
        suites: [
          {
            title: "root suite",
            suites: [
              {
                title: "nested ñ",
                specs: [
                  {
                    title: "err from errors array",
                    tests: [
                      {
                        status: "unexpected",
                        results: [
                          { status: "failed", duration: 150, errors: [{ message: `pw_${h20Token}` }] },
                        ],
                      },
                    ],
                  },
                  {
                    title: "fallback passed",
                    tests: [{ status: "other", results: [{ status: "passed", duration: 50 }] }],
                  },
                  {
                    title: "fallback skipped",
                    tests: [{ status: "other", results: [{ status: "skipped", duration: 10 }] }],
                  },
                  {
                    title: "fallback failed",
                    tests: [{ status: "other", results: [{ status: "failed", duration: 20 }] }],
                  },
                ],
              },
            ],
          },
        ],
        errors: [{ message: `global_${h20Token}` }, "plain global error"],
      }),
    );

    // JSONL: non-object records, durationSec, retries, string-only status variants, unknown status
    writeTextFile(
      charDir,
      "records.jsonl",
      [
        "42",
        "[]",
        JSON.stringify({ suite: "sec-ok", status: "ok", durationSec: 1.5, retries: 2 }),
        JSON.stringify({ suite: "str-skip", status: "skipped" }),
        JSON.stringify({ suite: "str-fail", status: "error", error: `jsonl_${h20Token}` }),
        JSON.stringify({ suite: "unknown-st", status: "mystery" }),
        JSON.stringify({ suite: "counts-fail", passed: 1, failed: 2, skipped: 1, attempts: 3, retries: 2 }),
      ].join("\n") + "\n",
    );

    const dirRes = await runCli(["reports", "summary", "--project", tempDir, "--dir", "h14-char", "--json"]);
    assert.equal(dirRes.exitCode, EXIT_CODE.OK);
    assert.equal(dirRes.stdout.includes(h20Token), false, "H20 token leaked in characterization run");

    const parsed = JSON.parse(dirRes.stdout) as {
      data: {
        reportsAnalyzed: number;
        ignoredNonReportsCount: number;
        totals: { passed: number; failed: number; skipped: number; notRun: number; total: number; durationMs: number; retriedTests: number };
        sources: Array<{ source: string; framework: string; passed: number; failed: number; skipped: number; notRun: number; total: number; incomplete: boolean }>;
        failures: Array<{ framework: string; suite: string; title: string; file?: string; line?: number; attempts?: number; retries?: number; message: string }>;
        incompleteReports: Array<{ source: string; reason: string }>;
        redactionsCount: number;
      };
    };

    // Deterministic sorted source order
    const sourceNames = parsed.data.sources.map((s) => s.source);
    assert.deepEqual(sourceNames, [...sourceNames].sort());
    assert.equal(parsed.data.reportsAnalyzed, 7);
    assert.equal(parsed.data.ignoredNonReportsCount, 1);

    // Exact totals across all 7 sources
    assert.deepEqual(parsed.data.totals, {
      passed: 2 + 0 + 1 + 2,
      failed: 0 + 1 + 2 + 3,
      skipped: 0 + 0 + 1 + 2,
      notRun: 3 + 0 + 0 + 1,
      total: 5 + 1 + 4 + 8,
      durationMs: 230 + 1500,
      retriedTests: 4,
    });
    assert.equal(parsed.data.redactionsCount, 4);

    // Specific incomplete reasons preserved
    const reasons = parsed.data.incompleteReports.map((i) => i.reason);
    assert.ok(reasons.includes("empty_file"));
    assert.ok(reasons.includes("truncated_or_invalid_json"));
    assert.ok(reasons.includes("missing_testResults_array"));
    assert.ok(reasons.includes("reported_total_exceeds_counted_results"));
    assert.ok(reasons.some((r) => r.startsWith("suite_failed_without_assertions:")));
    assert.ok(reasons.includes("missing_playwright_stats"));
    assert.ok(reasons.includes("global_playwright_errors:2"));
    assert.ok(reasons.includes("malformed_jsonl_lines:2"));

    // Absent optional fields are omitted (exactOptionalPropertyTypes cleanliness)
    const globalFail = parsed.data.failures.find((f) => f.title === "Playwright top-level error");
    assert.ok(globalFail);
    assert.equal("file" in globalFail, false);
    assert.equal("line" in globalFail, false);

    // Explicit --file on array root JSON flags unexpected_json_root
    const expList = await runCli(["reports", "summary", "--project", tempDir, "--file", "h14-char/list.json", "--json"]);
    assert.equal(expList.exitCode, EXIT_CODE.OK);
    const expListParsed = JSON.parse(expList.stdout) as { data: { incompleteReports: Array<{ reason: string }> } };
    assert.ok(expListParsed.data.incompleteReports.some((i) => i.reason === "unexpected_json_root"));
  });

  it("H14 characterization: preserves global counts when --limit truncates failures and reports JSONL truncation cleanly", async () => {
    const truncDir = path.join(tempDir, "h14-trunc");
    const lines = Array.from({ length: 80 }, (_, i) =>
      JSON.stringify({ suite: `s-${i}`, status: "failed", passed: 1, failed: 2, skipped: 0, error: `err-${i}` }),
    );
    writeTextFile(truncDir, "many.jsonl", lines.join("\n") + "\n");

    const tight = await runCli([
      "reports",
      "summary",
      "--project",
      tempDir,
      "--file",
      "h14-trunc/many.jsonl",
      "--max-bytes",
      "2000",
      "--limit",
      "2",
      "--json",
    ]);
    assert.equal(tight.exitCode, EXIT_CODE.OK);
    const tightData = JSON.parse(tight.stdout) as {
      data: {
        totals: { passed: number; failed: number };
        failures: unknown[];
        failuresTruncated: boolean;
        incompleteReports: Array<{ reason: string }>;
      };
    };
    assert.ok(tightData.data.totals.passed > 0 && tightData.data.totals.passed < 80);
    assert.equal(tightData.data.totals.failed, tightData.data.totals.passed * 2);
    assert.equal(tightData.data.failures.length, 2);
    assert.equal(tightData.data.failuresTruncated, true);
    assert.ok(tightData.data.incompleteReports.some((i) => i.reason.startsWith("read_truncated_at_")));
  });
});
