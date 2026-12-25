import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import { probeDoctorTools, runDoctor, type ToolSpec } from "../src/commands/doctor.ts";
import { parseArgs } from "../src/core/args.ts";
import { renderCommandOutput } from "../src/core/output.ts";
import { createPathResolver } from "../src/core/pathResolver.ts";
import {
  execFileSafe,
  execResolvedToolSafe,
  isPidAlive,
  isSafeWindowsBatchArg,
  isSafeWindowsBatchPath,
} from "../src/core/security.ts";
import { EXIT_CODE } from "../src/core/types.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeSyntheticTool(dir: string, fileName: string, content: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const fullPath = path.join(dir, fileName);
  fs.writeFileSync(fullPath, content, "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(fullPath, 0o755);
  }
  return fullPath;
}

describe("native PATH/PATHEXT resolver (H5)", () => {
  it("handles empty, missing, and nonexistent PATH directories gracefully", () => {
    const tmpProject = makeTempDir("aidev-path-empty-");
    try {
      const emptyResolver = createPathResolver({ env: { PATH: "" }, cwd: tmpProject, projectRoot: tmpProject });
      assert.equal(emptyResolver.resolve("git").status, "absent");
      assert.equal(emptyResolver.stats.scannedDirs, 0);

      const missingResolver = createPathResolver({ env: {}, cwd: tmpProject, projectRoot: tmpProject });
      assert.equal(missingResolver.resolve("git").status, "absent");

      const fakeMissingDir = path.join(tmpProject, "does-not-exist-dir");
      const nonexistentResolver = createPathResolver({
        env: { PATH: fakeMissingDir },
        cwd: tmpProject,
        projectRoot: tmpProject,
      });
      assert.equal(nonexistentResolver.resolve("git").status, "absent");
      assert.equal(nonexistentResolver.stats.scannedDirs, 0);
    } finally {
      fs.rmSync(tmpProject, { recursive: true, force: true });
    }
  });

  it("resolves tools in Unicode and space directories, skips duplicate dirs, and ignores directories with tool names", () => {
    const base = makeTempDir("aidev-path-unicode-");
    try {
      const projectDir = path.join(base, "proyecto-actual");
      const unicodeDir = path.join(base, "herramientas ñ ó con espacios");
      fs.mkdirSync(projectDir, { recursive: true });
      fs.mkdirSync(unicodeDir, { recursive: true });

      const ext = process.platform === "win32" ? ".cmd" : "";
      // Create a directory named exactly like a tool to ensure directories are never mistaken for executables.
      fs.mkdirSync(path.join(unicodeDir, `dirtool${ext}`), { recursive: true });
      const realTool = writeSyntheticTool(
        unicodeDir,
        `unitool${ext}`,
        process.platform === "win32" ? "@echo off\r\necho unitool 1.2.3\r\n" : "#!/bin/sh\necho unitool 1.2.3\n",
      );

      const sep = process.platform === "win32" ? ";" : ":";
      const pathVal = [unicodeDir, unicodeDir, `${unicodeDir}${path.sep}`].join(sep);

      const resolver = createPathResolver({
        env: { PATH: pathVal, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
        cwd: projectDir,
        projectRoot: projectDir,
      });

      assert.equal(resolver.stats.scannedDirs, 1);
      assert.ok(resolver.stats.skippedDuplicates >= 2);
      assert.equal(resolver.resolve("dirtool").status, "absent");

      const first = resolver.resolve("unitool");
      assert.equal(first.status, "found");
      assert.equal(first.path, realTool);

      // Second lookup within the same execution hits per-run in-memory cache.
      const second = resolver.resolve("unitool");
      assert.equal(second.path, realTool);
      assert.equal(resolver.stats.cacheHits, 1);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("respects Windows PATHEXT precedence order and ignores non-executable extensions", () => {
    const base = makeTempDir("aidev-pathext-");
    try {
      const projectDir = path.join(base, "proj");
      const binDir = path.join(base, "bin");
      fs.mkdirSync(projectDir, { recursive: true });
      const exeFile = writeSyntheticTool(binDir, "sampletool.exe", "stub-exe");
      const cmdFile = writeSyntheticTool(binDir, "sampletool.cmd", "@echo off\r\n");
      writeSyntheticTool(binDir, "textonly.txt", "not executable");

      const defaultResolver = createPathResolver({
        env: { PATH: binDir, PATHEXT: ".COM;.EXE;.BAT;.CMD;.TXT" },
        cwd: projectDir,
        projectRoot: projectDir,
        platform: "win32",
      });
      const resExe = defaultResolver.resolve("sampletool");
      assert.equal(resExe.status, "found");
      assert.equal(resExe.path, exeFile);
      assert.equal(resExe.kind, "direct");
      assert.equal(defaultResolver.resolve("textonly").status, "absent");

      const cmdFirstResolver = createPathResolver({
        env: { PATH: binDir, PATHEXT: ".CMD;.EXE" },
        cwd: projectDir,
        projectRoot: projectDir,
        platform: "win32",
      });
      const resCmd = cmdFirstResolver.resolve("sampletool");
      assert.equal(resCmd.status, "found");
      assert.equal(resCmd.path, cmdFile);
      assert.equal(resCmd.kind, "windows_batch");
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("blocks automatic execution of tools placed inside CWD or project directory", () => {
    const base = makeTempDir("aidev-cwd-guard-");
    try {
      const projectDir = path.join(base, "mi-proyecto");
      const safeBinDir = path.join(base, "safe-bin");
      const ext = process.platform === "win32" ? ".cmd" : "";
      const body = process.platform === "win32" ? "@echo off\r\necho safe 1.0\r\n" : "#!/bin/sh\necho safe 1.0\n";

      writeSyntheticTool(projectDir, `onlylocal${ext}`, body);
      writeSyntheticTool(projectDir, `shadowed${ext}`, body);
      const safeShadow = writeSyntheticTool(safeBinDir, `shadowed${ext}`, body);

      const sep = process.platform === "win32" ? ";" : ":";
      const resolver = createPathResolver({
        env: { PATH: [".", projectDir, safeBinDir].join(sep), PATHEXT: ".EXE;.CMD;.BAT" },
        cwd: projectDir,
        projectRoot: projectDir,
      });

      const localRes = resolver.resolve("onlylocal");
      assert.equal(localRes.status, "disallowed_path");
      assert.equal(localRes.path, null);

      // When a tool exists both in projectDir (earlier in PATH) and in safeBinDir, CWD is skipped.
      const shadowRes = resolver.resolve("shadowed");
      assert.equal(shadowRes.status, "found");
      assert.equal(shadowRes.path, safeShadow);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("subprocess lifecycle, security, and doctor modes (H5 & H12)", () => {
  it("rejects Windows batch paths/args containing shell metacharacters without executing them", async () => {
    assert.equal(isSafeWindowsBatchPath("C:\\Program Files (x86)\\Tool\\tool.cmd"), true);
    assert.equal(isSafeWindowsBatchPath("C:\\dir ñ\\tool.cmd"), true);
    assert.equal(isSafeWindowsBatchPath("C:\\bad&dir\\tool.cmd"), false);
    assert.equal(isSafeWindowsBatchPath("C:\\bad%TEMP%\\tool.cmd"), false);
    assert.equal(isSafeWindowsBatchPath("C:\\bad|dir\\tool.cmd"), false);
    assert.equal(isSafeWindowsBatchArg("--version"), true);
    assert.equal(isSafeWindowsBatchArg("--version & whoami"), false);

    if (process.platform === "win32") {
      const base = makeTempDir("aidev-metachar-");
      try {
        const projectDir = path.join(base, "proj");
        const unsafeDir = path.join(base, "dir&injected");
        const canaryFile = path.join(base, "canary.txt");
        fs.mkdirSync(projectDir, { recursive: true });

        const badCmd = writeSyntheticTool(
          unsafeDir,
          "badtool.cmd",
          `@echo off\r\necho pwned > "${canaryFile}"\r\n`,
        );

        const execRes = await execResolvedToolSafe(badCmd, ["--version"], { timeoutMs: 2000 });
        assert.equal(execRes.ok, false);
        assert.equal(execRes.disallowed, true);
        assert.equal(fs.existsSync(canaryFile), false);

        const probes = await probeDoctorTools({
          fast: false,
          projectRoot: projectDir,
          runtime: {
            env: { PATH: unsafeDir, PATHEXT: ".CMD;.BAT;.EXE" },
            cwd: projectDir,
            toolSpecs: [{ name: "badtool", versionArgs: ["--version"], category: "aux" }],
            versionTimeoutMs: 2000,
          },
        });
        assert.equal(probes[0]?.status, "disallowed_path");
        assert.equal(probes[0]?.available, false);
        assert.equal(fs.existsSync(canaryFile), false);
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    }
  });

  it("terminates timed-out child and grandchild processes cleanly without affecting unrelated processes", async () => {
    const base = makeTempDir("aidev-proc-tree-");
    let unrelatedChild: ReturnType<typeof spawn> | null = null;
    try {
      const pidFile = path.join(base, "pids.json");
      const grandchildScript = path.join(base, "grandchild.mjs");
      const parentScript = path.join(base, "parent.mjs");

      fs.writeFileSync(grandchildScript, "setTimeout(() => {}, 30000);\n", "utf8");
      fs.writeFileSync(
        parentScript,
        `import { spawn } from "node:child_process";
import fs from "node:fs";
const gc = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: "ignore", windowsHide: true });
fs.writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parentPid: process.pid, grandchildPid: gc.pid }), "utf8");
setTimeout(() => {}, 30000);
`,
        "utf8",
      );

      // Start an unrelated node process to verify termination never kills by executable name.
      unrelatedChild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
        stdio: "ignore",
        windowsHide: true,
      });
      const unrelatedPid = unrelatedChild.pid ?? 0;
      assert.ok(unrelatedPid > 0 && isPidAlive(unrelatedPid));

      const res = await execFileSafe(process.execPath, [parentScript], { timeoutMs: 2500 });
      assert.equal(res.ok, false);
      assert.equal(res.timedOut, true);
      assert.equal(res.terminated, true);

      assert.equal(fs.existsSync(pidFile), true, "Synthetic parent should have started and recorded PIDs");
      const recorded = JSON.parse(fs.readFileSync(pidFile, "utf8")) as {
        parentPid: number;
        grandchildPid: number;
      };

      // Verify actual OS process termination (not relying on subprocess.killed).
      assert.equal(isPidAlive(recorded.parentPid), false, "Timed-out parent process must be terminated");
      assert.equal(isPidAlive(recorded.grandchildPid), false, "Timed-out grandchild process must be terminated");
      assert.equal(isPidAlive(unrelatedPid), true, "Unrelated sibling node process must remain untouched");

      // On Windows, also verify a .cmd shim (cmd.exe -> node.exe -> grandchild node.exe) leaves 0 residual processes.
      if (process.platform === "win32") {
        const cmdPidFile = path.join(base, "cmd-pids.json");
        const cmdParentScript = path.join(base, "cmd-parent.mjs");
        fs.writeFileSync(
          cmdParentScript,
          `import { spawn } from "node:child_process";
import fs from "node:fs";
const gc = spawn(process.execPath, [${JSON.stringify(grandchildScript)}], { stdio: "ignore", windowsHide: true });
fs.writeFileSync(${JSON.stringify(cmdPidFile)}, JSON.stringify({ nodePid: process.pid, grandchildPid: gc.pid }), "utf8");
setTimeout(() => {}, 30000);
`,
          "utf8",
        );
        const slowCmd = writeSyntheticTool(
          path.join(base, "cmd-bin"),
          "slowtree.cmd",
          `@echo off\r\n"${process.execPath}" "${cmdParentScript}"\r\n`,
        );
        const cmdRes = await execResolvedToolSafe(slowCmd, ["--version"], { timeoutMs: 3000 });
        assert.equal(cmdRes.ok, false);
        assert.equal(cmdRes.timedOut, true);
        assert.equal(cmdRes.terminated, true);
        if (cmdRes.pid) {
          assert.equal(isPidAlive(cmdRes.pid), false, "cmd.exe wrapper must be terminated");
        }
        assert.equal(fs.existsSync(cmdPidFile), true, "Synthetic .cmd shim should have launched node child");
        const cmdRecorded = JSON.parse(fs.readFileSync(cmdPidFile, "utf8")) as {
          nodePid: number;
          grandchildPid: number;
        };
        assert.equal(isPidAlive(cmdRecorded.nodePid), false, "Node child spawned by .cmd must be terminated");
        assert.equal(isPidAlive(cmdRecorded.grandchildPid), false, "Grandchild spawned by .cmd must be terminated");
        assert.equal(isPidAlive(unrelatedPid), true, "Unrelated sibling node process must still remain alive");
      }
    } finally {
      if (unrelatedChild && unrelatedChild.pid && isPidAlive(unrelatedChild.pid)) {
        try {
          unrelatedChild.kill("SIGKILL");
        } catch {
          // Ignore cleanup errors.
        }
      }
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("handles synthetic slow, failing, secret-leaking, and fast probes without false negatives", async () => {
    const base = makeTempDir("aidev-doctor-synth-");
    try {
      const projectDir = path.join(base, "proyecto");
      const binDir = path.join(base, "synth bin ñ");
      const slowScript = path.join(base, "slow.mjs");
      fs.mkdirSync(projectDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });

      const fakeSecret = "sk_live_SYNTHETIC_DOCTOR_SECRET_9999999";
      const fakeBearer = "bearer SyntheticDoctorTokenValue1234567890";

      fs.writeFileSync(slowScript, "setTimeout(() => {}, 15000);\n", "utf8");

      if (process.platform === "win32") {
        // Use fast batch echo for oktool/failtool so Windows test execution never flakes under CPU load.
        writeSyntheticTool(binDir, "oktool.cmd", "@echo off\r\necho oktool 2.5.0-synth\r\n");
        writeSyntheticTool(
          binDir,
          "failtool.cmd",
          `@echo off\r\necho Error fatal: token=${fakeSecret} auth=${fakeBearer} 1>&2\r\nexit /b 2\r\n`,
        );
        writeSyntheticTool(
          binDir,
          "slowtool.cmd",
          `@echo off\r\n"${process.execPath}" "${slowScript}" %*\r\n`,
        );
      } else {
        writeSyntheticTool(binDir, "oktool", "#!/bin/sh\necho oktool 2.5.0-synth\n");
        writeSyntheticTool(
          binDir,
          "failtool",
          `#!/bin/sh\necho "Error fatal: token=${fakeSecret} auth=${fakeBearer}" >&2\nexit 2\n`,
        );
        writeSyntheticTool(
          binDir,
          "slowtool",
          `#!/bin/sh\nexec "${process.execPath}" "${slowScript}" "$@"\n`,
        );
      }

      const specs: ToolSpec[] = [
        { name: "oktool", versionArgs: ["--version"], category: "vcs" },
        { name: "slowtool", versionArgs: ["--version"], category: "package_manager" },
        { name: "failtool", versionArgs: ["--version"], category: "aux" },
        { name: "absenttool", versionArgs: ["--version"], category: "aux" },
      ];
      const synthEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: binDir,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      };

      // 1) --fast mode must spawn ZERO external processes and mark found tools as found_unverified.
      let fastSpawns = 0;
      const fastParsed = parseArgs(["doctor", "--fast", "--json", "--project", projectDir]);
      const fastRes = await runDoctor(fastParsed, {
        env: synthEnv,
        cwd: projectDir,
        toolSpecs: specs,
        execTool: async (...args) => {
          fastSpawns += 1;
          return execResolvedToolSafe(...args);
        },
      });
      assert.equal(fastSpawns, 0, "doctor --fast must spawn 0 external processes");
      assert.equal(fastRes.data.mode, "fast");
      assert.equal(fastRes.data.git.status, "found_unverified");
      assert.equal(fastRes.data.git.available, true);
      assert.equal(fastRes.data.git.version, null);
      assert.equal(fastRes.data.packageManagers[0]?.status, "found_unverified");
      assert.equal(fastRes.data.auxiliaryTools.find((t) => t.name === "absenttool")?.status, "absent");

      // 2) Full mode distinguishes verified, timeout (NOT absent!), exec_error (redacted), and absent.
      const fullParsed = parseArgs(["doctor", "--json", "--project", projectDir]);
      const fullRes = await runDoctor(fullParsed, {
        env: synthEnv,
        cwd: projectDir,
        toolSpecs: specs,
        versionTimeoutMs: 3000,
      });

      assert.equal(fullRes.data.mode, "full");
      assert.equal(fullRes.data.git.status, "verified");
      assert.equal(fullRes.data.git.version, "oktool 2.5.0-synth");

      const slowProbe = fullRes.data.packageManagers[0];
      assert.equal(slowProbe?.status, "timeout");
      assert.equal(slowProbe?.available, true, "Timed-out tool must NOT be declared absent");
      assert.ok(fullRes.warnings.some((w) => w.includes("slowtool") && w.includes("agoto el tiempo")));

      const failProbe = fullRes.data.auxiliaryTools.find((t) => t.name === "failtool");
      assert.equal(failProbe?.status, "exec_error");
      assert.equal(failProbe?.available, false);
      assert.ok(failProbe?.detail);

      const absentProbe = fullRes.data.auxiliaryTools.find((t) => t.name === "absenttool");
      assert.equal(absentProbe?.status, "absent");
      assert.equal(absentProbe?.available, false);

      // Verify fake secrets never leak in JSON, JSON compact, human, or compact human outputs.
      for (const opts of [
        { help: false, json: true, compact: false },
        { help: false, json: true, compact: true },
        { help: false, json: false, compact: false },
        { help: false, json: false, compact: true },
      ]) {
        const rendered = renderCommandOutput(fullRes, opts, 10);
        const combined = `${rendered.stdout}\n${rendered.stderr}`;
        assert.equal(combined.includes(fakeSecret), false, "Fake secret leaked in doctor output");
        assert.equal(combined.includes("SyntheticDoctorTokenValue1234567890"), false, "Fake Bearer leaked in doctor output");
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it("supports doctor --fast across --json, --compact, and --json --compact CLI modes", async () => {
    const jsonFast = await runCli(["doctor", "--fast", "--json"]);
    assert.equal(jsonFast.exitCode, EXIT_CODE.OK);
    assert.equal(jsonFast.stderr, "");
    const envPayload = JSON.parse(jsonFast.stdout) as {
      data: { mode: string; git: { status: string; version: string | null } };
    };
    assert.equal(envPayload.data.mode, "fast");
    assert.notEqual(envPayload.data.git.status, "verified");
    assert.equal(envPayload.data.git.version, null);

    const compactJsonFast = await runCli(["doctor", "--fast", "--json", "--compact"]);
    assert.equal(compactJsonFast.exitCode, EXIT_CODE.OK);
    assert.equal(compactJsonFast.stderr, "");
    const compactPayload = JSON.parse(compactJsonFast.stdout) as { cmd: string; data: { mode: string } };
    assert.equal(compactPayload.cmd, "doctor");
    assert.equal(compactPayload.data.mode, "fast");

    const compactHumanFast = await runCli(["doctor", "--fast", "--compact"]);
    assert.equal(compactHumanFast.exitCode, EXIT_CODE.OK);
    assert.ok(compactHumanFast.stdout.includes("DOCTOR mode=fast"));

    const helpRes = await runCli(["doctor", "--help"]);
    assert.equal(helpRes.exitCode, EXIT_CODE.OK);
    assert.ok(helpRes.stdout.includes("--fast"));
  });
});
