import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { classifyModule, loadProjectConfig, validateConfigObject } from "../src/core/config.ts";
import { ConfigValidationError } from "../src/core/types.ts";
import { createTempDir, removeTempDir, writeTextFile } from "./helpers/tempEnv.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("config: declarative aidev.config.json validation", () => {
  const tempDir = createTempDir("aidev-cfg-");
  after(() => removeTempDir(tempDir));

  it("validates all three bundled example configs cleanly", () => {
    const examples = [
      "examples/generic-ts.aidev.config.json",
      "examples/open-factura.aidev.config.json",
      "examples/nexus-sdk.aidev.config.json",
    ];
    for (const rel of examples) {
      const full = path.join(REPO_ROOT, rel);
      const raw = JSON.parse(fs.readFileSync(full, "utf8")) as unknown;
      const cfg = validateConfigObject(raw, "fallback");
      assert.ok(cfg.projectName.length > 0);
      assert.ok(cfg.limits.maxItems >= 1);
      assert.ok(cfg.memoryThresholds.warnPercent <= cfg.memoryThresholds.criticalPercent);
    }
  });

  it("rejects executable or arbitrary command fields even when nested", () => {
    const forbiddenConfigs = [
      { projectName: "x", scripts: { check: "rm -rf /" } },
      { projectName: "x", command: "echo hi" },
      { projectName: "x", hooks: { pre: "node evil.js" } },
      { projectName: "x", limits: { maxItems: 10, run: "whoami" } },
    ];
    for (const bad of forbiddenConfigs) {
      assert.throws(() => validateConfigObject(bad, "x"), ConfigValidationError);
    }
  });

  it("rejects unknown top-level keys and inverted memory thresholds", () => {
    assert.throws(() => validateConfigObject({ unknownField: 123 }, "x"), ConfigValidationError);
    assert.throws(
      () => validateConfigObject({ memoryThresholds: { warnPercent: 95, criticalPercent: 80 } }, "x"),
      ConfigValidationError,
    );
  });

  it("loads aidev.config.json from --project and classifies module groups", () => {
    writeTextFile(
      tempDir,
      "aidev.config.json",
      JSON.stringify({
        projectName: "demo-erp",
        moduleGroups: {
          accounting: ["backend/src/modules/accounting"],
          ui: ["frontend/src/components"],
        },
        limits: { maxItems: 12 },
      }),
    );

    const loaded = loadProjectConfig(tempDir);
    assert.equal(loaded.config.projectName, "demo-erp");
    assert.equal(loaded.config.limits.maxItems, 12);
    assert.equal(
      classifyModule("backend/src/modules/accounting/PostingEngine.ts", loaded.config.moduleGroups),
      "accounting",
    );
    assert.equal(
      classifyModule("frontend/src/components/InvoiceForm.tsx", loaded.config.moduleGroups),
      "ui",
    );
    assert.equal(classifyModule("README.md", loaded.config.moduleGroups), "(root)");
  });
});
