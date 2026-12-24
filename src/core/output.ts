import { sanitizeExternalText } from "./security.ts";
import {
  AIDEV_VERSION,
  SCHEMA_VERSION,
  type CommandEnvelope,
  type CommandResult,
  type GlobalOptions,
  type TokenEstimate,
} from "./types.ts";

export function estimateApproxTokens(textOrBytes: string | number): TokenEstimate {
  const byteLength = typeof textOrBytes === "number" ? textOrBytes : Buffer.byteLength(textOrBytes, "utf8");
  return {
    approxTokens: Math.ceil(byteLength / 4),
    method: "utf8_bytes_div_4_approx",
    note: "Estimacion aproximada basada en bytes UTF-8 / 4; no es un conteo exacto de tokenizador.",
  };
}

export function truncateUtf8(input: string, maxBytes: number): { text: string; truncated: boolean; omittedBytes: number } {
  const totalBytes = Buffer.byteLength(input, "utf8");
  if (totalBytes <= maxBytes) {
    return { text: input, truncated: false, omittedBytes: 0 };
  }
  const buf = Buffer.from(input, "utf8").subarray(0, maxBytes);
  // Slice cleanly on UTF-8 boundary and line boundary when possible.
  let text = buf.toString("utf8");
  const lastNewline = text.lastIndexOf("\n");
  if (lastNewline > maxBytes * 0.5) {
    text = text.slice(0, lastNewline);
  }
  const keptBytes = Buffer.byteLength(text, "utf8");
  return {
    text,
    truncated: true,
    omittedBytes: Math.max(0, totalBytes - keptBytes),
  };
}

export function renderCommandOutput<TData>(
  result: CommandResult<TData>,
  global: GlobalOptions,
  durationMs: number,
): { stdout: string; stderr: string } {
  const safeWarnings = result.warnings.map((w) => sanitizeExternalText(w, { maxChars: 300, singleLine: true }).text);

  if (global.json) {
    if (global.compact) {
      const compactPayload = {
        cmd: result.command,
        ok: result.ok,
        code: result.exitCode,
        ...(result.truncated ? { truncated: true } : {}),
        ...(safeWarnings.length > 0 ? { warnings: safeWarnings } : {}),
        data: result.formatCompactJson ? result.formatCompactJson() : result.data,
      };
      return { stdout: `${JSON.stringify(compactPayload)}\n`, stderr: "" };
    }

    const baseEnvelope: CommandEnvelope<TData> = {
      schemaVersion: SCHEMA_VERSION,
      tool: "aidev",
      version: AIDEV_VERSION,
      command: result.command,
      readOnly: true,
      ok: result.ok,
      exitCode: result.exitCode,
      ...(result.projectRoot ? { projectRoot: result.projectRoot } : {}),
      warnings: safeWarnings,
      data: result.data,
      meta: {
        durationMs,
        ...(result.truncated !== undefined ? { truncated: result.truncated } : {}),
      },
    };
    const serialized = JSON.stringify(baseEnvelope, null, 2);
    const outputBytes = Buffer.byteLength(serialized, "utf8");
    baseEnvelope.meta.outputBytes = outputBytes;
    baseEnvelope.meta.tokenEstimate = estimateApproxTokens(outputBytes);
    return { stdout: `${JSON.stringify(baseEnvelope, null, 2)}\n`, stderr: "" };
  }

  let human = result.formatHuman(global.compact).trimEnd();
  if (global.maxBytes && Buffer.byteLength(human, "utf8") > global.maxBytes) {
    const cut = truncateUtf8(human, global.maxBytes);
    human = `${cut.text}\n...[truncado: ${cut.omittedBytes} bytes omitidos por --max-bytes]`;
  }

  const stderrLines =
    safeWarnings.length > 0 && !global.compact
      ? safeWarnings.map((w) => `[warn] ${w}`).join("\n") + "\n"
      : "";

  return { stdout: `${human}\n`, stderr: stderrLines };
}

export function renderErrorOutput(
  command: string,
  code: string,
  message: string,
  exitCode: number,
  global: GlobalOptions,
): { stdout: string; stderr: string } {
  const safeMessage = sanitizeExternalText(message, { maxChars: 500, singleLine: false }).text;

  if (global.json) {
    const payload = global.compact
      ? { cmd: command, ok: false, code: exitCode, error: { code, message: safeMessage } }
      : {
          schemaVersion: SCHEMA_VERSION,
          tool: "aidev",
          version: AIDEV_VERSION,
          command,
          readOnly: true,
          ok: false,
          exitCode,
          error: { code, message: safeMessage },
        };
    // Structured error goes to stderr so stdout never emits malformed/mixed data on failure.
    const serialized = global.compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2);
    return { stdout: "", stderr: `${serialized}\n` };
  }
  return { stdout: "", stderr: `aidev [${code}]: ${safeMessage}\n` };
}
