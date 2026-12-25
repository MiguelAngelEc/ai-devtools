import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_TS = path.join(ROOT, "src", "cli.ts");
const MJS_BIN = path.join(ROOT, "bin", "aidev.mjs");
const PS1_BIN = path.join(ROOT, "bin", "aidev.ps1");
const STRIP_FLAGS = ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"];
const MIN_FREE_MB = 1000;

interface StatSummary {
  n: number;
  median: number;
  min: number;
  max: number;
  p90: number;
}

function summarize(values: number[]): StatSummary {
  const s = [...values].sort((a, b) => a - b);
  const n = s.length;
  const median = n % 2 === 0 ? ((s[n / 2 - 1] ?? 0) + (s[n / 2] ?? 0)) / 2 : (s[Math.floor(n / 2)] ?? 0);
  const p90Idx = Math.min(n - 1, Math.max(0, Math.ceil(n * 0.9) - 1));
  return {
    n,
    median: Number(median.toFixed(1)),
    min: Number((s[0] ?? 0).toFixed(1)),
    max: Number((s[n - 1] ?? 0).toFixed(1)),
    p90: Number((s[p90Idx] ?? 0).toFixed(1)),
  };
}

function buildSyntheticFixtures(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aidev-startup-ws-"));
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      stdio: "pipe",
      windowsHide: true,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Bench",
        GIT_AUTHOR_EMAIL: "bench@aidev.local",
        GIT_COMMITTER_NAME: "Bench",
        GIT_COMMITTER_EMAIL: "bench@aidev.local",
      },
    });

  git(["init", "-b", "main"]);
  git(["config", "user.name", "Bench"]);
  git(["config", "user.email", "bench@aidev.local"]);
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "reports"), { recursive: true });
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const x = 1;\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "init"]);
  fs.writeFileSync(path.join(dir, "src", "index.ts"), "export const x = 2;\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "reports", "vitest.json"),
    JSON.stringify({
      numTotalTests: 10,
      numPassedTests: 9,
      numFailedTests: 1,
      testResults: [
        {
          name: "a.test.ts",
          assertionResults: [{ fullName: "fails", status: "failed", failureMessages: ["boom"] }],
        },
      ],
    }),
    "utf8",
  );

  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

function runTimed(exe: string, args: string[], cwd: string): { ms: number; stdout: string; exitCode: number } {
  const t0 = performance.now();
  const res = spawnSync(exe, args, { cwd, encoding: "utf8", windowsHide: true });
  return {
    ms: performance.now() - t0,
    stdout: res.stdout ?? "",
    exitCode: res.status ?? -1,
  };
}

function materializeStaticBaselineTs(commitRef: string, destDir: string): string {
  // Extract committed src/ and package.json into isolated temp dir without touching the working tree.
  const files = execFileSync("git", ["ls-tree", "-r", "--name-only", commitRef, "src", "package.json"], {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true,
  })
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter(Boolean);

  for (const rel of files) {
    const outPath = path.join(destDir, rel);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const content = execFileSync("git", ["show", `${commitRef}:${rel}`], {
      cwd: ROOT,
      encoding: "utf8",
      windowsHide: true,
    });
    fs.writeFileSync(outPath, content, "utf8");
  }
  return path.join(destDir, "src", "cli.ts");
}

