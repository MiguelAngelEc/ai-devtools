import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import { parseGitNumstatZ, parseGitStatusPorcelainV2Z } from "../src/core/git.ts";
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

  it("H1 regression: preserves .git/index untouched (no optional index refresh) and keeps staged/unstaged state", async () => {
    const roDir = path.join(baseTemp, "readonly-repo");
    fs.mkdirSync(roDir, { recursive: true });
    initSyntheticRepo(roDir);
    const trackedFile = writeTextFile(roDir, "src/clean.ts", "export const v = 1;\n");
    writeTextFile(roDir, "src/staged.ts", "export const s = 1;\n");
    gitIn(roDir, ["add", "."]);
    gitIn(roDir, ["commit", "-m", "chore: base"]);

    // Stage one change and leave another unstaged; also make trackedFile stat-dirty (mtime changed, same content)
    // so Git without GIT_OPTIONAL_LOCKS=0 would refresh and rewrite .git/index.
    writeTextFile(roDir, "src/staged.ts", "export const s = 2;\n");
    gitIn(roDir, ["add", "src/staged.ts"]);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(trackedFile, future, future);

    const indexPath = path.join(roDir, ".git", "index");
    const past = new Date(Date.now() - 15_000);
    fs.utimesSync(indexPath, past, past);
    const indexMtimeBefore = fs.statSync(indexPath).mtimeMs;
    const indexBufBefore = fs.readFileSync(indexPath);

    const sumRes = await runCli(["git", "summary", "--project", roDir, "--json", "--compact"]);
    assert.equal(sumRes.exitCode, EXIT_CODE.OK);
    const diffRes = await runCli(["git", "diff", "--project", roDir, "--mode", "all", "--json", "--compact"]);
    assert.equal(diffRes.exitCode, EXIT_CODE.OK);

    const indexMtimeAfter = fs.statSync(indexPath).mtimeMs;
    const indexBufAfter = fs.readFileSync(indexPath);
    assert.equal(indexMtimeAfter, indexMtimeBefore, ".git/index mtime changed during read-only git summary/diff (H1)");
    assert.equal(Buffer.compare(indexBufAfter, indexBufBefore), 0, ".git/index bytes changed during read-only inspection (H1)");
    assert.equal(fs.existsSync(path.join(roDir, ".git", "index.lock")), false);
  });

  it("H2 regression: preserves Unicode/tildes/ñ/spaces, deletions, renames, and blocks sensitive paths in both rename directions", async () => {
    const uniDir = path.join(baseTemp, "unicode-rename-repo");
    fs.mkdirSync(uniDir, { recursive: true });
    initSyntheticRepo(uniDir);

    writeTextFile(uniDir, "módulo crédito/anulación ñ.ts", "export const nota = 1;\n");
    writeTextFile(uniDir, "carpeta espacio/archivo eliminado.ts", "export const borrar = true;\n");
    writeTextFile(
      uniDir,
      "src/antiguo nombre.ts",
      "export const linea1 = 1;\nexport const linea2 = 2;\nexport const linea3 = 3;\nexport const linea4 = 4;\n",
    );
    writeTextFile(uniDir, ".env.local", "SECRET_KEY=FAKE_RENAME_FROM_ENV_111\n");
    writeTextFile(uniDir, "docs/borrador.txt", "TOKEN=FAKE_RENAME_TO_ENV_222\n");
    gitIn(uniDir, ["add", "."]);
    gitIn(uniDir, ["commit", "-m", "chore: unicode baseline"]);

    // Unstaged Unicode edit + binary Unicode + untracked Unicode
    writeTextFile(uniDir, "módulo crédito/anulación ñ.ts", "export const nota = 2;\n");
    writeBinaryFile(uniDir, "módulo crédito/imagen ñ.png", [0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    writeTextFile(uniDir, "módulo crédito/nuevo sin seguimiento.ts", "export const nuevo = 1;\n");

    // Staged: deletion, safe rename with edit, Unicode .env, rename FROM .env.local, rename TO .env.prod
    gitIn(uniDir, ["rm", "carpeta espacio/archivo eliminado.ts"]);
    gitIn(uniDir, ["mv", "src/antiguo nombre.ts", "módulo crédito/nuevo nombre ñ.ts"]);
    writeTextFile(
      uniDir,
      "módulo crédito/nuevo nombre ñ.ts",
      "export const linea1 = 1;\nexport const linea2 = 2;\nexport const linea3 = 3;\nexport const linea4 = 99;\n",
    );
    gitIn(uniDir, ["add", "módulo crédito/nuevo nombre ñ.ts"]);

    writeTextFile(uniDir, "módulo crédito/.env", "DATABASE_URL=postgresql://u:FAKE_UNI_ENV_SECRET_999@h/db\n");
    gitIn(uniDir, ["add", "-f", "módulo crédito/.env"]);

    gitIn(uniDir, ["mv", ".env.local", "docs/renombrado.txt"]);
    fs.mkdirSync(path.join(uniDir, "config"), { recursive: true });
    gitIn(uniDir, ["mv", "docs/borrador.txt", "config/.env.prod"]);

    const sumRes = await runCli(["git", "summary", "--project", uniDir, "--json"]);
    assert.equal(sumRes.exitCode, EXIT_CODE.OK);
    const sumData = JSON.parse(sumRes.stdout) as {
      data: { modified: string[]; staged: string[]; untracked: string[]; modules: Record<string, number> };
    };
    assert.ok(sumData.data.modified.includes("módulo crédito/anulación ñ.ts"), `Missing decoded Unicode modified path: ${JSON.stringify(sumData.data.modified)}`);
    assert.ok(sumData.data.staged.includes("módulo crédito/nuevo nombre ñ.ts"), `Missing decoded Unicode renamed path: ${JSON.stringify(sumData.data.staged)}`);
    assert.ok(sumData.data.staged.includes("carpeta espacio/archivo eliminado.ts"), `Missing deleted path: ${JSON.stringify(sumData.data.staged)}`);
    assert.ok(sumData.data.untracked.includes("módulo crédito/nuevo sin seguimiento.ts"), `Missing Unicode untracked path: ${JSON.stringify(sumData.data.untracked)}`);
    assert.ok((sumData.data.modules["módulo crédito"] ?? 0) >= 3, `Expected clean Unicode module key: ${JSON.stringify(sumData.data.modules)}`);

    const unstagedDiff = await runCli(["git", "diff", "--project", uniDir, "--json"]);
    assert.equal(unstagedDiff.exitCode, EXIT_CODE.OK);
    const unstagedData = JSON.parse(unstagedDiff.stdout) as {
      data: { diff: string; totals: { filesIncluded: number }; omitted: Array<{ path: string; reason: string }> };
    };
    assert.equal(unstagedData.data.totals.filesIncluded, 1);
    assert.ok(unstagedData.data.diff.includes("export const nota = 2;"), "Unstaged Unicode diff content should not be silently empty (H2)");
    assert.ok(unstagedData.data.omitted.some((o) => o.path === "módulo crédito/imagen ñ.png" && o.reason === "binary"));

    const stagedDiff = await runCli(["git", "diff", "--project", uniDir, "--mode", "staged", "--json"]);
    assert.equal(stagedDiff.exitCode, EXIT_CODE.OK);
    assert.equal(stagedDiff.stdout.includes("FAKE_UNI_ENV_SECRET_999"), false, "Unicode .env secret leaked!");
    assert.equal(stagedDiff.stdout.includes("FAKE_RENAME_FROM_ENV_111"), false, "Rename FROM sensitive .env.local leaked!");
    assert.equal(stagedDiff.stdout.includes("FAKE_RENAME_TO_ENV_222"), false, "Rename TO sensitive .env.prod leaked!");

    const stagedData = JSON.parse(stagedDiff.stdout) as {
      data: {
        diff: string;
        files: Array<{ path: string; previousPath?: string; included: boolean }>;
        omitted: Array<{ path: string; reason: string }>;
      };
    };
    assert.ok(stagedData.data.diff.includes("export const linea4 = 99;"), "Renamed file diff content should not be silently empty (H2)");
    assert.ok(stagedData.data.diff.includes("export const borrar = true;"), "Deleted file diff content should be included");
    assert.ok(
      stagedData.data.files.some(
        (f) => f.path === "módulo crédito/nuevo nombre ñ.ts" && f.previousPath === "src/antiguo nombre.ts" && f.included,
      ),
      "Renamed file metadata should preserve previousPath and path",
    );
    assert.ok(stagedData.data.omitted.some((o) => o.path === "módulo crédito/.env" && o.reason === "sensitive"));
    assert.ok(stagedData.data.omitted.some((o) => o.path === "docs/renombrado.txt" && o.reason === "sensitive"));
    assert.ok(stagedData.data.omitted.some((o) => o.path === "config/.env.prod" && o.reason === "sensitive"));
  });

  it("H9 regression: handles git diff --mode commit across 0 commits, 1 commit, 2+ commits, explicit SHA, and nonexistent ref", async () => {
    const cDir = path.join(baseTemp, "commit-modes-repo");
    fs.mkdirSync(cDir, { recursive: true });
    initSyntheticRepo(cDir);

    // 0 commits: default --mode commit should succeed cleanly with empty diff and warning
    const zeroDefault = await runCli(["git", "diff", "--project", cDir, "--mode", "commit", "--json"]);
    assert.equal(zeroDefault.exitCode, EXIT_CODE.OK, `0-commit default --mode commit failed: ${zeroDefault.stderr}`);
    const zeroData = JSON.parse(zeroDefault.stdout) as { warnings: string[]; data: { totals: { filesChanged: number }; diff: string } };
    assert.equal(zeroData.data.totals.filesChanged, 0);
    assert.equal(zeroData.data.diff, "");
    assert.ok(zeroData.warnings.length > 0);

    // 0 commits with explicit --commit HEAD -> clear exit 1 error
    const zeroExplicit = await runCli(["git", "diff", "--project", cDir, "--commit", "HEAD", "--json"]);
    assert.equal(zeroExplicit.exitCode, EXIT_CODE.RUNTIME_ERROR);
    assert.ok(zeroExplicit.stderr.includes("Referencia Git inexistente"));

    // 1 commit (root commit) with regular file + sensitive .env
    writeTextFile(cDir, "src/first.ts", "export const first = 1;\n");
    writeTextFile(cDir, ".env", "SECRET=FAKE_ROOT_COMMIT_SECRET_777\n");
    gitIn(cDir, ["add", "."]);
    gitIn(cDir, ["commit", "-m", "feat: first commit"]);
    const firstSha = gitIn(cDir, ["rev-parse", "--short", "HEAD"]).trim();

    const oneDefault = await runCli(["git", "diff", "--project", cDir, "--mode", "commit", "--json"]);
    assert.equal(oneDefault.exitCode, EXIT_CODE.OK, `1-commit --mode commit failed: ${oneDefault.stderr}`);
    assert.equal(oneDefault.stdout.includes("FAKE_ROOT_COMMIT_SECRET_777"), false);
    const oneData = JSON.parse(oneDefault.stdout) as { data: { diff: string; totals: { filesIncluded: number }; omitted: Array<{ path: string; reason: string }> } };
    assert.equal(oneData.data.totals.filesIncluded, 1);
    assert.ok(oneData.data.diff.includes("export const first = 1;"));
    assert.ok(oneData.data.omitted.some((o) => o.path === ".env" && o.reason === "sensitive"));

    // 2 commits
    writeTextFile(cDir, "src/second.ts", "export const second = 2;\n");
    gitIn(cDir, ["add", "src/second.ts"]);
    gitIn(cDir, ["commit", "-m", "feat: second commit"]);

    const twoDefault = await runCli(["git", "diff", "--project", cDir, "--mode", "commit", "--json"]);
    assert.equal(twoDefault.exitCode, EXIT_CODE.OK);
    const twoData = JSON.parse(twoDefault.stdout) as { data: { diff: string; totals: { filesIncluded: number } } };
    assert.equal(twoData.data.totals.filesIncluded, 1);
    assert.ok(twoData.data.diff.includes("export const second = 2;"));
    assert.equal(twoData.data.diff.includes("export const first = 1;"), false);

    // Explicit first commit SHA from a 2-commit repo
    const explicitRoot = await runCli(["git", "diff", "--project", cDir, "--commit", firstSha, "--json"]);
    assert.equal(explicitRoot.exitCode, EXIT_CODE.OK);
    const rootData = JSON.parse(explicitRoot.stdout) as { data: { diff: string } };
    assert.ok(rootData.data.diff.includes("export const first = 1;"));

    // Nonexistent ref and nonexistent range
    const badRef = await runCli(["git", "diff", "--project", cDir, "--commit", "no-existe-ref-xyz", "--json"]);
    assert.equal(badRef.exitCode, EXIT_CODE.RUNTIME_ERROR);
    assert.ok(badRef.stderr.includes("Referencia Git inexistente"));

    const badRange = await runCli(["git", "diff", "--project", cDir, "--range", `${firstSha}..no-existe-ref-xyz`, "--json"]);
    assert.equal(badRange.exitCode, EXIT_CODE.RUNTIME_ERROR);
    assert.ok(badRange.stderr.includes("Referencia Git inexistente"));
  });

  it("H2 unit: parses NUL-delimited rename order differences between status -z (dest then orig) and numstat -z (orig then dest)", () => {
    const statusRaw = [
      "# branch.head main",
      "2 R. N... 100644 100644 100644 aaa bbb R100 módulo crédito/nuevo ñ.ts",
      "src/viejo nombre.ts",
      "1 .M N... 100644 100644 100644 ccc ddd carpeta espacio/archivo con tildes áéíóú.ts",
      "? carpeta espacio/sin seguimiento ñ.ts",
      "",
    ].join("\0");
    const parsedStatus = parseGitStatusPorcelainV2Z(statusRaw);
    assert.deepEqual(parsedStatus.staged, ["módulo crédito/nuevo ñ.ts"]);
    assert.deepEqual(parsedStatus.modified, ["carpeta espacio/archivo con tildes áéíóú.ts"]);
    assert.deepEqual(parsedStatus.untracked, ["carpeta espacio/sin seguimiento ñ.ts"]);

    const numstatRaw = [
      "3\t1\t",
      "src/viejo nombre.ts",
      "módulo crédito/nuevo ñ.ts",
      "-\t-\tassets/logo ñ.png",
      "5\t2\tcarpeta espacio/archivo con tildes áéíóú.ts",
      "",
    ].join("\0");
    const parsedNumstat = parseGitNumstatZ(numstatRaw);
    assert.equal(parsedNumstat.length, 3);
    assert.equal(parsedNumstat[0]?.previousPath, "src/viejo nombre.ts");
    assert.equal(parsedNumstat[0]?.path, "módulo crédito/nuevo ñ.ts");
    assert.equal(parsedNumstat[0]?.insertions, 3);
    assert.equal(parsedNumstat[0]?.deletions, 1);
    assert.equal(parsedNumstat[1]?.binary, true);
    assert.equal(parsedNumstat[1]?.path, "assets/logo ñ.png");
    assert.equal(parsedNumstat[2]?.path, "carpeta espacio/archivo con tildes áéíóú.ts");
  });

  it("H18 regression: treats exact Git pathspecs literally (brackets, dynamic dirs, renames) across diff-files, diff-index, and diff-tree", async () => {
    const h18Dir = path.join(baseTemp, "h18-literal-pathspecs");
    fs.mkdirSync(h18Dir, { recursive: true });
    initSyntheticRepo(h18Dir);

    writeTextFile(h18Dir, "informe[12].txt", "base bracket\n");
    writeTextFile(h18Dir, "informe1.txt", "base one\n");
    writeTextFile(h18Dir, "informe2.txt", "base two\n");
    writeTextFile(h18Dir, "routes/[id]/page.ts", "export const dyn = 1;\n");
    writeTextFile(h18Dir, "routes/i/page.ts", "export const siblingI = 1;\n");
    writeTextFile(h18Dir, "src/viejo[12].txt", "linea1\nlinea2\nlinea3\n");
    writeTextFile(h18Dir, "src/viejo1.txt", "uno1\nuno2\nuno3\n");
    gitIn(h18Dir, ["add", "."]);
    gitIn(h18Dir, ["commit", "-m", "chore: h18 baseline"]);

    // Modify all files unstaged
    writeTextFile(h18Dir, "informe[12].txt", "updated bracket\n");
    writeTextFile(h18Dir, "informe1.txt", "UNSELECTED_ONE_SECRET_MARKER\n");
    writeTextFile(h18Dir, "informe2.txt", "UNSELECTED_TWO_SECRET_MARKER\n");
    writeTextFile(h18Dir, "routes/[id]/page.ts", "export const dyn = 2;\n");
    writeTextFile(h18Dir, "routes/i/page.ts", "export const UNSELECTED_DYNAMIC_I = 2;\n");

    // 1. diff-files (unstaged): selecting informe[12].txt must NOT include informe1.txt or informe2.txt
    const unstagedBracket = await runCli(["git", "diff", "--project", h18Dir, "--files", "informe[12].txt", "--json"]);
    assert.equal(unstagedBracket.exitCode, EXIT_CODE.OK);
    assert.equal(unstagedBracket.stdout.includes("UNSELECTED_ONE_SECRET_MARKER"), false, "diff-files leaked informe1.txt via glob");
    assert.equal(unstagedBracket.stdout.includes("UNSELECTED_TWO_SECRET_MARKER"), false, "diff-files leaked informe2.txt via glob");
    assert.ok(unstagedBracket.stdout.includes("updated bracket"));

    // 2. diff-files (unstaged): dynamic dir routes/[id]/page.ts must NOT match routes/i/page.ts
    const unstagedDyn = await runCli(["git", "diff", "--project", h18Dir, "--files", "routes/[id]/page.ts", "--json"]);
    assert.equal(unstagedDyn.exitCode, EXIT_CODE.OK);
    assert.equal(unstagedDyn.stdout.includes("UNSELECTED_DYNAMIC_I"), false, "diff-files leaked routes/i/page.ts via [id] glob");
    assert.ok(unstagedDyn.stdout.includes("export const dyn = 2;"));

    // 3. diff-index (staged) including rename with brackets
    gitIn(h18Dir, ["mv", "src/viejo[12].txt", "src/nuevo[12].txt"]);
    writeTextFile(h18Dir, "src/nuevo[12].txt", "linea1\nlinea2\nlinea3-mod\n");
    writeTextFile(h18Dir, "src/viejo1.txt", "UNSELECTED_RENAME_SIBLING\n");
    gitIn(h18Dir, ["add", "."]);

    const stagedBracket = await runCli(["git", "diff", "--project", h18Dir, "--mode", "staged", "--files", "informe[12].txt", "--json"]);
    assert.equal(stagedBracket.exitCode, EXIT_CODE.OK);
    assert.equal(stagedBracket.stdout.includes("UNSELECTED_ONE_SECRET_MARKER"), false, "diff-index leaked informe1.txt via glob");
    assert.equal(stagedBracket.stdout.includes("UNSELECTED_TWO_SECRET_MARKER"), false, "diff-index leaked informe2.txt via glob");
    assert.ok(stagedBracket.stdout.includes("updated bracket"));

    const stagedRename = await runCli(["git", "diff", "--project", h18Dir, "--mode", "staged", "--files", "src/nuevo[12].txt", "--json"]);
    assert.equal(stagedRename.exitCode, EXIT_CODE.OK);
    assert.equal(stagedRename.stdout.includes("UNSELECTED_RENAME_SIBLING"), false, "diff-index rename leaked viejo1.txt via glob");
    assert.ok(stagedRename.stdout.includes("linea3-mod"));

    // 4. diff-tree (commit)
    gitIn(h18Dir, ["commit", "-m", "feat: h18 changes"]);
    const commitBracket = await runCli(["git", "diff", "--project", h18Dir, "--mode", "commit", "--files", "informe[12].txt", "--json"]);
    assert.equal(commitBracket.exitCode, EXIT_CODE.OK);
    assert.equal(commitBracket.stdout.includes("UNSELECTED_ONE_SECRET_MARKER"), false, "diff-tree leaked informe1.txt via glob");
    assert.equal(commitBracket.stdout.includes("UNSELECTED_TWO_SECRET_MARKER"), false, "diff-tree leaked informe2.txt via glob");
    assert.ok(commitBracket.stdout.includes("updated bracket"));
  });

  it("H4 regression: redacts fake secrets and strips ANSI/control chars in commit subjects across all output modes", async () => {
    const h4Dir = path.join(baseTemp, "h4-commit-subject");
    fs.mkdirSync(h4Dir, { recursive: true });
    initSyntheticRepo(h4Dir);
    const fakeToken = "sk_live_FAKE_COMMIT_SUBJ_9876543210";
    const fakeBearer = "OpaqueCommitBearer1234567890";
    writeTextFile(h4Dir, "src/index.ts", "export const ok = true;\n");
    gitIn(h4Dir, ["add", "."]);
    gitIn(h4Dir, [
      "commit",
      "-m",
      `fix: ajuste crédito \x1b[31mrojo\x1b[0m con ${fakeToken} y bearer ${fakeBearer}`,
    ]);

    for (const flags of [[], ["--json"], ["--compact"], ["--json", "--compact"]]) {
      const res = await runCli(["git", "summary", "--project", h4Dir, ...flags]);
      assert.equal(res.exitCode, EXIT_CODE.OK);
      assert.equal(res.stdout.includes(fakeToken), false, `Commit token leaked in mode ${flags.join(" ")}`);
      assert.equal(res.stdout.includes(fakeBearer), false, `Commit bearer leaked in mode ${flags.join(" ")}`);
      assert.equal(res.stdout.includes("\x1b["), false, `ANSI sequence leaked in mode ${flags.join(" ")}`);
      assert.equal(res.stderr.includes(fakeToken), false);
    }

    const fullJson = await runCli(["git", "summary", "--project", h4Dir, "--json"]);
    const parsed = JSON.parse(fullJson.stdout) as { data: { commit: { subject: string } } };
    assert.ok(parsed.data.commit.subject.includes("ajuste crédito rojo"));
    assert.ok(parsed.data.commit.subject.includes("[REDACTED"));
  });

  it("H10 regression: git summary --compact exposes actionable paths, renames, deletions, conflicts, truncation, Unicode, and protects sensitive paths", async () => {
    const h10Dir = path.join(baseTemp, "h10-compact-summary");
    fs.mkdirSync(h10Dir, { recursive: true });
    initSyntheticRepo(h10Dir);

    writeTextFile(h10Dir, "src/base.ts", "export const a = 1;\n");
    writeTextFile(h10Dir, "src/obsoleto.ts", "export const old = 1;\n");
    writeTextFile(h10Dir, "src/antiguo nombre.ts", "export const r = 1;\nexport const r2 = 2;\nexport const r3 = 3;\n");
    writeTextFile(h10Dir, ".env", "DATABASE_URL=postgresql://u:FAKE_H10_PASS@localhost/db\n");
    gitIn(h10Dir, ["add", "."]);
    gitIn(h10Dir, ["commit", "-m", "chore: h10 baseline"]);

    // 1) Clean repo must produce a single minimal line with state=clean.
    const cleanRes = await runCli(["git", "summary", "--project", h10Dir, "--compact"]);
    assert.equal(cleanRes.exitCode, EXIT_CODE.OK);
    assert.equal(cleanRes.stderr, "");
    const cleanLines = cleanRes.stdout.trim().split(/\r?\n/);
    assert.equal(cleanLines.length, 1);
    assert.ok(cleanLines[0]?.includes("state=clean"));

    // 2) Mixed staged, unstaged, deleted, Unicode rename, untracked, secret-in-filename, and sensitive paths.
    writeTextFile(h10Dir, "src/base.ts", "export const a = 2;\n");
    gitIn(h10Dir, ["rm", "src/obsoleto.ts"]);
    gitIn(h10Dir, ["mv", "src/antiguo nombre.ts", "src/facturación ñ.ts"]);
    writeTextFile(h10Dir, "src/nuevo archivo.ts", "export const n = 1;\n");
    writeTextFile(h10Dir, "src/nota-sk_live_FAKE_FILE_TOKEN_1234567890.ts", "export const t = 1;\n");
    writeTextFile(h10Dir, ".env", "DATABASE_URL=postgresql://u:FAKE_H10_PASS_2@localhost/db\n");
    writeTextFile(h10Dir, "secrets.json", '{"k":"FAKE_H10_SECRET"}\n');

    const compactRes = await runCli(["git", "summary", "--project", h10Dir, "--compact"]);
    assert.equal(compactRes.exitCode, EXIT_CODE.OK);
    assert.equal(compactRes.stderr, "");
    const out = compactRes.stdout;
    assert.ok(out.includes("state=dirty"));
    assert.ok(out.includes("RENAMED (1/1): src/antiguo nombre.ts -> src/facturación ñ.ts"), `Missing rename in:\n${out}`);
    assert.ok(out.includes("DELETED (1/1): src/obsoleto.ts"), `Missing deletion in:\n${out}`);
    assert.ok(out.includes("STAGED (2/2): src/facturación ñ.ts, src/obsoleto.ts"), `Missing staged list in:\n${out}`);
    assert.ok(out.includes("UNSTAGED (1/1): src/base.ts"), `Missing unstaged list in:\n${out}`);
    assert.ok(out.includes("UNTRACKED (2/2):"), `Missing untracked list in:\n${out}`);
    assert.ok(out.includes("SENSITIVE_PROTECTED 2"), `Missing sensitive protection count in:\n${out}`);
    assert.equal(out.includes(".env"), false, "Sensitive .env path must not be exposed in compact path list");
    assert.equal(out.includes("secrets.json"), false, "Sensitive secrets.json path must not be exposed in compact path list");
    assert.equal(out.includes("FAKE_FILE_TOKEN_1234567890"), false, "Secret in filename must be redacted");
    assert.ok(out.includes("[REDACTED_TOKEN]"));

    // Verify JSON compact preserves schema + additive renames/deleted/sensitive without leaking sensitive paths.
    const jsonCompact = await runCli(["git", "summary", "--project", h10Dir, "--json", "--compact"]);
    assert.equal(jsonCompact.exitCode, EXIT_CODE.OK);
    const parsedJc = JSON.parse(jsonCompact.stdout) as {
      data: {
        clean: boolean;
        counts: { deleted: number; renamed: number; sensitive: number };
        renames: Array<{ from: string; to: string }>;
        deleted: string[];
        modified: string[];
        untracked: string[];
      };
    };
    assert.equal(parsedJc.data.clean, false);
    assert.equal(parsedJc.data.counts.deleted, 1);
    assert.equal(parsedJc.data.counts.renamed, 1);
    assert.equal(parsedJc.data.counts.sensitive, 2);
    assert.deepEqual(parsedJc.data.renames, [{ from: "src/antiguo nombre.ts", to: "src/facturación ñ.ts" }]);
    assert.deepEqual(parsedJc.data.deleted, ["src/obsoleto.ts"]);
    assert.equal(parsedJc.data.modified.includes(".env"), false);
    assert.equal(parsedJc.data.untracked.includes("secrets.json"), false);

    // 3) Truncation & deterministic order on many files (25 untracked files + --limit 4).
    for (let i = 1; i <= 25; i += 1) {
      writeTextFile(h10Dir, `src/bulk/file-${String(i).padStart(2, "0")}.ts`, `export const f = ${i};\n`);
    }
    const bulkDefault = await runCli(["git", "summary", "--project", h10Dir, "--compact"]);
    assert.equal(bulkDefault.exitCode, EXIT_CODE.OK);
    assert.ok(bulkDefault.stdout.includes("TRUNCATED omitted="), `Expected truncation indicator:\n${bulkDefault.stdout}`);
    assert.ok(bulkDefault.stdout.includes("omitted"));
    assert.ok(Buffer.byteLength(bulkDefault.stdout, "utf8") < 2600, "Compact output must stay bounded on bulk changes");

    const bulkLimited = await runCli(["git", "summary", "--project", h10Dir, "--compact", "--limit", "4"]);
    assert.equal(bulkLimited.exitCode, EXIT_CODE.OK);
    assert.ok(bulkLimited.stdout.includes("UNTRACKED (4/27):"), `Expected --limit 4 respected:\n${bulkLimited.stdout}`);
    assert.ok(bulkLimited.stdout.includes("...+23 omitted"));
  });
});
