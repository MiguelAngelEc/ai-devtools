import fs from "node:fs";
import path from "node:path";
import { LIMITS, validateMemoryThresholds } from "./limits.ts";
import { resolveSafeProjectPath, resolveSafeProjectRoot } from "./security.ts";
import {
  ConfigValidationError,
  type AidevConfig,
  type LoadedConfig,
  type MemoryThresholds,
  type OutputLimits,
  type ReportLocations,
} from "./types.ts";

export const DEFAULT_CONFIG: AidevConfig = {
  projectName: "",
  relevantDirs: ["src", "tests"],
  excludedDirs: [
    "node_modules",
    ".git",
    "dist",
    "build",
    "coverage",
    ".next",
    ".cache",
    ".ruff_cache",
    "playwright-report",
    "test-results",
  ],
  limits: {
    maxItems: LIMITS.defaults.maxItems,
    maxDiffBytes: LIMITS.defaults.maxDiffBytes,
    maxFileBytes: LIMITS.defaults.maxFileBytes,
    maxReportBytes: LIMITS.defaults.maxReportBytes,
  },
  reports: {
    vitestPaths: ["reports/vitest.json", "test-results/vitest.json", "vitest-report.json"],
    playwrightPaths: ["playwright-report/results.json", "test-results/results.json", "e2e/results/raw"],
    jsonlPaths: ["e2e/results", "reports"],
  },
  moduleGroups: {},
  memoryThresholds: {
    warnPercent: LIMITS.memoryDefaults.warnPercent,
    criticalPercent: LIMITS.memoryDefaults.criticalPercent,
    minFreeMb: LIMITS.memoryDefaults.minFreeMb,
  },
};

const ALLOWED_TOP_KEYS = new Set([
  "$schema",
  "projectName",
  "relevantDirs",
  "excludedDirs",
  "limits",
  "reports",
  "moduleGroups",
  "memoryThresholds",
]);

const FORBIDDEN_EXECUTABLE_KEYS = new Set([
  "command",
  "commands",
  "exec",
  "execute",
  "script",
  "scripts",
  "shell",
  "hook",
  "hooks",
  "run",
  "postRun",
  "preRun",
]);

function assertPlainObject(val: unknown, label: string): Record<string, unknown> {
  if (typeof val !== "object" || val === null || Array.isArray(val)) {
    throw new ConfigValidationError(`'${label}' debe ser un objeto JSON valido.`);
  }
  return val as Record<string, unknown>;
}

function assertStringArray(val: unknown, label: string): string[] {
  if (!Array.isArray(val) || val.some((v) => typeof v !== "string" || v.trim().length === 0)) {
    throw new ConfigValidationError(`'${label}' debe ser un arreglo de cadenas no vacias.`);
  }
  return val.map((v) => v.trim());
}

function assertSafeNumber(val: unknown, label: string, min: number, max: number): number {
  if (typeof val !== "number" || !Number.isFinite(val) || val < min || val > max) {
    throw new ConfigValidationError(`'${label}' debe ser un numero en el rango [${min}..${max}].`);
  }
  return val;
}

function scanForForbiddenKeys(obj: unknown, trail = "root"): void {
  if (typeof obj !== "object" || obj === null) {
    return;
  }
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => scanForForbiddenKeys(item, `${trail}[${idx}]`));
    return;
  }
  for (const [key, val] of Object.entries(obj)) {
    if (FORBIDDEN_EXECUTABLE_KEYS.has(key)) {
      throw new ConfigValidationError(
        `Campo ejecutable prohibido '${trail}.${key}': aidev.config.json es estrictamente declarativo y no puede ejecutar comandos.`,
      );
    }
    scanForForbiddenKeys(val, `${trail}.${key}`);
  }
}

