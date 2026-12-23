import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import { EXIT_CODE } from "../src/core/types.ts";
import {
  createTempDir,
  gitIn,
  initSyntheticRepo,
  removeTempDir,
  writeBinaryFile,
  writeTextFile,
} from "./helpers/tempEnv.ts";

describe("git summary and git diff on synthetic temporary repositories", () => {
  const baseTemp = createTempDir("aidev-git-");
  const repoDir = path.join(baseTemp, "repo");
  const wtDir = path.join(baseTemp, "repo-wt");
  fs.mkdirSync(repoDir, { recursive: true });

  initSyntheticRepo(repoDir);
  writeTextFile(
    repoDir,
    "aidev.config.json",
    JSON.stringify({
      projectName: "synthetic-repo",
      moduleGroups: {
        backend: ["backend/src"],
        frontend: ["frontend/src"],
      },
      excludedDirs: ["node_modules", "dist"],
      limits: { maxItems: 20, maxDiffBytes: 8192 },
    }),
  );
  writeTextFile(repoDir, "backend/src/service.ts", "export function calc(x: number) { return x * 2; }\n");
  writeTextFile(repoDir, "frontend/src/App.tsx", "export const App = () => 'hello';\n");
  writeTextFile(repoDir, ".env", "DATABASE_URL=postgresql://user:FAKE_DB_PASS_111@localhost/db\n");
  writeBinaryFile(repoDir, "assets/logo.png", [0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
  gitIn(repoDir, ["add", "."]);
  gitIn(repoDir, ["commit", "-m", "chore: initial synthetic commit"]);

  // Create a second commit to test commit/range diff
  writeTextFile(repoDir, "backend/src/service.ts", "export function calc(x: number) { return x * 3; }\n");
  gitIn(repoDir, ["add", "backend/src/service.ts"]);
  gitIn(repoDir, ["commit", "-m", "feat: multiply by 3"]);

  // Add a worktree to test multi-worktree reporting
  gitIn(repoDir, ["worktree", "add", "-b", "feat/wt-test", wtDir]);

  // Create staged, unstaged, sensitive, binary, and untracked changes in repoDir
  writeTextFile(repoDir, "frontend/src/App.tsx", "export const App = () => 'staged change';\n");
  gitIn(repoDir, ["add", "frontend/src/App.tsx"]);

  const fakeApiKey = "sk_live_FAKE_DIFF_SECRET_999999999999";
  writeTextFile(
    repoDir,
    "backend/src/service.ts",
    `// debug key ${fakeApiKey}\nexport function calc(x: number) { return x * 4; }\n`,
  );
  writeTextFile(repoDir, ".env", "DATABASE_URL=postgresql://user:FAKE_DB_PASS_222@localhost/db\n");
  writeBinaryFile(repoDir, "assets/logo.png", [0x89, 0x50, 0x4e, 0x47, 0x00, 0x09, 0x08]);
  writeTextFile(repoDir, "backend/src/newFile.ts", "export const token = 'ghp_FAKEUNTRACKEDTOKEN1234567890ABCDEF';\n");
  writeTextFile(repoDir, "secrets.json", '{"apiKey":"FAKE_SECRET_JSON_VALUE"}');

  after(() => {
    try {
      gitIn(repoDir, ["worktree", "remove", "--force", wtDir]);
    } catch {
      // ignore cleanup error
    }
    removeTempDir(baseTemp);
  });

  it("reports branch, commit, staged, modified, untracked, modules, and worktrees via git summary", async () => {
    const res = await runCli(["git", "summary", "--project", repoDir, "--json"]);
    assert.equal(res.exitCode, EXIT_CODE.OK);
    assert.equal(res.stderr, "");

    const env = JSON.parse(res.stdout) as {
      ok: boolean;
      data: {
        branch: string;
        commit: { shortSha: string; subject: string };
        counts: { staged: number; modified: number; untracked: number; conflicts: number };
        modules: Record<string, number>;
        worktrees: unknown[];
      };
    };
    assert.equal(env.ok, true);
    assert.equal(env.data.branch, "main");
    assert.equal(env.data.commit.subject, "feat: multiply by 3");
    assert.equal(env.data.counts.staged, 1);
    assert.ok(env.data.counts.modified >= 2);
    assert.equal(env.data.counts.untracked, 2);
    assert.equal(env.data.counts.conflicts, 0);
    assert.equal(env.data.worktrees.length, 2);
    assert.ok((env.data.modules["backend"] ?? 0) >= 2);
    assert.equal(env.data.modules["frontend"], 1);
  });

  it("excludes sensitive/binary/untracked by default and redacts fake secrets in git diff", async () => {
    const res = await runCli(["git", "diff", "--project", repoDir, "--json"]);
    assert.equal(res.exitCode, EXIT_CODE.OK);
    assert.equal(res.stdout.includes(fakeApiKey), false, "Fake API key leaked in git diff!");
    assert.equal(res.stdout.includes("FAKE_DB_PASS_222"), false, ".env secret leaked in git diff!");
    assert.equal(res.stdout.includes("FAKE_SECRET_JSON_VALUE"), false, "secrets.json leaked in git diff!");
    assert.equal(res.stdout.includes("FAKEUNTRACKEDTOKEN"), false, "Untracked file included without opt-in!");

    const env = JSON.parse(res.stdout) as {
      data: {
        redactionsCount: number;
        omitted: Array<{ path: string; reason: string }>;
        tokenEstimate: { approxTokens: number; method: string };
        diff: string;
      };
    };
    assert.ok(env.data.redactionsCount >= 1);
    assert.equal(env.data.tokenEstimate.method, "utf8_bytes_div_4_approx");
    assert.ok(env.data.omitted.some((o) => o.path === ".env" && o.reason === "sensitive"));
    assert.ok(env.data.omitted.some((o) => o.path === "assets/logo.png" && o.reason === "binary"));
    assert.ok(env.data.omitted.some((o) => o.path === "backend/src/newFile.ts" && o.reason === "untracked_not_included"));
    assert.ok(env.data.omitted.some((o) => o.path === "secrets.json" && o.reason === "sensitive"));
    assert.ok(env.data.diff.includes("[REDACTED_TOKEN]"));
  });

  it("redacts fake secrets in untracked files when --include-untracked is explicitly enabled while still excluding secrets.json", async () => {
    const res = await runCli(["git", "diff", "--project", repoDir, "--include-untracked", "--json", "--compact"]);
    assert.equal(res.exitCode, EXIT_CODE.OK);
    assert.equal(res.stdout.includes("FAKEUNTRACKEDTOKEN"), false);
    assert.equal(res.stdout.includes("FAKE_SECRET_JSON_VALUE"), false);

    const payload = JSON.parse(res.stdout) as { data: { diff: string; redactions: number } };
    assert.ok(payload.data.diff.includes("backend/src/newFile.ts"));
    assert.ok(payload.data.diff.includes("[REDACTED_TOKEN]"));
    assert.ok(payload.data.redactions >= 2);
  });

  it("supports --mode staged, --commit HEAD, --stat-only, and --max-bytes truncation", async () => {
    const stagedRes = await runCli(["git", "diff", "--project", repoDir, "--mode", "staged", "--json", "--compact"]);
    assert.equal(stagedRes.exitCode, EXIT_CODE.OK);
    const stagedData = JSON.parse(stagedRes.stdout) as { data: { mode: string; diff: string } };
    assert.equal(stagedData.data.mode, "staged");
    assert.ok(stagedData.data.diff.includes("frontend/src/App.tsx"));

    const commitRes = await runCli(["git", "diff", "--project", repoDir, "--commit", "HEAD", "--stat-only", "--json"]);
    assert.equal(commitRes.exitCode, EXIT_CODE.OK);
    const commitData = JSON.parse(commitRes.stdout) as { data: { mode: string; statOnly: boolean; diff: string; totals: { filesChanged: number } } };
    assert.equal(commitData.data.mode, "commit");
    assert.equal(commitData.data.statOnly, true);
    assert.equal(commitData.data.diff, "");
    assert.equal(commitData.data.totals.filesChanged, 1);

    const truncRes = await runCli(["git", "diff", "--project", repoDir, "--max-bytes", "256", "--json"]);
    assert.equal(truncRes.exitCode, EXIT_CODE.OK);
    const truncData = JSON.parse(truncRes.stdout) as { data: { truncated: boolean; omittedBytes: number } };
    assert.equal(truncData.data.truncated, true);
    assert.ok(truncData.data.omittedBytes > 0);
  });

  it("detects merge conflicts in git summary", async () => {
    const conflictDir = path.join(baseTemp, "conflict-repo");
    fs.mkdirSync(conflictDir, { recursive: true });
    initSyntheticRepo(conflictDir);
    writeTextFile(conflictDir, "file.txt", "base\n");
    gitIn(conflictDir, ["add", "."]);
    gitIn(conflictDir, ["commit", "-m", "base"]);
    gitIn(conflictDir, ["checkout", "-b", "branch-a"]);
    writeTextFile(conflictDir, "file.txt", "change-a\n");
    gitIn(conflictDir, ["commit", "-am", "a"]);
    gitIn(conflictDir, ["checkout", "main"]);
    writeTextFile(conflictDir, "file.txt", "change-b\n");
    gitIn(conflictDir, ["commit", "-am", "b"]);
    try {
      gitIn(conflictDir, ["merge", "branch-a"]);
    } catch {
      // expected merge conflict
    }

    const res = await runCli(["git", "summary", "--project", conflictDir, "--json", "--compact"]);
    assert.equal(res.exitCode, EXIT_CODE.OK);
    const payload = JSON.parse(res.stdout) as { data: { counts: { conflicts: number }; conflicts: string[] } };
    assert.equal(payload.data.counts.conflicts, 1);
    assert.deepEqual(payload.data.conflicts, ["file.txt"]);
  });
});
