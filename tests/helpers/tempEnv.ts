import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function createTempDir(prefix = "aidev-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

export function writeTextFile(root: string, relPath: string, content: string): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
  return full;
}

export function writeBinaryFile(root: string, relPath: string, bytes: number[]): string {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, Buffer.from(bytes));
  return full;
}

export function gitIn(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "AI DevTools Test",
      GIT_AUTHOR_EMAIL: "test@aidev.local",
      GIT_COMMITTER_NAME: "AI DevTools Test",
      GIT_COMMITTER_EMAIL: "test@aidev.local",
    },
  });
}

export function initSyntheticRepo(dir: string): void {
  gitIn(dir, ["init", "-b", "main"]);
  gitIn(dir, ["config", "user.name", "AI DevTools Test"]);
  gitIn(dir, ["config", "user.email", "test@aidev.local"]);
  gitIn(dir, ["config", "core.autocrlf", "false"]);
}
