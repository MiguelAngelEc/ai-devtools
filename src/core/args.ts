import { LIMITS } from "./limits.ts";
import { CliUsageError, type GlobalOptions, type ParsedArgs } from "./types.ts";

const BOOLEAN_FLAGS = new Set([
  "help",
  "h",
  "json",
  "compact",
  "fast",
  "all",
  "stat-only",
  "include-untracked",
  "fail-on-critical",
  "version",
  "v",
]);

const VALUE_FLAGS = new Set([
  "limit",
  "max-bytes",
  "project",
  "config",
  "mode",
  "commit",
  "range",
  "files",
  "path",
  "file",
  "dir",
  "warn-pct",
  "critical-pct",
  "min-free-mb",
  "format",
]);

const REPEATABLE_FLAGS = new Set(["file", "files", "path"]);

export function parsePositiveInt(raw: unknown, flagName: string, min = 1, max = 10_000_000): number {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) {
    throw new CliUsageError(`Flag --${flagName} requiere un entero positivo valido (recibido: ${String(raw)}).`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new CliUsageError(`Flag --${flagName} fuera de rango permitido [${min}..${max}] (recibido: ${value}).`);
  }
  return value;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};

  const setFlag = (name: string, val: string | boolean): void => {
    if (REPEATABLE_FLAGS.has(name) && typeof val === "string") {
      const existing = flags[name];
      if (Array.isArray(existing)) {
        existing.push(val);
      } else if (typeof existing === "string") {
        flags[name] = [existing, val];
      } else {
        flags[name] = [val];
      }
      return;
    }
    flags[name] = val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === undefined) {
      continue;
    }

    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }

    if (token === "-h") {
      setFlag("help", true);
      continue;
    }

    if (token === "-v") {
      setFlag("version", true);
      continue;
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const name = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
      const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (!name) {
        throw new CliUsageError("Flag vacio '--' no valido.");
      }

      if (BOOLEAN_FLAGS.has(name)) {
        if (inlineVal !== undefined) {
          if (inlineVal === "true" || inlineVal === "1") {
            setFlag(name, true);
          } else if (inlineVal === "false" || inlineVal === "0") {
            setFlag(name, false);
          } else {
            throw new CliUsageError(`Flag booleano --${name} no acepta el valor '${inlineVal}'.`);
          }
        } else {
          setFlag(name, true);
        }
        continue;
      }

      if (VALUE_FLAGS.has(name)) {
        const val = inlineVal !== undefined ? inlineVal : argv[i + 1];
        if (val === undefined || (inlineVal === undefined && val.startsWith("--"))) {
          throw new CliUsageError(`Flag --${name} requiere un valor.`);
        }
        if (inlineVal === undefined) {
          i += 1;
        }
        setFlag(name, val);
        continue;
      }

      throw new CliUsageError(`Flag desconocido: --${name}. Usa --help para ver las opciones permitidas.`);
    }

    if (token.startsWith("-") && token.length > 1) {
      throw new CliUsageError(`Flag corto desconocido: ${token}. Usa --help para ver las opciones permitidas.`);
    }

    positionals.push(token);
  }

  const parsedLimit =
    typeof flags["limit"] === "string"
      ? parsePositiveInt(flags["limit"], "limit", LIMITS.cliRanges.limit.min, LIMITS.cliRanges.limit.max)
      : undefined;
  const parsedMaxBytes =
    typeof flags["max-bytes"] === "string"
      ? parsePositiveInt(
          flags["max-bytes"],
          "max-bytes",
          LIMITS.cliRanges.maxBytesAbsolute.min,
          LIMITS.cliRanges.maxBytesAbsolute.max,
        )
      : undefined;
  const parsedProject = typeof flags["project"] === "string" ? flags["project"] : undefined;
  const parsedConfig = typeof flags["config"] === "string" ? flags["config"] : undefined;

  const global: GlobalOptions = {
    help: Boolean(flags["help"]),
    json: Boolean(flags["json"]),
    compact: Boolean(flags["compact"]),
    ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
    ...(parsedMaxBytes !== undefined ? { maxBytes: parsedMaxBytes } : {}),
    ...(parsedProject !== undefined ? { project: parsedProject } : {}),
    ...(parsedConfig !== undefined ? { config: parsedConfig } : {}),
  };

  return { positionals, flags, global };
}

export function getStringFlag(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags[name];
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value[value.length - 1];
  }
  return undefined;
}

export function getStringArrayFlag(parsed: ParsedArgs, name: string): string[] {
  const value = parsed.flags[name];
  if (Array.isArray(value)) {
    return value
      .flatMap((v) => v.split(","))
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
  }
  return [];
}

export function getBoolFlag(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags[name] === true;
}