export function validateConfigObject(raw: unknown, fallbackProjectName: string): AidevConfig {
  const obj = assertPlainObject(raw, "config");
  scanForForbiddenKeys(obj);

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_TOP_KEYS.has(key)) {
      throw new ConfigValidationError(`Campo no soportado en aidev.config.json: '${key}'.`);
    }
  }

  let projectName = fallbackProjectName;
  if (obj["projectName"] !== undefined) {
    if (typeof obj["projectName"] !== "string" || obj["projectName"].trim().length === 0) {
      throw new ConfigValidationError("'projectName' debe ser una cadena no vacia.");
    }
    projectName = obj["projectName"].trim();
  }

  const relevantDirs =
    obj["relevantDirs"] !== undefined
      ? assertStringArray(obj["relevantDirs"], "relevantDirs")
      : [...DEFAULT_CONFIG.relevantDirs];

  const excludedDirs =
    obj["excludedDirs"] !== undefined
      ? assertStringArray(obj["excludedDirs"], "excludedDirs")
      : [...DEFAULT_CONFIG.excludedDirs];

  const limits: OutputLimits = { ...DEFAULT_CONFIG.limits };
  if (obj["limits"] !== undefined) {
    const rawLimits = assertPlainObject(obj["limits"], "limits");
    const allowedLimitKeys = new Set(["maxItems", "maxDiffBytes", "maxFileBytes", "maxReportBytes"]);
    for (const key of Object.keys(rawLimits)) {
      if (!allowedLimitKeys.has(key)) {
        throw new ConfigValidationError(`Campo no soportado en 'limits': '${key}'.`);
      }
    }
    if (rawLimits["maxItems"] !== undefined) {
      limits.maxItems = assertSafeNumber(
        rawLimits["maxItems"],
        "limits.maxItems",
        LIMITS.configRanges.maxItems.min,
        LIMITS.configRanges.maxItems.max,
      );
    }
    if (rawLimits["maxDiffBytes"] !== undefined) {
      limits.maxDiffBytes = assertSafeNumber(
        rawLimits["maxDiffBytes"],
        "limits.maxDiffBytes",
        LIMITS.configRanges.maxDiffBytes.min,
        LIMITS.configRanges.maxDiffBytes.max,
      );
    }
    if (rawLimits["maxFileBytes"] !== undefined) {
      limits.maxFileBytes = assertSafeNumber(
        rawLimits["maxFileBytes"],
        "limits.maxFileBytes",
        LIMITS.configRanges.maxFileBytes.min,
        LIMITS.configRanges.maxFileBytes.max,
      );
    }
    if (rawLimits["maxReportBytes"] !== undefined) {
      limits.maxReportBytes = assertSafeNumber(
        rawLimits["maxReportBytes"],
        "limits.maxReportBytes",
        LIMITS.configRanges.maxReportBytes.min,
        LIMITS.configRanges.maxReportBytes.max,
      );
    }
  }

  const reports: ReportLocations = {
    vitestPaths: [...DEFAULT_CONFIG.reports.vitestPaths],
    playwrightPaths: [...DEFAULT_CONFIG.reports.playwrightPaths],
    jsonlPaths: [...DEFAULT_CONFIG.reports.jsonlPaths],
  };
  if (obj["reports"] !== undefined) {
    const rawReports = assertPlainObject(obj["reports"], "reports");
    const allowedReportKeys = new Set(["vitestPaths", "playwrightPaths", "jsonlPaths"]);
    for (const key of Object.keys(rawReports)) {
      if (!allowedReportKeys.has(key)) {
        throw new ConfigValidationError(`Campo no soportado en 'reports': '${key}'.`);
      }
    }
    if (rawReports["vitestPaths"] !== undefined) {
      reports.vitestPaths = assertStringArray(rawReports["vitestPaths"], "reports.vitestPaths");
    }
    if (rawReports["playwrightPaths"] !== undefined) {
      reports.playwrightPaths = assertStringArray(rawReports["playwrightPaths"], "reports.playwrightPaths");
    }
    if (rawReports["jsonlPaths"] !== undefined) {
      reports.jsonlPaths = assertStringArray(rawReports["jsonlPaths"], "reports.jsonlPaths");
    }
  }

  const moduleGroups: Record<string, string[]> = {};
  if (obj["moduleGroups"] !== undefined) {
    const rawGroups = assertPlainObject(obj["moduleGroups"], "moduleGroups");
    for (const [groupName, prefixes] of Object.entries(rawGroups)) {
      moduleGroups[groupName] = assertStringArray(prefixes, `moduleGroups.${groupName}`);
    }
  }

  const memoryThresholds: MemoryThresholds = { ...DEFAULT_CONFIG.memoryThresholds };
  if (obj["memoryThresholds"] !== undefined) {
    const rawMem = assertPlainObject(obj["memoryThresholds"], "memoryThresholds");
    const allowedMemKeys = new Set(["warnPercent", "criticalPercent", "minFreeMb"]);
    for (const key of Object.keys(rawMem)) {
      if (!allowedMemKeys.has(key)) {
        throw new ConfigValidationError(`Campo no soportado en 'memoryThresholds': '${key}'.`);
      }
    }
    if (rawMem["warnPercent"] !== undefined) {
      memoryThresholds.warnPercent = assertSafeNumber(
        rawMem["warnPercent"],
        "memoryThresholds.warnPercent",
        LIMITS.memoryRanges.warnPercent.min,
        LIMITS.memoryRanges.warnPercent.max,
      );
    }
    if (rawMem["criticalPercent"] !== undefined) {
      memoryThresholds.criticalPercent = assertSafeNumber(
        rawMem["criticalPercent"],
        "memoryThresholds.criticalPercent",
        LIMITS.memoryRanges.criticalPercent.min,
        LIMITS.memoryRanges.criticalPercent.max,
      );
    }
    if (rawMem["minFreeMb"] !== undefined) {
      memoryThresholds.minFreeMb = assertSafeNumber(
        rawMem["minFreeMb"],
        "memoryThresholds.minFreeMb",
        LIMITS.memoryRanges.minFreeMb.min,
        LIMITS.memoryRanges.minFreeMb.max,
      );
    }
    validateMemoryThresholds(memoryThresholds, "config");
  }

  return {
    projectName,
    relevantDirs,
    excludedDirs,
    limits,
    reports,
    moduleGroups,
    memoryThresholds,
  };
}

