export const AIDEV_VERSION = "0.1.0";
export const SCHEMA_VERSION = "1.0";

export const EXIT_CODE = {
  OK: 0,
  RUNTIME_ERROR: 1,
  USAGE_OR_CONFIG_ERROR: 2,
  SECURITY_OR_RESOURCE_BLOCK: 3,
} as const;

export type ExitCode = (typeof EXIT_CODE)[keyof typeof EXIT_CODE];

export type TokenEstimate = {
  approxTokens: number;
  method: "utf8_bytes_div_4_approx";
  note: "Estimacion aproximada basada en bytes UTF-8 / 4; no es un conteo exacto de tokenizador.";
};

export interface GlobalOptions {
  help: boolean;
  json: boolean;
  compact: boolean;
  limit?: number;
  maxBytes?: number;
  project?: string;
  config?: string;
}

export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | boolean | string[]>;
  global: GlobalOptions;
}

export interface MemoryThresholds {
  warnPercent: number;
  criticalPercent: number;
  minFreeMb: number;
}

export interface OutputLimits {
  maxItems: number;
  maxDiffBytes: number;
  maxFileBytes: number;
  maxReportBytes: number;
}

export interface ReportLocations {
  vitestPaths: string[];
  playwrightPaths: string[];
  jsonlPaths: string[];
}

export interface AidevConfig {
  projectName: string;
  relevantDirs: string[];
  excludedDirs: string[];
  limits: OutputLimits;
  reports: ReportLocations;
  moduleGroups: Record<string, string[]>;
  memoryThresholds: MemoryThresholds;
}

export interface LoadedConfig {
  config: AidevConfig;
  configPath: string | null;
  projectRoot: string;
}

export interface CommandEnvelope<TData> {
  schemaVersion: typeof SCHEMA_VERSION;
  tool: "aidev";
  version: typeof AIDEV_VERSION;
  command: string;
  readOnly: true;
  ok: boolean;
  exitCode: ExitCode;
  projectRoot?: string;
  warnings: string[];
  data: TData;
  meta: {
    durationMs: number;
    truncated?: boolean;
    outputBytes?: number;
    tokenEstimate?: TokenEstimate;
  };
}

export interface CommandResult<TData = unknown> {
  command: string;
  ok: boolean;
  exitCode: ExitCode;
  projectRoot?: string;
  warnings: string[];
  data: TData;
  truncated?: boolean;
  formatHuman: (compact: boolean) => string;
  formatCompactJson?: () => unknown;
}

export class AidevError extends Error {
  readonly exitCode: ExitCode;
  readonly code: string;

  constructor(code: string, message: string, exitCode: ExitCode) {
    super(message);
    this.name = "AidevError";
    this.code = code;
    this.exitCode = exitCode;
  }
}

export class CliUsageError extends AidevError {
  constructor(message: string) {
    super("CLI_USAGE_ERROR", message, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
    this.name = "CliUsageError";
  }
}

export class ConfigValidationError extends AidevError {
  constructor(message: string) {
    super("CONFIG_VALIDATION_ERROR", message, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
    this.name = "ConfigValidationError";
  }
}

export class SecurityGuardError extends AidevError {
  constructor(message: string) {
    super("SECURITY_GUARD_BLOCK", message, EXIT_CODE.SECURITY_OR_RESOURCE_BLOCK);
    this.name = "SecurityGuardError";
  }
}

export class RuntimeCommandError extends AidevError {
  constructor(message: string) {
    super("RUNTIME_ERROR", message, EXIT_CODE.RUNTIME_ERROR);
    this.name = "RuntimeCommandError";
  }
}
