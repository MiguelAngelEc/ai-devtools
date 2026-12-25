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
  // Single Node.js process path (Node >= 22.18/23.6+ or invoked with --experimental-strip-types).
  const { main } = await import(new URL("../src/cli.ts", import.meta.url).href);
  await main(process.argv.slice(2));
} else {
  // Node 22.6..22.17 compatibility fallback: native strip-types requires --experimental-strip-types
  // at process startup (measured faster and warning-free vs module.register + stripTypeScriptTypes).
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