export function loadProjectConfig(projectInput?: string, explicitConfigPath?: string): LoadedConfig {
  const projectRoot = resolveSafeProjectRoot(projectInput);
  const fallbackName = path.basename(projectRoot);

  let configPath: string | null = null;
  if (explicitConfigPath) {
    configPath = resolveSafeProjectPath(projectRoot, explicitConfigPath, { mustExist: true });
  } else {
    const defaultCandidate = path.join(projectRoot, "aidev.config.json");
    if (fs.existsSync(defaultCandidate)) {
      configPath = resolveSafeProjectPath(projectRoot, "aidev.config.json", { mustExist: true });
    }
  }

  if (!configPath) {
    return {
      config: { ...DEFAULT_CONFIG, projectName: fallbackName },
      configPath: null,
      projectRoot,
    };
  }

  let parsedJson: unknown;
  try {
    const rawText = fs.readFileSync(configPath, "utf8");
    parsedJson = JSON.parse(rawText);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigValidationError(`No se pudo leer o parsear ${configPath}: ${msg}`);
  }

  return {
    config: validateConfigObject(parsedJson, fallbackName),
    configPath,
    projectRoot,
  };
}

export function classifyModule(relPath: string, moduleGroups: Record<string, string[]>): string {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  for (const [group, prefixes] of Object.entries(moduleGroups)) {
    for (const rawPrefix of prefixes) {
      const prefix = rawPrefix.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
      if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
        return group;
      }
    }
  }
  const firstSlash = normalized.indexOf("/");
  return firstSlash === -1 ? "(root)" : normalized.slice(0, firstSlash);
}
