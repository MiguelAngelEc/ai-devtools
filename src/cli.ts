import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { resolveCommand, ROOT_HELP } from "./commands/index.ts";
import { getBoolFlag, parseArgs } from "./core/args.ts";
import { renderCommandOutput, renderErrorOutput } from "./core/output.ts";
import { AIDEV_VERSION, AidevError, EXIT_CODE, type GlobalOptions } from "./core/types.ts";

export interface CliRunOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export async function runCli(argv: string[]): Promise<CliRunOutput> {
  const started = performance.now();
  let globalOpts: GlobalOptions = { help: false, json: false, compact: false };
  let commandLabel = "aidev";

  try {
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

    const result = await registration.run(parsed);
    const durationMs = Math.round(performance.now() - started);
    const rendered = renderCommandOutput(result, parsed.global, durationMs);
    return {
      exitCode: result.exitCode,
      stdout: rendered.stdout,
      stderr: rendered.stderr,
    };
  } catch (err: unknown) {
    if (err instanceof AidevError) {
      const rendered = renderErrorOutput(commandLabel, err.code, err.message, err.exitCode, globalOpts);
      return { exitCode: err.exitCode, stdout: rendered.stdout, stderr: rendered.stderr };
    }
    const msg = err instanceof Error ? err.message : String(err);
    const rendered = renderErrorOutput(commandLabel, "UNEXPECTED_ERROR", msg, EXIT_CODE.RUNTIME_ERROR, globalOpts);
    return { exitCode: EXIT_CODE.RUNTIME_ERROR, stdout: rendered.stdout, stderr: rendered.stderr };
  }
}

const isDirectRun =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const res = await runCli(process.argv.slice(2));
  if (res.stdout) {
    process.stdout.write(res.stdout);
  }
  if (res.stderr) {
    process.stderr.write(res.stderr);
  }
  process.exit(res.exitCode);
}
