#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const cliEntry = path.resolve(currentDir, "..", "src", "cli.ts");

const hasStripTypes =
  process.execArgv.includes("--experimental-strip-types") ||
  Boolean(process.features && "typescript" in process.features && process.features.typescript);

if (hasStripTypes) {
  await import(new URL("../src/cli.ts", import.meta.url).href);
} else {
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      cliEntry,
      ...process.argv.slice(2),
    ],
    { stdio: "inherit" },
  );
  if (result.error) {
    process.stderr.write(`aidev: failed to launch Node 22 runtime: ${result.error.message}\n`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
