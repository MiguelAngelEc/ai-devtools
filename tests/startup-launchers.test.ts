import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { EXIT_CODE } from "../src/core/types.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_TS = path.join(ROOT, "src", "cli.ts");
const MJS_BIN = path.join(ROOT, "bin", "aidev.mjs");
const PS1_BIN = path.join(ROOT, "bin", "aidev.ps1");
const STRIP_FLAGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];

function traceLoadedSrcModules(cliArgs: string[]): { exitCode: number; stdout: string; modules: string[] } {
  const traceFile = path.join(os.tmpdir(), `aidev-modtrace-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
  const hookSrc = `
import fs from "node:fs";
export async function load(url, context, nextLoad) {
  if (url.includes("/src/") && url.endsWith(".ts")) {
    const idx = url.indexOf("/src/");
    fs.appendFileSync(${JSON.stringify(traceFile)}, url.slice(idx + 1) + "\\n");
  }
  return nextLoad(url, context);
}
`;
  const registerCode = `import { register } from "node:module"; register("data:text/javascript,${encodeURIComponent(hookSrc)}");`;
  try {
    const res = spawnSync(
      process.execPath,
      [...STRIP_FLAGS, "--import", `data:text/javascript,${encodeURIComponent(registerCode)}`, CLI_TS, ...cliArgs],
      { cwd: ROOT, encoding: "utf8", windowsHide: true },
    );
    const raw = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, "utf8") : "";
    const modules = [...new Set(raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))].sort();
    return { exitCode: res.status ?? -1, stdout: res.stdout ?? "", modules };
  } finally {
    fs.rmSync(traceFile, { force: true });
  }
}

describe("startup lazy loading and launchers (H11)", () => {
  it("loads only required modules per command via dynamic imports", () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "aidev-lazy-ws-"));
    try {
      const git = (a: string[]) => execFileSync("git", a, { cwd: ws, stdio: "pipe", windowsHide: true });
      git(["init", "-b", "main"]);
      git(["config", "user.name", "Lazy"]);
      git(["config", "user.email", "lazy@local"]);
      fs.mkdirSync(path.join(ws, "reports"), { recursive: true });
      fs.writeFileSync(path.join(ws, "a.txt"), "1\n", "utf8");
      git(["add", "."]);
      git(["commit", "-m", "init"]);
      fs.writeFileSync(
        path.join(ws, "reports", "vitest.json"),
        JSON.stringify({ numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, testResults: [] }),
        "utf8",
      );

      // 1) --version loads ONLY cli.ts and types.ts
      const ver = traceLoadedSrcModules(["--version"]);
      assert.equal(ver.exitCode, EXIT_CODE.OK);
      assert.deepEqual(ver.modules, ["src/cli.ts", "src/core/types.ts"]);

      // 2) --help loads ONLY cli.ts, commands/help.ts, and types.ts
      const help = traceLoadedSrcModules(["--help"]);
      assert.equal(help.exitCode, EXIT_CODE.OK);
      assert.deepEqual(help.modules, ["src/cli.ts", "src/commands/help.ts", "src/core/types.ts"]);

      // 3) per-command help avoids loading the command implementation and security/output
      const diffHelp = traceLoadedSrcModules(["git", "diff", "--help"]);
      assert.equal(diffHelp.exitCode, EXIT_CODE.OK);
      assert.equal(diffHelp.modules.includes("src/commands/gitDiff.ts"), false);
      assert.equal(diffHelp.modules.includes("src/core/security.ts"), false);

      // 4) memory avoids doctor, git, processes, and reports
      const mem = traceLoadedSrcModules(["memory", "--project", ws, "--compact"]);
      assert.equal(mem.exitCode, EXIT_CODE.OK);
      assert.equal(mem.modules.includes("src/commands/memory.ts"), true);
      for (const forbidden of [
        "src/commands/doctor.ts",
        "src/commands/processes.ts",
        "src/commands/gitSummary.ts",
        "src/commands/gitDiff.ts",
        "src/commands/reportsSummary.ts",
        "src/core/git.ts",
        "src/core/pathResolver.ts",
        "src/core/fs.ts",
        "src/parsers/shared.ts",
        "src/parsers/vitest.ts",
        "src/parsers/playwright.ts",
        "src/parsers/jsonl.ts",
      ]) {
        assert.equal(mem.modules.includes(forbidden), false, `memory must not load ${forbidden}`);
      }

      // 5) doctor --fast avoids reports, git, memory, processes
      const doc = traceLoadedSrcModules(["doctor", "--fast", "--project", ws, "--compact"]);
      assert.equal(doc.exitCode, EXIT_CODE.OK);
      assert.equal(doc.modules.includes("src/commands/doctor.ts"), true);
      assert.equal(doc.modules.includes("src/commands/reportsSummary.ts"), false);
      assert.equal(doc.modules.includes("src/core/git.ts"), false);

      // 6) git summary avoids doctor, memory, processes, gitDiff, reports
      const gs = traceLoadedSrcModules(["git", "summary", "--project", ws, "--compact"]);
      assert.equal(gs.exitCode, EXIT_CODE.OK);
      assert.equal(gs.modules.includes("src/commands/gitSummary.ts"), true);
      assert.equal(gs.modules.includes("src/commands/gitDiff.ts"), false);
      assert.equal(gs.modules.includes("src/commands/reportsSummary.ts"), false);
      assert.equal(gs.modules.includes("src/commands/doctor.ts"), false);

      // 7) reports summary on Vitest-only dir loads vitest parser only (no playwright/jsonl/git/doctor)
      const rs = traceLoadedSrcModules(["reports", "summary", "--project", ws, "--dir", "reports", "--compact"]);
      assert.equal(rs.exitCode, EXIT_CODE.OK);
      assert.equal(rs.modules.includes("src/commands/reportsSummary.ts"), true);
      assert.equal(rs.modules.includes("src/parsers/shared.ts"), true);
      assert.equal(rs.modules.includes("src/parsers/vitest.ts"), true);
      assert.equal(rs.modules.includes("src/parsers/playwright.ts"), false);
      assert.equal(rs.modules.includes("src/parsers/jsonl.ts"), false);
      assert.equal(rs.modules.includes("src/core/git.ts"), false);
      assert.equal(rs.modules.includes("src/commands/doctor.ts"), false);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("works from an unrelated Unicode CWD via direct TS, bin/aidev.mjs (1-proc and compat), and bin/aidev.ps1 preserving stdout, stderr, and exit codes", () => {
    const unicodeCwd = fs.mkdtempSync(path.join(os.tmpdir(), "aidev-cwd-ñ ó-"));
    try {
      const launchers: Array<{ name: string; exe: string; prefix: string[] }> = [
        { name: "direct_ts", exe: process.execPath, prefix: [...STRIP_FLAGS, CLI_TS] },
        { name: "mjs_single_proc", exe: process.execPath, prefix: [...STRIP_FLAGS, MJS_BIN] },
        { name: "mjs_compat_fallback", exe: process.execPath, prefix: [MJS_BIN] },
      ];
      if (process.platform === "win32") {
        launchers.push({ name: "ps1_launcher", exe: "pwsh", prefix: ["-NoProfile", "-File", PS1_BIN] });
      }

      for (const l of launchers) {
        // Exit 0 + clean stdout on --version
        const ver = spawnSync(l.exe, [...l.prefix, "--version"], {
          cwd: unicodeCwd,
          encoding: "utf8",
          windowsHide: true,
        });
        assert.equal(ver.status, EXIT_CODE.OK, `${l.name} --version failed`);
        assert.match(ver.stdout.trim(), /^aidev \d+\.\d+\.\d+$/);
        assert.equal(ver.stderr, "", `${l.name} --version polluted stderr: ${ver.stderr}`);

        // Exit 2 + valid JSON on stderr (empty stdout) on H19 invalid --max-bytes
        const errRes = spawnSync(l.exe, [...l.prefix, "git", "diff", "--max-bytes", "5000001", "--json"], {
          cwd: unicodeCwd,
          encoding: "utf8",
          windowsHide: true,
        });
        assert.equal(errRes.status, EXIT_CODE.USAGE_OR_CONFIG_ERROR, `${l.name} should propagate exit code 2`);
        assert.equal(errRes.stdout, "", `${l.name} should keep stdout empty on error`);
        const parsedErr = JSON.parse(errRes.stderr) as { ok: boolean; exitCode: number };
        assert.equal(parsedErr.ok, false);
        assert.equal(parsedErr.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);

        // Exit 3 propagation on memory --fail-on-critical
        const critRes = spawnSync(
          l.exe,
          [...l.prefix, "memory", "--min-free-mb", "131072", "--fail-on-critical", "--json", "--compact"],
          { cwd: unicodeCwd, encoding: "utf8", windowsHide: true },
        );
        assert.equal(critRes.status, EXIT_CODE.SECURITY_OR_RESOURCE_BLOCK, `${l.name} should propagate exit code 3`);
        const parsedCrit = JSON.parse(critRes.stdout) as { ok: boolean; code: number };
        assert.equal(parsedCrit.ok, false);
        assert.equal(parsedCrit.code, EXIT_CODE.SECURITY_OR_RESOURCE_BLOCK);
      }
    } finally {
      fs.rmSync(unicodeCwd, { recursive: true, force: true });
    }
  });
});
