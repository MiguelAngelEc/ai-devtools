import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { AIDEV_VERSION, AidevError, EXIT_CODE, type GlobalOptions } from "./core/types.ts";

export interface CliRunOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function runCli(argv: string[]): Promise<CliRunOutput> {
  // Fast paths: avoid loading argument parser, output formatter, security, or command modules.
  if (argv.length === 1 && (argv[0] === "--version" || argv[0] === "-v")) {
    return { exitCode: EXIT_CODE.OK, stdout: `aidev ${AIDEV_VERSION}\n`, stderr: "" };
  }
  if (argv.length === 0 || (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h"))) {
    const { ROOT_HELP } = await import("./commands/help.ts");
    return { exitCode: EXIT_CODE.OK, stdout: ROOT_HELP, stderr: "" };
  }

  const started = performance.now();
  // Pre-detect --json/--compact so errors thrown during parseArgs still honor structured error output.
  let globalOpts: GlobalOptions = {
    help: false,
    json: argv.includes("--json") || argv.includes("--json=true") || argv.includes("--json=1"),
    compact: argv.includes("--compact") || argv.includes("--compact=true") || argv.includes("--compact=1"),
  };
  let commandLabel = "aidev";

  try {
    const [{ getBoolFlag, parseArgs }, { resolveCommand, ROOT_HELP }] = await Promise.all([
      import("./core/args.ts"),
      import("./commands/index.ts"),
    ]);

    const parsed = parseArgs(argv);
    globalOpts = parsed.global;

    if (getBoolFlag(parsed, "version") && parsed.positionals.length === 0) {
      return { exitCode: EXIT_CODE.OK, stdout: `aidev ${AIDEV_VERSION}\n`, stderr: "" };
    }

    if (parsed.positionals.length === 0) {
      return { exitCode: EXIT_CODE.OK, stdout: ROOT_HELP, stderr: "" };
    }

    const { registration, helpText } = resolveCommand(parsed.positionals);
    commandLabel = registration?.key ?? parsed.positionals.join(" ");

    if (parsed.global.help || !registration) {
      return { exitCode: EXIT_CODE.OK, stdout: helpText ?? ROOT_HELP, stderr: "" };
    }

    if (parsed.global.maxBytes !== undefined) {
      const { validateCommandMaxBytes } = await import("./core/limits.ts");
      validateCommandMaxBytes(registration.key, parsed.global.maxBytes);
    }

    const [run, { renderCommandOutput }] = await Promise.all([
      registration.loadRun(),
      import("./core/output.ts"),
    ]);

    const result = await run(parsed);
    const durationMs = Math.round(performance.now() - started);
    const rendered = renderCommandOutput(result, parsed.global, durationMs);
    return {
      exitCode: result.exitCode,
      stdout: rendered.stdout,
      stderr: rendered.stderr,
    };
  } catch (err: unknown) {
    const { renderErrorOutput } = await import("./core/output.ts");
    if (err instanceof AidevError) {
      const rendered = renderErrorOutput(commandLabel, err.code, err.message, err.exitCode, globalOpts);
      return { exitCode: err.exitCode, stdout: rendered.stdout, stderr: rendered.stderr };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const rendered = renderErrorOutput(commandLabel, "UNEXPECTED_ERROR", msg, EXIT_CODE.RUNTIME_ERROR, globalOpts);
    return { exitCode: EXIT_CODE.RUNTIME_ERROR, stdout: rendered.stdout, stderr: rendered.stderr };
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const res = await runCli(argv);
  if (res.stdout) {
    process.stdout.write(res.stdout);
  }
  if (res.stderr) {
    process.stderr.write(res.stderr);
  }
  process.exit(res.exitCode);
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  await main(process.argv.slice(2));
}
