import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import { evaluateMemorySnapshot } from "../src/commands/memory.ts";
import { analyzeProcesses, parseTasklistCsv, sanitizeProcessName } from "../src/commands/processes.ts";
import { EXIT_CODE } from "../src/core/types.ts";

describe("doctor, memory, and processes", () => {
  it("evaluates memory thresholds accurately across ok, warn, and critical states", () => {
    const gb = 1024 ** 3;
    const th = { warnPercent: 80, criticalPercent: 90, minFreeMb: 1200 };

    const okRes = evaluateMemorySnapshot(16 * gb, 6 * gb, th);
    assert.equal(okRes.data.status, "ok");
    assert.equal(okRes.warnings.length, 0);

    const warnRes = evaluateMemorySnapshot(16 * gb, 2.5 * gb, th);
    assert.equal(warnRes.data.status, "warn");
    assert.equal(warnRes.warnings.length, 1);

    const critByPct = evaluateMemorySnapshot(16 * gb, 1.3 * gb, th);
    assert.equal(critByPct.data.status, "critical");

    const critByMinFree = evaluateMemorySnapshot(16 * gb, 900 * 1024 * 1024, th);
    assert.equal(critByMinFree.data.status, "critical");
    assert.ok(critByMinFree.warnings.some((w) => w.includes("RAM libre")));
  });

  it("enforces --fail-on-critical exit code 3 when threshold is exceeded", async () => {
    const res = await runCli(["memory", "--json", "--compact", "--critical-pct", "15", "--warn-pct", "10", "--fail-on-critical"]);
    // Any running system uses >15% RAM or we can verify min-free-mb 131072 (128GB) triggers critical on 16GB box.
    const forced = await runCli(["memory", "--json", "--compact", "--min-free-mb", "131072", "--fail-on-critical"]);
    assert.equal(forced.exitCode, EXIT_CODE.SECURITY_OR_RESOURCE_BLOCK);
    const parsed = JSON.parse(forced.stdout) as { ok: boolean; code: number; data: { status: string } };
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, 3);
    assert.equal(parsed.data.status, "critical");
    assert.ok(res.stdout.length > 0);
  });

  it("parses Spanish and English Windows tasklist CSV formats without exposing arguments", () => {
    const csv = [
      `"node.exe","15332","Console","1","135.240 KB"`,
      `"chrome.exe","18932","Console","1","643,200 K"`,
      `"claude.exe","20028","Console","1","255.400 KB"`,
    ].join("\n");

    const parsed = parseTasklistCsv(csv);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0]?.pid, 15332);
    assert.ok(Math.abs((parsed[0]?.memoryMb ?? 0) - 135240 / 1024) < 0.2);
    assert.ok(Math.abs((parsed[1]?.memoryMb ?? 0) - 643200 / 1024) < 0.2);
  });

  it("groups dev processes, detects duplicates, and strips any command-line secrets", () => {
    const sanitized = sanitizeProcessName("C:\\bin\\node.exe --token=sk_live_FAKE_SECRET_1234567890");
    assert.equal(sanitized, "node");
    assert.equal(sanitized.includes("FAKE_SECRET"), false);

    const analysis = analyzeProcesses(
      [
        { pid: 100, name: "node.exe", memoryMb: 120 },
        { pid: 101, name: "node.exe", memoryMb: 90 },
        { pid: 102, name: "node.exe", memoryMb: 85 },
        { pid: 200, name: "claude.exe", memoryMb: 250 },
        { pid: 201, name: "claude.exe", memoryMb: 210 },
        { pid: 999, name: "notepad.exe", memoryMb: 15 },
      ],
      { includeAll: false, limit: 10 },
    );

    assert.equal(analysis.totalMatchedProcesses, 5); // notepad excluded in dev scope
    assert.equal(analysis.argumentsOmittedForSecurity, true);
    assert.equal(analysis.groups.length, 2);
    assert.ok(analysis.potentialDuplicates.some((d) => d.name === "node" && d.count === 3));
    assert.ok(analysis.potentialDuplicates.some((d) => d.name === "claude" && d.count === 2));
  });

  it("runs doctor in JSON compact mode cleanly", async () => {
    const res = await runCli(["doctor", "--json", "--compact"]);
    assert.equal(res.exitCode, EXIT_CODE.OK);
    assert.equal(res.stderr, "");
    const payload = JSON.parse(res.stdout) as { cmd: string; ok: boolean; data: { node: string; git: string | null } };
    assert.equal(payload.cmd, "doctor");
    assert.equal(payload.ok, true);
    assert.ok(payload.data.node.startsWith("v22."));
  });

  it("H8 regression: validates effective memory thresholds consistently across defaults, config, CLI precedence, and all output formats", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aidev-h8-mem-"));
    try {
      // 1) Explicit inverted CLI flags must fail with exit code 2 across all formats & --fail-on-critical.
      for (const extra of [[], ["--compact"], ["--json"], ["--json", "--compact"], ["--fail-on-critical", "--json"]]) {
        const res = await runCli(["memory", "--warn-pct", "95", "--critical-pct", "80", ...extra]);
        assert.equal(
          res.exitCode,
          EXIT_CODE.USAGE_OR_CONFIG_ERROR,
          `Inverted thresholds must exit 2 for flags ${extra.join(" ")}`,
        );
        assert.equal(res.stdout, "");
        if (extra.includes("--json")) {
          const errObj = JSON.parse(res.stderr) as { ok: boolean; error: { message: string } };
          assert.equal(errObj.ok, false);
          assert.ok(errObj.error.message.includes("warn"));
        } else {
          assert.ok(res.stderr.includes("warn"));
        }
      }

      // 2) Effective inversion against defaults (default warn=80, critical=90).
      const warnAboveDefaultCrit = await runCli(["memory", "--warn-pct", "95", "--json"]);
      assert.equal(warnAboveDefaultCrit.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
      assert.equal(warnAboveDefaultCrit.stdout, "");

      const critBelowDefaultWarn = await runCli(["memory", "--critical-pct", "70", "--json"]);
      assert.equal(critBelowDefaultWarn.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
      assert.equal(critBelowDefaultWarn.stdout, "");

      // 3) Out-of-range / invalid values rejected with exit code 2.
      const invalidCases = [
        ["--warn-pct", "9"],
        ["--warn-pct", "100"],
        ["--warn-pct", "-5"],
        ["--warn-pct", "abc"],
        ["--critical-pct", "14"],
        ["--critical-pct", "101"],
        ["--min-free-mb", "0"],
        ["--min-free-mb", "63"],
        ["--min-free-mb", "131073"],
      ];
      for (const args of invalidCases) {
        const res = await runCli(["memory", ...args, "--json"]);
        assert.equal(res.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR, `Expected exit 2 for ${args.join(" ")}`);
        assert.equal(res.stdout, "");
      }

      // 4) Boundary warn-pct === critical-pct is valid per contract (warn <= critical).
      const equalRes = await runCli(["memory", "--warn-pct", "85", "--critical-pct", "85", "--json"]);
      assert.equal(equalRes.exitCode, EXIT_CODE.OK);
      const equalPayload = JSON.parse(equalRes.stdout) as {
        data: { thresholds: { warnPercent: number; criticalPercent: number } };
      };
      assert.equal(equalPayload.data.thresholds.warnPercent, 85);
      assert.equal(equalPayload.data.thresholds.criticalPercent, 85);

      // 5) Effective validation with aidev.config.json and CLI > config precedence.
      fs.writeFileSync(
        path.join(tmpDir, "aidev.config.json"),
        JSON.stringify({
          projectName: "h8-demo",
          memoryThresholds: { warnPercent: 65, criticalPercent: 75, minFreeMb: 1024 },
        }),
        "utf8",
      );

      // CLI --warn-pct 80 violates config criticalPercent=75 -> exit 2.
      const cliVsCfgWarn = await runCli(["memory", "--project", tmpDir, "--warn-pct", "80", "--json"]);
      assert.equal(cliVsCfgWarn.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);

      // CLI --critical-pct 60 violates config warnPercent=65 -> exit 2.
      const cliVsCfgCrit = await runCli(["memory", "--project", tmpDir, "--critical-pct", "60", "--json"]);
      assert.equal(cliVsCfgCrit.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);

      // CLI overrides both cleanly (50 <= 60) -> exit 0 with CLI precedence.
      const cliOverridesBoth = await runCli([
        "memory",
        "--project",
        tmpDir,
        "--warn-pct",
        "50",
        "--critical-pct",
        "60",
        "--min-free-mb",
        "512",
        "--json",
      ]);
      assert.equal(cliOverridesBoth.exitCode, EXIT_CODE.OK);
      const ovData = JSON.parse(cliOverridesBoth.stdout) as {
        data: { thresholds: { warnPercent: number; criticalPercent: number; minFreeMb: number } };
      };
      assert.equal(ovData.data.thresholds.warnPercent, 50);
      assert.equal(ovData.data.thresholds.criticalPercent, 60);
      assert.equal(ovData.data.thresholds.minFreeMb, 512);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
