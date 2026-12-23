import os from "node:os";
import { getBoolFlag, getStringFlag, parsePositiveInt } from "../core/args.ts";
import { loadProjectConfig } from "../core/config.ts";
import { EXIT_CODE, type CommandResult, type MemoryThresholds, type ParsedArgs } from "../core/types.ts";

export interface MemoryData {
  status: "ok" | "warn" | "critical";
  totalBytes: number;
  freeBytes: number;
  usedBytes: number;
  totalMb: number;
  freeMb: number;
  usedMb: number;
  totalGb: number;
  freeGb: number;
  usedGb: number;
  usedPercent: number;
  thresholds: MemoryThresholds;
}

export const MEMORY_HELP = `Uso: aidev memory [opciones]

Reporta uso actual de memoria RAM y evalua umbrales configurables (solo lectura).

Opciones:
  --project <ruta>     Proyecto para cargar umbrales de aidev.config.json
  --config <ruta>      Ruta a aidev.config.json
  --warn-pct <n>       Umbral de advertencia en % (defecto: 80)
  --critical-pct <n>   Umbral critico en % (defecto: 90)
  --min-free-mb <n>    Minimo de RAM libre en MB antes de estado critico (defecto: 1200)
  --fail-on-critical   Devuelve codigo de salida 3 si el estado es 'critical'
  --json               Salida JSON estructurada
  --compact            Salida minima optimizada para agentes IA
  --help, -h           Muestra esta ayuda
`;

export function evaluateMemorySnapshot(
  totalBytes: number,
  freeBytes: number,
  thresholds: MemoryThresholds,
): { data: MemoryData; warnings: string[] } {
  const safeTotal = Math.max(1, totalBytes);
  const safeFree = Math.max(0, Math.min(freeBytes, safeTotal));
  const usedBytes = safeTotal - safeFree;
  const totalMb = Math.round(safeTotal / (1024 * 1024));
  const freeMb = Math.round(safeFree / (1024 * 1024));
  const usedMb = Math.round(usedBytes / (1024 * 1024));
  const usedPercent = Number(((usedBytes / safeTotal) * 100).toFixed(1));

  const warnings: string[] = [];
  let status: MemoryData["status"] = "ok";

  if (usedPercent >= thresholds.criticalPercent || freeMb < thresholds.minFreeMb) {
    status = "critical";
    if (usedPercent >= thresholds.criticalPercent) {
      warnings.push(`Uso de RAM (${usedPercent}%) >= umbral critico (${thresholds.criticalPercent}%).`);
    }
    if (freeMb < thresholds.minFreeMb) {
      warnings.push(`RAM libre (${freeMb} MB) < minimo recomendado (${thresholds.minFreeMb} MB).`);
    }
  } else if (usedPercent >= thresholds.warnPercent) {
    status = "warn";
    warnings.push(`Uso de RAM (${usedPercent}%) >= umbral de advertencia (${thresholds.warnPercent}%).`);
  }

  return {
    data: {
      status,
      totalBytes: safeTotal,
      freeBytes: safeFree,
      usedBytes,
      totalMb,
      freeMb,
      usedMb,
      totalGb: Number((safeTotal / 1024 ** 3).toFixed(2)),
      freeGb: Number((safeFree / 1024 ** 3).toFixed(2)),
      usedGb: Number((usedBytes / 1024 ** 3).toFixed(2)),
      usedPercent,
      thresholds,
    },
    warnings,
  };
}

export async function runMemory(parsed: ParsedArgs): Promise<CommandResult<MemoryData>> {
  const loaded = loadProjectConfig(parsed.global.project, parsed.global.config);
  const warnRaw = getStringFlag(parsed, "warn-pct");
  const critRaw = getStringFlag(parsed, "critical-pct");
  const minFreeRaw = getStringFlag(parsed, "min-free-mb");
  const failOnCritical = getBoolFlag(parsed, "fail-on-critical");

  const thresholds: MemoryThresholds = {
    warnPercent: warnRaw ? parsePositiveInt(warnRaw, "warn-pct", 10, 99) : loaded.config.memoryThresholds.warnPercent,
    criticalPercent: critRaw
      ? parsePositiveInt(critRaw, "critical-pct", 15, 100)
      : loaded.config.memoryThresholds.criticalPercent,
    minFreeMb: minFreeRaw
      ? parsePositiveInt(minFreeRaw, "min-free-mb", 64, 131_072)
      : loaded.config.memoryThresholds.minFreeMb,
  };

  const { data, warnings } = evaluateMemorySnapshot(os.totalmem(), os.freemem(), thresholds);
  const blocked = failOnCritical && data.status === "critical";

  return {
    command: "memory",
    ok: !blocked,
    exitCode: blocked ? EXIT_CODE.SECURITY_OR_RESOURCE_BLOCK : EXIT_CODE.OK,
    projectRoot: loaded.projectRoot,
    warnings,
    data,
    formatCompactJson: () => ({
      status: data.status,
      usedGb: data.usedGb,
      freeGb: data.freeGb,
      totalGb: data.totalGb,
      usedPct: data.usedPercent,
      freeMb: data.freeMb,
    }),
    formatHuman: (compact) => {
      if (compact) {
        const warnSuffix = warnings.length > 0 ? ` | ${warnings.join(" ")}` : "";
        return `MEM status=${data.status} used=${data.usedGb}/${data.totalGb}GB (${data.usedPercent}%) free=${data.freeGb}GB (${data.freeMb}MB)${warnSuffix}`;
      }
      const lines = [
        `Memoria RAM — estado: ${data.status.toUpperCase()}`,
        `  Total:      ${data.totalGb} GB (${data.totalMb} MB)`,
        `  Utilizada:  ${data.usedGb} GB (${data.usedMb} MB) — ${data.usedPercent}%`,
        `  Disponible: ${data.freeGb} GB (${data.freeMb} MB)`,
        `  Umbrales:   warn>=${data.thresholds.warnPercent}%, critical>=${data.thresholds.criticalPercent}%, minFree>=${data.thresholds.minFreeMb} MB`,
      ];
      return lines.join("\n");
    },
  };
}
