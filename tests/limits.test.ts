import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import { DEFAULT_CONFIG, validateConfigObject } from "../src/core/config.ts";
import { computeGitDiffSubprocessMaxBuffer, LIMITS } from "../src/core/limits.ts";
import { truncateUtf8 } from "../src/core/output.ts";
import { EXIT_CODE } from "../src/core/types.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTinyGitRepo(): string {
  const dir = makeTempDir("aidev-h19-git-");
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" });
  git(["init", "-b", "main"]);
  git(["config", "user.email", "h19@example.local"]);
  git(["config", "user.name", "H19 Test"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "app.ts"), "export const v = 1;\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "init"]);
  fs.writeFileSync(
    path.join(dir, "src", "app.ts"),
    'export const v = 2;\n// fake token sk_live_H19_SYNTH_SECRET_9876543210\n',
    "utf8",
  );
  return dir;
}

describe("H19 regression: independent byte limits per command and safe truncation", () => {
  it("preserves all existing default limits unchanged and caps git diff subprocess buffer at 8 MiB", () => {
    assert.equal(DEFAULT_CONFIG.limits.maxItems, 30);
    assert.equal(DEFAULT_CONFIG.limits.maxDiffBytes, 32_768);
    assert.equal(DEFAULT_CONFIG.limits.maxFileBytes, 65_536);
    assert.equal(DEFAULT_CONFIG.limits.maxReportBytes, 2_097_152);

    // Default/small diff keeps 4 MiB headroom for clean truncation; max 5 MB never reaches 20 MB or 80 MB.
    assert.equal(computeGitDiffSubprocessMaxBuffer(32_768), 4 * 1024 * 1024);
    assert.equal(computeGitDiffSubprocessMaxBuffer(2_000_000), 4 * 1024 * 1024);
    assert.equal(computeGitDiffSubprocessMaxBuffer(5_000_000), 5_000_000 + 1024 * 1024);
    assert.ok(computeGitDiffSubprocessMaxBuffer(5_000_000) <= LIMITS.subprocess.gitDiffMaxBufferBytes);
    assert.equal(computeGitDiffSubprocessMaxBuffer(20_000_000), LIMITS.subprocess.gitDiffMaxBufferBytes);
  });

  it("enforces independent --max-bytes ceilings: rejects >5 MB on git diff and general commands while allowing up to 20 MB on reports summary", async () => {
    const repoDir = makeTinyGitRepo();
    try {
      // Exact maximum allowed on git diff (5,000,000) succeeds and produces valid JSON with redacted secret.
      const gitAtMax = await runCli(["git", "diff", "--project", repoDir, "--max-bytes", "5000000", "--json"]);
      assert.equal(gitAtMax.exitCode, EXIT_CODE.OK);
      assert.equal(gitAtMax.stderr, "");
      const parsedGit = JSON.parse(gitAtMax.stdout) as { ok: boolean; data: { diff: string; redactionsCount: number } };
      assert.equal(parsedGit.ok, true);
      assert.equal(parsedGit.data.diff.includes("H19_SYNTH_SECRET"), false);
      assert.ok(parsedGit.data.redactionsCount >= 1);

      // Immediately above git diff ceiling (5,000,001) and 20,000,000 must be rejected with exit code 2.
      const gitOverOne = await runCli(["git", "diff", "--project", repoDir, "--max-bytes", "5000001", "--json"]);
      assert.equal(gitOverOne.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
      assert.equal(gitOverOne.stdout, "");
      const errOverOne = JSON.parse(gitOverOne.stderr) as {
        ok: boolean;
        exitCode: number;
        error: { message: string };
      };
      assert.equal(errOverOne.ok, false);
      assert.equal(errOverOne.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
      assert.ok(errOverOne.error.message.includes("5000000"));

      const gitAt20Mb = await runCli(["git", "diff", "--project", repoDir, "--max-bytes", "20000000", "--json"]);
      assert.equal(gitAt20Mb.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
      assert.equal(gitAt20Mb.stdout, "");

      // Non-report commands (e.g., memory, git summary) also reject >5,000,000.
      const memAtMax = await runCli(["memory", "--max-bytes", "5000000", "--json", "--compact"]);
      assert.equal(memAtMax.exitCode, EXIT_CODE.OK);
      const memOver = await runCli(["memory", "--max-bytes", "5000001", "--json", "--compact"]);
      assert.equal(memOver.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
      assert.equal(memOver.stdout, "");
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("rejects negative, zero, below-minimum, non-integer, and over-20MB values in --max-bytes across commands", async () => {
    const invalidValues = ["-1", "0", "255", "abc", "12.5", "20000001"];
    for (const val of invalidValues) {
      const resGit = await runCli(["git", "diff", "--max-bytes", val, "--json"]);
      assert.equal(resGit.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR, `git diff should reject --max-bytes=${val}`);
      assert.equal(resGit.stdout, "");
      const parsedErr = JSON.parse(resGit.stderr) as { ok: boolean; code: number };
      assert.equal(parsedErr.ok, false);

      const resRep = await runCli(["reports", "summary", "--max-bytes", val, "--json"]);
      assert.equal(resRep.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR, `reports summary should reject --max-bytes=${val}`);
      assert.equal(resRep.stdout, "");
    }

    // Config validation keeps independent ceilings: maxDiffBytes/maxFileBytes <= 2 MB, maxReportBytes <= 20 MB.
    assert.throws(() => validateConfigObject({ limits: { maxDiffBytes: 2_000_001 } }, "demo"));
    assert.throws(() => validateConfigObject({ limits: { maxFileBytes: 2_000_001 } }, "demo"));
    assert.throws(() => validateConfigObject({ limits: { maxReportBytes: 20_000_001 } }, "demo"));
    const okCfg = validateConfigObject(
      { limits: { maxDiffBytes: 2_000_000, maxFileBytes: 2_000_000, maxReportBytes: 20_000_000 } },
      "demo",
    );
    assert.equal(okCfg.limits.maxDiffBytes, 2_000_000);
    assert.equal(okCfg.limits.maxReportBytes, 20_000_000);
  });

  it("supports reports >10 MB up to 20,000,000 bytes while preserving CLI > config precedence and valid JSON", async () => {
    const projDir = makeTempDir("aidev-h19-reports-");
    try {
      const repDir = path.join(projDir, "reports");
      fs.mkdirSync(repDir, { recursive: true });

      // Write a ~10.3 MB synthetic JSONL report streaming line-by-line (cleaned up in finally).
      const bigJsonlPath = path.join(repDir, "large.jsonl");
      const padLine = JSON.stringify({ status: "passed", durationMs: 1, pad: "x".repeat(400) }) + "\n";
      const linesCount = Math.ceil((10.3 * 1024 * 1024) / Buffer.byteLength(padLine, "utf8"));
      const chunk = padLine.repeat(200);
      const fd = fs.openSync(bigJsonlPath, "w");
      try {
        let written = 0;
        while (written < linesCount) {
          const batch = Math.min(200, linesCount - written);
          fs.writeSync(fd, batch === 200 ? chunk : padLine.repeat(batch));
          written += batch;
        }
      } finally {
        fs.closeSync(fd);
      }

      // Config sets maxReportBytes = 100 KB (smaller than file), CLI overrides to 20,000,000 (exact max).
      fs.writeFileSync(
        path.join(projDir, "aidev.config.json"),
        JSON.stringify({ projectName: "h19-rep", limits: { maxReportBytes: 100_000 } }),
        "utf8",
      );

      // Without CLI override, config cap (100 KB) truncates streaming cleanly and reports incomplete.
      const byConfig = await runCli(["reports", "summary", "--project", projDir, "--file", "reports/large.jsonl", "--json"]);
      assert.equal(byConfig.exitCode, EXIT_CODE.OK);
      const parsedCfg = JSON.parse(byConfig.stdout) as {
        data: { totals: { passed: number }; incompleteReports: { reason: string }[] };
      };
      assert.ok(parsedCfg.data.totals.passed < linesCount);
      assert.ok(parsedCfg.data.incompleteReports.some((i) => i.reason.includes("read_truncated_at_")));

      // With CLI --max-bytes 20000000 (CLI > config precedence), full >10 MB JSONL is processed without truncation.
      const byCli = await runCli([
        "reports",
        "summary",
        "--project",
        projDir,
        "--file",
        "reports/large.jsonl",
        "--max-bytes",
        "20000000",
        "--json",
      ]);
      assert.equal(byCli.exitCode, EXIT_CODE.OK);
      assert.equal(byCli.stderr, "");
      const parsedCli = JSON.parse(byCli.stdout) as {
        ok: boolean;
        data: { totals: { passed: number }; incompleteReports: unknown[] };
      };
      assert.equal(parsedCli.ok, true);
      assert.equal(parsedCli.data.totals.passed, linesCount);
      assert.equal(parsedCli.data.incompleteReports.length, 0);
    } finally {
      fs.rmSync(projDir, { recursive: true, force: true });
    }
  });

  it("respects CLI > config precedence in git diff, keeps --json valid under tight --max-bytes, and truncates Unicode cleanly on UTF-8 byte boundaries", async () => {
    // Direct UTF-8 boundary check with 2-byte (ñ, ó) and 4-byte (🔥) characters: never emit U+FFFD or exceed maxBytes.
    const unicodeSample = "ñó🔥áéíóú-línea-final";
    for (let maxB = 1; maxB <= Buffer.byteLength(unicodeSample, "utf8"); maxB += 1) {
      const cut = truncateUtf8(unicodeSample, maxB);
      assert.ok(
        Buffer.byteLength(cut.text, "utf8") <= maxB,
        `truncateUtf8(${maxB}) exceeded byte limit: ${Buffer.byteLength(cut.text, "utf8")}`,
      );
      assert.equal(cut.text.includes("\uFFFD"), false, `truncateUtf8(${maxB}) emitted replacement char U+FFFD`);
    }

    const repoDir = makeTinyGitRepo();
    try {
      // Create a larger Unicode change and config maxDiffBytes = 4096; CLI --max-bytes 256 must win and keep JSON valid.
      fs.writeFileSync(
        path.join(repoDir, "aidev.config.json"),
        JSON.stringify({ projectName: "h19-git", limits: { maxDiffBytes: 4096 } }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(repoDir, "src", "app.ts"),
        `export const titulo = "${"facturación-ñó-".repeat(40)}";\n`,
        "utf8",
      );

      const tightJson = await runCli(["git", "diff", "--project", repoDir, "--max-bytes", "256", "--json"]);
      assert.equal(tightJson.exitCode, EXIT_CODE.OK);
      assert.equal(tightJson.stderr, "");
      // JSON itself must NEVER be truncated into invalid JSON; only data.diff is bounded by 256 bytes.
      const parsed = JSON.parse(tightJson.stdout) as {
        data: { diff: string; diffBytes: number; truncated: boolean; omittedBytes: number };
      };
      assert.equal(parsed.data.truncated, true);
      assert.ok(parsed.data.diffBytes <= 256);
      assert.ok(parsed.data.omittedBytes > 0);
      assert.equal(parsed.data.diff.includes("\uFFFD"), false);

      // Secret accidentally placed inside an invalid --max-bytes value must be redacted in stderr error output.
      const secretArgErr = await runCli(["git", "diff", "--max-bytes", "sk_live_FAKE_ERR_SECRET_1122334455", "--json"]);
      assert.equal(secretArgErr.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
      assert.equal(secretArgErr.stdout, "");
      assert.equal(secretArgErr.stderr.includes("FAKE_ERR_SECRET"), false);
      const parsedSecretErr = JSON.parse(secretArgErr.stderr) as { ok: boolean; error: { message: string } };
      assert.equal(parsedSecretErr.ok, false);
      assert.ok(parsedSecretErr.error.message.includes("[REDACTED_TOKEN]"));
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
