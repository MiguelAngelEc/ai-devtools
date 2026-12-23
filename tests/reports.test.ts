import assert from "node:assert/strict";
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
});
