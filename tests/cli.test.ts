import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import { EXIT_CODE } from "../src/core/types.ts";

describe("CLI universal contract: help, flags, exit codes, and stdout/stderr separation", () => {
  it("prints root help and per-command help cleanly with exit 0", async () => {
    const root = await runCli(["--help"]);
    assert.equal(root.exitCode, EXIT_CODE.OK);
    assert.equal(root.stderr, "");
    assert.ok(root.stdout.includes("aidev doctor"));
    assert.ok(root.stdout.includes("aidev reports summary"));

    for (const argv of [
      ["doctor", "--help"],
      ["memory", "--help"],
      ["processes", "--help"],
      ["git", "summary", "--help"],
      ["git", "diff", "--help"],
      ["reports", "summary", "--help"],
    ]) {
      const h = await runCli(argv);
      assert.equal(h.exitCode, EXIT_CODE.OK);
      assert.equal(h.stderr, "");
      assert.ok(h.stdout.includes("Uso:"));
    }
  });

  it("returns exit code 2 and writes only to stderr on invalid command or flags", async () => {
    const badCmd = await runCli(["nonexistent", "--json"]);
    assert.equal(badCmd.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
    assert.equal(badCmd.stdout, "");
    const errJson = JSON.parse(badCmd.stderr) as { ok: boolean; exitCode: number; error: { code: string } };
    assert.equal(errJson.ok, false);
    assert.equal(errJson.exitCode, 2);
    assert.equal(errJson.error.code, "CLI_USAGE_ERROR");

    const badCompact = await runCli(["nonexistent", "--json", "--compact"]);
    assert.equal(badCompact.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
    assert.equal(badCompact.stdout, "");
    const errCompact = JSON.parse(badCompact.stderr) as { ok: boolean; code: number; error: { code: string } };
    assert.equal(errCompact.ok, false);
    assert.equal(errCompact.code, 2);
    assert.equal(errCompact.error.code, "CLI_USAGE_ERROR");

    const badLimit = await runCli(["memory", "--limit", "abc"]);
    assert.equal(badLimit.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
    assert.equal(badLimit.stdout, "");
    assert.ok(badLimit.stderr.includes("CLI_USAGE_ERROR"));
  });

  it("produces smaller output in --compact mode than normal JSON mode", async () => {
    const normal = await runCli(["memory", "--json"]);
    const compactJson = await runCli(["memory", "--json", "--compact"]);
    const compactHuman = await runCli(["memory", "--compact"]);

    assert.equal(normal.exitCode, EXIT_CODE.OK);
    assert.equal(compactJson.exitCode, EXIT_CODE.OK);
    assert.equal(compactHuman.exitCode, EXIT_CODE.OK);
    assert.ok(compactJson.stdout.length < normal.stdout.length);
    assert.ok(compactHuman.stdout.length < compactJson.stdout.length);

    const parsedNormal = JSON.parse(normal.stdout) as { meta: { tokenEstimate: { method: string } } };
    assert.equal(parsedNormal.meta.tokenEstimate.method, "utf8_bytes_div_4_approx");
  });
});