function stripTsTreeToExperimentalJs(srcRoot: string, destDir: string): string {
  // Experimental zero-dependency precompilation using Node 22's built-in module.stripTypeScriptTypes().
  // Lives strictly in os.tmpdir(); never written into the repository.
  fs.mkdirSync(destDir, { recursive: true });
  fs.writeFileSync(path.join(destDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");

  const walk = (relDir: string): void => {
    const absDir = path.join(srcRoot, relDir);
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const rel = path.join(relDir, entry.name);
      if (entry.isDirectory()) {
        walk(rel);
      } else if (entry.isFile() && entry.name.endsWith(".ts")) {
        const raw = fs.readFileSync(path.join(srcRoot, rel), "utf8");
        const stripped = stripTypeScriptTypes(raw, { mode: "strip", sourceUrl: rel });
        // Rewrite only relative ESM import/export/dynamic-import specifiers ending in .ts -> .mjs.
        const rewritten = stripped.replace(
          /((?:from\s+|import\s*\(\s*)["']\.{1,2}\/[^"']+)\.ts(["'])/g,
          "$1.mjs$2",
        );
        const outRel = rel.replace(/\.ts$/, ".mjs");
        const outPath = path.join(destDir, outRel);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, rewritten, "utf8");
      }
    }
  };

  walk("src");
  return path.join(destDir, "src", "cli.mjs");
}

function measureInternalAndRss(
  entryPath: string,
  useStripFlags: boolean,
  cliArgs: string[],
  n: number,
  cwd: string,
): { internalMs: StatSummary; maxRssMb: StatSummary } {
  const entryUrl = `file:///${entryPath.replace(/\\/g, "/")}`;
  const code = `
import { performance } from "node:perf_hooks";
import { runCli } from ${JSON.stringify(entryUrl)};
const t0 = performance.now();
const res = await runCli(${JSON.stringify(cliArgs)});
const internalMs = performance.now() - t0;
const ru = process.resourceUsage();
console.log(JSON.stringify({ internalMs: Number(internalMs.toFixed(2)), maxRssMb: Number((ru.maxRSS / 1024).toFixed(2)), exitCode: res.exitCode }));
`;
  const execFlags = useStripFlags ? [...STRIP_FLAGS, "--input-type=module", "-e", code] : ["--input-type=module", "-e", code];
  const internalTimes: number[] = [];
  const rssVals: number[] = [];
  for (let i = 0; i <= n; i += 1) {
    const r = spawnSync(process.execPath, execFlags, { cwd, encoding: "utf8", windowsHide: true });
    if (i > 0) {
      try {
        const parsed = JSON.parse(r.stdout.trim()) as { internalMs: number; maxRssMb: number };
        internalTimes.push(parsed.internalMs);
        rssVals.push(parsed.maxRssMb);
      } catch {
        // Ignore parse issues on unexpected failures.
      }
    }
  }
  return { internalMs: summarize(internalTimes), maxRssMb: summarize(rssVals) };
}

const freeMb = Math.round(os.freemem() / (1024 * 1024));
if (freeMb < MIN_FREE_MB) {
  console.error(`Benchmark omitido por memoria libre baja: ${freeMb} MB < ${MIN_FREE_MB} MB.`);
  process.exit(3);
}

const compareVariants = process.argv.includes("--compare-variants");
const baselineRef = "fb6647b";
const ws = buildSyntheticFixtures();
const expDir = fs.mkdtempSync(path.join(os.tmpdir(), "aidev-12d-exp-"));

try {
  const commands = [
    { key: "--version", args: ["--version"], n: 15 },
    { key: "--help", args: ["--help"], n: 15 },
    { key: "memory --compact", args: ["memory", "--project", ws.dir, "--compact"], n: 15 },
    { key: "doctor --fast --compact", args: ["doctor", "--fast", "--project", ws.dir, "--compact"], n: 15 },
    { key: "git summary --compact", args: ["git", "summary", "--project", ws.dir, "--compact"], n: 5 },
    { key: "reports summary --compact", args: ["reports", "summary", "--project", ws.dir, "--dir", "reports", "--compact"], n: 5 },
  ];

  // Raw Node.js baseline (interleaved)
  const rawNodeTimes: number[] = [];
  const rawNodeTsTimes: number[] = [];
  runTimed(process.execPath, ["-e", ""], ROOT);
  runTimed(process.execPath, [...STRIP_FLAGS, "-e", ""], ROOT);
  for (let i = 0; i < 15; i += 1) {
    rawNodeTimes.push(runTimed(process.execPath, ["-e", ""], ROOT).ms);
    rawNodeTsTimes.push(runTimed(process.execPath, [...STRIP_FLAGS, "-e", ""], ROOT).ms);
  }

  let variantsResult: Record<string, unknown> | null = null;
  let variantRss: Record<string, unknown> | null = null;

  if (compareVariants) {
    const dirA = path.join(expDir, "A-ts-static");
    const dirC = path.join(expDir, "C-js-static");
    const dirD = path.join(expDir, "D-js-lazy");

    const entryA = materializeStaticBaselineTs(baselineRef, dirA);
    const entryB = CLI_TS;
    const entryC = stripTsTreeToExperimentalJs(dirA, dirC);
    const entryD = stripTsTreeToExperimentalJs(ROOT, dirD);

    const variants = [
      { id: "A_ts_static", exe: process.execPath, prefix: [...STRIP_FLAGS, entryA], entry: entryA, strip: true },
      { id: "B_ts_lazy", exe: process.execPath, prefix: [...STRIP_FLAGS, entryB], entry: entryB, strip: true },
      { id: "C_js_static", exe: process.execPath, prefix: [entryC], entry: entryC, strip: false },
      { id: "D_js_lazy", exe: process.execPath, prefix: [entryD], entry: entryD, strip: false },
    ];

    // Functional equivalence gate before measuring: all 4 variants must exit 0 with identical output structure.
    const equivalence: Record<string, { ok: boolean; bytesByVariant: Record<string, number> }> = {};
    for (const cmd of commands) {
      const outs: Record<string, { rc: number; bytes: number; out: string }> = {};
      for (const v of variants) {
        const r = runTimed(v.exe, [...v.prefix, ...cmd.args], ROOT);
        outs[v.id] = { rc: r.exitCode, bytes: Buffer.byteLength(r.stdout, "utf8"), out: r.stdout };
      }
      const allZero = Object.values(outs).every((o) => o.rc === 0);
      // For static outputs (--version, --help, git summary, reports summary), check exact stdout equality.
      const staticExact =
        cmd.key === "memory --compact" || cmd.key === "doctor --fast --compact"
          ? Object.values(outs).every((o) => o.bytes > 0)
          : new Set(Object.values(outs).map((o) => o.out)).size === 1;
      equivalence[cmd.key] = {
        ok: allZero && staticExact,
        bytesByVariant: Object.fromEntries(Object.entries(outs).map(([k, v]) => [k, v.bytes])),
      };
    }

    // Interleaved sequential timing across A, B, C, D (1 warm-up per variant discarded).
    const perCommand: Record<string, Record<string, StatSummary & { outBytes: number }>> = {};
    for (const cmd of commands) {
      const buckets: Record<string, number[]> = {
        A_ts_static: [],
        B_ts_lazy: [],
        C_js_static: [],
        D_js_lazy: [],
      };
      const outBytesMap: Record<string, number> = {};

      // Warm-up each variant once
      for (const v of variants) {
        runTimed(v.exe, [...v.prefix, ...cmd.args], ROOT);
      }

      // Interleave order with rotation per iteration to neutralize load drift.
      for (let i = 0; i < cmd.n; i += 1) {
        for (let offset = 0; offset < variants.length; offset += 1) {
          const v = variants[(i + offset) % variants.length]!;
          const r = runTimed(v.exe, [...v.prefix, ...cmd.args], ROOT);
          buckets[v.id]!.push(r.ms);
          outBytesMap[v.id] = Buffer.byteLength(r.stdout, "utf8");
        }
      }

      perCommand[cmd.key] = Object.fromEntries(
        variants.map((v) => [v.id, { ...summarize(buckets[v.id]!), outBytes: outBytesMap[v.id] ?? 0 }]),
      );
    }

    // Internal time & CLI maxRSS for B (TS lazy) and D (JS lazy)
    variantRss = {};
    for (const cmd of commands) {
      variantRss[cmd.key] = {
        B_ts_lazy: measureInternalAndRss(entryB, true, cmd.args, 5, ROOT),
        D_js_lazy: measureInternalAndRss(entryD, false, cmd.args, 5, ROOT),
      };
    }

    variantsResult = { equivalence, perCommand };
  }

  // Launcher comparison on current Variant B (interleaved across direct, mjs 1-proc, mjs 2-proc)
  const launchers: Record<string, Record<string, StatSummary>> = {};
  const launcherModes = [
    { id: "direct_ts", exe: process.execPath, prefix: [...STRIP_FLAGS, CLI_TS] },
    { id: "mjs_1proc", exe: process.execPath, prefix: [...STRIP_FLAGS, MJS_BIN] },
    { id: "mjs_2proc_compat", exe: process.execPath, prefix: [MJS_BIN] },
  ];
  for (const cmd of commands) {
    const buckets: Record<string, number[]> = { direct_ts: [], mjs_1proc: [], mjs_2proc_compat: [] };
    for (const m of launcherModes) {
      runTimed(m.exe, [...m.prefix, ...cmd.args], ROOT);
    }
    const runs = cmd.n;
    for (let i = 0; i < runs; i += 1) {
      for (let offset = 0; offset < launcherModes.length; offset += 1) {
        const m = launcherModes[(i + offset) % launcherModes.length]!;
        buckets[m.id]!.push(runTimed(m.exe, [...m.prefix, ...cmd.args], ROOT).ms);
      }
    }
    launchers[cmd.key] = Object.fromEntries(launcherModes.map((m) => [m.id, summarize(buckets[m.id]!)]));
  }

  // PowerShell launchers (existing session vs new session)
  const psInSession: Record<string, StatSummary> = {};
  const psNewSession: Record<string, StatSummary> = {};
  if (process.platform === "win32") {
    const psScript = `
$ErrorActionPreference = 'Stop'
$ps1 = '${PS1_BIN.replace(/'/g, "''")}'
$ws = '${ws.dir.replace(/'/g, "''")}'
$cases = @(
  @{ key='--version'; args=@('--version'); n=15 },
  @{ key='--help'; args=@('--help'); n=15 },
  @{ key='memory --compact'; args=@('memory','--project',$ws,'--compact'); n=15 },
  @{ key='doctor --fast --compact'; args=@('doctor','--fast','--project',$ws,'--compact'); n=15 },
  @{ key='git summary --compact'; args=@('git','summary','--project',$ws,'--compact'); n=5 },
  @{ key='reports summary --compact'; args=@('reports','summary','--project',$ws,'--dir','reports','--compact'); n=5 }
)
$out = @{}
foreach ($c in $cases) {
  & $ps1 @($c.args) | Out-Null
  $arr = @()
  for ($i = 0; $i -lt $c.n; $i++) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    & $ps1 @($c.args) | Out-Null
    $sw.Stop()
    $arr += [math]::Round($sw.Elapsed.TotalMilliseconds, 1)
  }
  $out[$c.key] = $arr
}
$out | ConvertTo-Json -Compress
`;
    const psRun = spawnSync("pwsh", ["-NoProfile", "-Command", psScript], { cwd: ROOT, encoding: "utf8", windowsHide: true });
    if (psRun.status === 0) {
      const parsed = JSON.parse(psRun.stdout.trim()) as Record<string, number[]>;
      for (const [k, arr] of Object.entries(parsed)) {
        psInSession[k] = summarize(arr);
      }
    }

    for (const c of [commands[0]!, commands[2]!]) {
      runTimed("pwsh", ["-NoProfile", "-File", PS1_BIN, ...c.args], ROOT);
      const arr: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        arr.push(runTimed("pwsh", ["-NoProfile", "-File", PS1_BIN, ...c.args], ROOT).ms);
      }
      psNewSession[c.key] = summarize(arr);
    }
  }

  console.log(
    JSON.stringify(
      {
        nodeVersion: process.version,
        platform: `${os.platform()}/${os.arch()}`,
        freeMbStart: freeMb,
        freeMbEnd: Math.round(os.freemem() / (1024 * 1024)),
        rawNode: summarize(rawNodeTimes),
        rawNodeTs: summarize(rawNodeTsTimes),
        variants: variantsResult,
        variantRss,
        launchers,
        psInSession,
        psNewSession,
      },
      null,
      2,
    ),
  );
} finally {
  ws.cleanup();
  fs.rmSync(expDir, { recursive: true, force: true });
}
