import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI_ENTRY = path.join(ROOT, "src", "cli.ts");
const MIN_FREE_MB_FOR_BENCH = 1200;

interface BenchRow {
  name: string;
  runs: number;
  medianMs: number;
  minMs: number;
  maxMs: number;
  normalBytes: number;
  compactBytes: number;
  baselineBytes: number | null;
  baselineLabel: string | null;
  peakRssMbMeasuredInProcess: number;
}

function runNodeCli(args: string[]): { ms: number; stdout: string; exitCode: number } {
  const t0 = performance.now();
  const stdout = execFileSync(
    process.execPath,
    ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", CLI_ENTRY, ...args],
    { encoding: "utf8", windowsHide: true },
  );
  return { ms: performance.now() - t0, stdout, exitCode: 0 };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Number((((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2).toFixed(1))
    : Number((sorted[mid] ?? 0).toFixed(1));
}

function buildSyntheticWorkspace(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aidev-bench-"));
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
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
  git(["config", "core.autocrlf", "false"]);

  fs.mkdirSync(path.join(dir, "src", "services"), { recursive: true });
  fs.mkdirSync(path.join(dir, "src", "ui"), { recursive: true });
  fs.mkdirSync(path.join(dir, "reports"), { recursive: true });

  for (let i = 0; i < 12; i += 1) {
    const body = Array.from({ length: 60 }, (_, ln) => `export const val_${i}_${ln} = ${ln};`).join("\n") + "\n";
    fs.writeFileSync(path.join(dir, "src", i % 2 === 0 ? "services" : "ui", `mod${i}.ts`), body, "utf8");
  }
  fs.writeFileSync(path.join(dir, ".env"), "DATABASE_URL=postgresql://u:FAKE_BENCH_PASS@localhost/db\n", "utf8");
  git(["add", "."]);
  git(["commit", "-m", "chore: bench baseline"]);

  // Modify 10 tracked files + .env to create realistic diff & status payload
  for (let i = 0; i < 10; i += 1) {
    const file = path.join(dir, "src", i % 2 === 0 ? "services" : "ui", `mod${i}.ts`);
    const prev = fs.readFileSync(file, "utf8");
    const extra = Array.from({ length: 20 }, (_, ln) => `export const added_${i}_${ln} = ${ln * 2};`).join("\n") + "\n";
    fs.writeFileSync(file, prev + extra, "utf8");
  }
  fs.writeFileSync(path.join(dir, ".env"), "DATABASE_URL=postgresql://u:FAKE_BENCH_PASS_2@localhost/db\n", "utf8");

  // Create realistic Playwright JSON report (~35 KB) + JSONL report (50 lines)
  const specs = Array.from({ length: 45 }, (_, i) => ({
    title: `scenario ${i} validates workflow step`,
    file: `e2e/tests/module${i % 5}.spec.ts`,
    line: 10 + i,
    tests: [
      {
        status: i < 2 ? "unexpected" : i === 2 ? "skipped" : "expected",
        results:
          i === 2
            ? []
            : [
                {
                  status: i < 2 ? "failed" : "passed",
                  duration: 850 + i * 25,
                  ...(i < 2
                    ? {
                        error: {
                          message: `Expected locator('[data-testid="total-${i}"]').toHaveText('$100,00') failed after 15000ms`,
                          stack: Array.from({ length: 12 }, (_, s) => `    at step${s} (e2e/tests/module${i}.spec.ts:${20 + s}:5)`).join("\n"),
                        },
                      }
                    : {}),
                },
              ],
      },
    ],
  }));
  fs.writeFileSync(
    path.join(dir, "reports", "playwright.json"),
    JSON.stringify({ stats: { expected: 42, unexpected: 2, skipped: 1, flaky: 0, duration: 48200 }, suites: [{ title: "e2e", specs }] }, null, 2),
    "utf8",
  );

  const jsonlLines = Array.from({ length: 50 }, (_, i) =>
    JSON.stringify({
      suite: `suite-${i}`,
      status: i === 49 ? "no_ejecutada" : "passed",
      passed: i === 49 ? 0 : 8,
      failed: 0,
      skipped: 0,
      durationMs: 1200 + i * 10,
      ...(i === 49 ? { reason: "memoria libre 1050 MB < 1200 MB" } : {}),
    }),
  );
  fs.writeFileSync(path.join(dir, "reports", "suites.jsonl"), jsonlLines.join("\n") + "\n", "utf8");

  return {
    dir,
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

const freeMbBefore = Math.round(os.freemem() / (1024 * 1024));
const totalMb = Math.round(os.totalmem() / (1024 * 1024));

if (freeMbBefore < MIN_FREE_MB_FOR_BENCH) {
  console.error(`Benchmark omitido por presion de memoria: ${freeMbBefore} MB libres < ${MIN_FREE_MB_FOR_BENCH} MB.`);
  process.exit(3);
}

const ws = buildSyntheticWorkspace();
const runs = 3;
const results: BenchRow[] = [];

try {
  // Measure raw startup (--version)
  const startTimes: number[] = [];
  for (let i = 0; i < runs; i += 1) {
    startTimes.push(runNodeCli(["--version"]).ms);
  }
  const startupMedianMs = median(startTimes);

  const cases: Array<{
    name: string;
    normalArgs: string[];
    compactArgs: string[];
    baseline?: () => { label: string; bytes: number };
  }> = [
    {
      name: "doctor",
      normalArgs: ["doctor", "--project", ws.dir, "--json"],
      compactArgs: ["doctor", "--project", ws.dir, "--compact"],
    },
    {
      name: "memory",
      normalArgs: ["memory", "--project", ws.dir, "--json"],
      compactArgs: ["memory", "--project", ws.dir, "--compact"],
    },
    {
      name: "processes",
      normalArgs: ["processes", "--project", ws.dir, "--json", "--limit", "10"],
      compactArgs: ["processes", "--project", ws.dir, "--compact", "--limit", "10"],
      baseline: () => {
        if (process.platform === "win32") {
          const raw = execFileSync("tasklist.exe", ["/FO", "CSV", "/NH"], { encoding: "utf8", windowsHide: true });
          return { label: "tasklist.exe /FO CSV /NH (crudo)", bytes: Buffer.byteLength(raw, "utf8") };
        }
        const raw = execFileSync("ps", ["-eo", "pid=,rss=,comm="], { encoding: "utf8" });
        return { label: "ps -eo pid,rss,comm (crudo)", bytes: Buffer.byteLength(raw, "utf8") };
      },
    },
    {
      name: "git summary",
      normalArgs: ["git", "summary", "--project", ws.dir, "--json"],
      compactArgs: ["git", "summary", "--project", ws.dir, "--compact"],
      baseline: () => {
        const raw =
          execFileSync("git", ["status"], { cwd: ws.dir, encoding: "utf8", windowsHide: true }) +
          execFileSync("git", ["worktree", "list"], { cwd: ws.dir, encoding: "utf8", windowsHide: true });
        return { label: "git status + git worktree list", bytes: Buffer.byteLength(raw, "utf8") };
      },
    },
    {
      name: "git diff (stat-only vs full raw diff)",
      normalArgs: ["git", "diff", "--project", ws.dir, "--json"],
      compactArgs: ["git", "diff", "--project", ws.dir, "--stat-only", "--compact"],
      baseline: () => {
        const raw = execFileSync("git", ["diff"], { cwd: ws.dir, encoding: "utf8", windowsHide: true });
        return { label: "git diff crudo (incluye .env sin redactar)", bytes: Buffer.byteLength(raw, "utf8") };
      },
    },
    {
      name: "reports summary",
      normalArgs: ["reports", "summary", "--project", ws.dir, "--dir", "reports", "--json"],
      compactArgs: ["reports", "summary", "--project", ws.dir, "--dir", "reports", "--compact"],
      baseline: () => {
        const pwSize = fs.statSync(path.join(ws.dir, "reports", "playwright.json")).size;
        const jlSize = fs.statSync(path.join(ws.dir, "reports", "suites.jsonl")).size;
        return { label: "Lectura directa de playwright.json + suites.jsonl", bytes: pwSize + jlSize };
      },
    },
  ];

  for (const c of cases) {
    const cmdRuns = c.name === "doctor" ? 2 : runs;
    const times: number[] = [];
    const nRes = runNodeCli(c.normalArgs);
    const normalBytes = Buffer.byteLength(nRes.stdout, "utf8");
    let compactBytes = 0;

    for (let i = 0; i < cmdRuns; i += 1) {
      const cRes = runNodeCli(c.compactArgs);
      compactBytes = Buffer.byteLength(cRes.stdout, "utf8");
      times.push(cRes.ms);
    }

    const base = c.baseline ? c.baseline() : null;
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));

    results.push({
      name: c.name,
      runs: cmdRuns,
      medianMs: median(times),
      minMs: Number(Math.min(...times).toFixed(1)),
      maxMs: Number(Math.max(...times).toFixed(1)),
      normalBytes,
      compactBytes,
      baselineBytes: base?.bytes ?? null,
      baselineLabel: base?.label ?? null,
      peakRssMbMeasuredInProcess: rssMb,
    });
  }

  const freeMbAfter = Math.round(os.freemem() / (1024 * 1024));
  const summary = {
    measuredAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${os.platform()}/${os.arch()}`,
    ramMb: { total: totalMb, freeBefore: freeMbBefore, freeAfter: freeMbAfter },
    startupMedianMs,
    results,
  };
  console.log(JSON.stringify(summary, null, 2));
} finally {
  ws.cleanup();
}
