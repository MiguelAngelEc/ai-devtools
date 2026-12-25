import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import {
  isSensitivePath,
  redactSecrets,
  resolveSafeProjectPath,
  sanitizeExternalText,
} from "../src/core/security.ts";
import { EXIT_CODE, SecurityGuardError } from "../src/core/types.ts";
import { createTempDir, gitIn, initSyntheticRepo, removeTempDir, writeTextFile } from "./helpers/tempEnv.ts";

describe("security: secret redaction, sensitive paths, and symlink boundaries", () => {
  const baseTemp = createTempDir("aidev-sec-");
  const projectDir = path.join(baseTemp, "project");
  const outsideDir = path.join(baseTemp, "outside");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  after(() => removeTempDir(baseTemp));

  it("redacts every synthetic secret pattern without leaking values", () => {
    const fakeSecrets = [
      "superSecretDbPass999",
      "sk_live_FAKE_KEY_1234567890abcdef",
      "sk-proj-FAKE_OPENAI_9876543210abcdef",
      "ghp_FAKEGITHUBTOKEN1234567890ABCDEF",
      "AIzaSyFAKE_GOOGLE_KEY_12345678901234",
      "AKIAIOSFODNN7EXAMPLE",
      "BearerFakeTokenValue1234567890",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.FakeSignature1234567890",
      "FAKE_HEX_ENCRYPTION_KEY_0123456789abcdef0123456789abcdef",
      "MIIFAKEPRIVATEKEYCONTENTLINES12345",
    ];

    const sample = [
      `DATABASE_URL=postgresql://admin:${fakeSecrets[0]}@db.example.invalid:5432/erp`,
      `CLERK_SECRET_KEY=${fakeSecrets[1]}`,
      `OPENAI_API_KEY=${fakeSecrets[2]}`,
      `GH=${fakeSecrets[3]}`,
      `GOOGLE=${fakeSecrets[4]}`,
      `AWS=${fakeSecrets[5]}`,
      `Authorization: Bearer ${fakeSecrets[6]}`,
      `token=${fakeSecrets[7]}`,
      `CERTIFICATE_ENCRYPTION_KEY=${fakeSecrets[8]}`,
      `-----BEGIN PRIVATE KEY-----\n${fakeSecrets[9]}\n-----END PRIVATE KEY-----`,
    ].join("\n");

    const { text, redactionsCount } = redactSecrets(sample);

    assert.ok(redactionsCount >= 9, `Expected >=9 redactions, got ${redactionsCount}`);
    for (const secret of fakeSecrets) {
      assert.equal(text.includes(secret), false, `Secret leaked in output: ${secret}`);
    }
  });

  it("identifies sensitive files while allowing safe env templates", () => {
    const mustBlock = [
      ".env",
      "backend/.env",
      "backend/.env.local",
      "backend/.env.production",
      "certs/firma.p12",
      "certs/firma.pfx",
      "keys/server.pem",
      "keys/private.key",
      "security/truststore.jks",
      "certificates/anything.txt",
      "e2e/.auth/session.json",
      "config.json.backup.2026",
      "data/invoices.db",
    ];
    for (const p of mustBlock) {
      assert.equal(isSensitivePath(p), true, `Expected sensitive path to be blocked: ${p}`);
    }

    const mustAllow = [
      ".env.example",
      "backend/.env.example",
      "frontend/.env.sample",
      "src/services/authService.ts",
      "README.md",
    ];
    for (const p of mustAllow) {
      assert.equal(isSensitivePath(p), false, `Expected safe path to be allowed: ${p}`);
    }
  });

  it("blocks parent directory traversal and sensitive files", () => {
    writeTextFile(outsideDir, "secret.txt", "outside");
    writeTextFile(projectDir, ".env", "DATABASE_URL=postgresql://u:p@host/db");
    writeTextFile(projectDir, "src/index.ts", "export const ok = true;\n");

    assert.throws(
      () => resolveSafeProjectPath(projectDir, "../outside/secret.txt", { mustExist: true }),
      SecurityGuardError,
    );
    assert.throws(
      () => resolveSafeProjectPath(projectDir, ".env", { mustExist: true }),
      SecurityGuardError,
    );

    const safe = resolveSafeProjectPath(projectDir, "src/index.ts", { mustExist: true });
    assert.ok(safe.endsWith(path.join("src", "index.ts")));
  });

  it("H7 regression: redacts Bearer tokens regardless of casing without falsely redacting legitimate prose", () => {
    const fakeTokens = [
      "OpaqueLowerToken1234567890",
      "OpaqueUpperToken1234567890",
      "OpaqueMixedToken1234567890",
    ];
    const input = [
      `header1: bearer ${fakeTokens[0]}`,
      `header2: BEARER ${fakeTokens[1]}`,
      `header3: BeArEr ${fakeTokens[2]}`,
      "Nota técnica en español: autenticación básica y configuración de validación del SRI.",
      "Basic authentication flow and bearer concept description.",
    ].join("\n");

    const { text, redactionsCount } = redactSecrets(input);
    assert.ok(redactionsCount >= 3, `Expected >=3 Bearer redactions, got ${redactionsCount}`);
    for (const tok of fakeTokens) {
      assert.equal(text.includes(tok), false, `Case-variant Bearer token leaked: ${tok}`);
    }
    // Legitimate prose must be preserved untouched.
    assert.ok(text.includes("autenticación básica y configuración de validación del SRI."));
    assert.ok(text.includes("Basic authentication flow"));
  });

  it("sanitizeExternalText strips ANSI/control chars and redacts secrets BEFORE truncating", () => {
    const secret = "sk_live_BOUNDARY_SECRET_1234567890";
    const raw = `\x1b[31m${"X".repeat(45)} ${secret}\x00\x07\x1b[0m`;
    const res = sanitizeExternalText(raw, { maxChars: 55, singleLine: true });

    assert.equal(res.truncated, true);
    assert.equal(res.redactionsCount, 1);
    assert.equal(res.text.includes("BOUNDARY_SECRET"), false, "Secret crossing truncation boundary leaked!");
    assert.equal(res.text.includes("\x1b["), false);
    assert.equal(res.text.includes("\x00"), false);
    assert.ok(res.text.length <= 55);
  });

  it("blocks symlinks escaping the project root when symlink creation is permitted", () => {
    const outsideFile = writeTextFile(outsideDir, "outside-target.txt", "secret outside data");
    const linkPath = path.join(projectDir, "escape-link.txt");
    let created = false;
    try {
      fs.symlinkSync(outsideFile, linkPath);
      created = true;
    } catch {
      // On Windows without Developer Mode / admin rights, file symlinks may return EPERM.
      // Try directory junction which works unprivileged on Windows.
      const dirLink = path.join(projectDir, "escape-dir");
      try {
        fs.symlinkSync(outsideDir, dirLink, "junction");
        assert.throws(
          () => resolveSafeProjectPath(projectDir, "escape-dir/outside-target.txt", { mustExist: true }),
          SecurityGuardError,
        );
        created = true;
      } catch {
        created = false;
      }
    }
      if (created && fs.existsSync(linkPath)) {
      assert.throws(
        () => resolveSafeProjectPath(projectDir, "escape-link.txt", { mustExist: true }),
        SecurityGuardError,
      );
    }
  });

  it("H20 regression: redacts known secret formats after underscores and common separators across filenames, paths, Unicode, and truncation boundaries without false positives", () => {
    const fakeMarkers = {
      stripe: "sk_live_FAKE_H20_STRIPE_1234567890",
      openai: "sk-proj-FAKE_H20_OPENAI_1234567890",
      github: "ghp_FAKEH20GITHUBTOKEN1234567890ABCDEF",
      google: "AIzaSyFAKE_H20_GOOGLE_12345678901234",
      slack: "xoxb-1234567890-FAKEH20SLACK",
      aws: "AKIAIOSFODNN7EXAMPLE",
      jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJoMjAifQ.FakeH20Signature1234567890",
      bearer: "FakeH20BearerValue1234567890",
      authBasic: "FakeH20BasicCreds1234567890",
      dbPass: "FakeH20DbPass999",
    };

    const positiveInputs = [
      // Start of text
      `${fakeMarkers.stripe}`,
      `${fakeMarkers.jwt}`,
      // Underscore in filenames & nested Unicode paths
      `nota_${fakeMarkers.stripe}.ts`,
      `src/módulo crédito/dump_${fakeMarkers.github}.log`,
      `logs/aws_${fakeMarkers.aws}_prod.txt`,
      `logs/slack_${fakeMarkers.slack}_v2.log`,
      `docs/guía_${fakeMarkers.google}_ñ.md`,
      `cache/token_${fakeMarkers.jwt}_backup.json`,
      `config/key_${fakeMarkers.openai}.txt`,
      // Underscore before URL credentials, Authorization, and Bearer
      `backup_postgresql://admin:${fakeMarkers.dbPass}@db.example.invalid:5432/erp`,
      `http_Authorization: Basic ${fakeMarkers.authBasic}`,
      `crédito_bearer ${fakeMarkers.bearer}`,
      // Common separators: -, /, \, ., :, =, (, [, quotes, space
      `prefix-${fakeMarkers.stripe}`,
      `dir/${fakeMarkers.github}`,
      `dir\\${fakeMarkers.aws}.cfg`,
      `v1.${fakeMarkers.google}`,
      `key:${fakeMarkers.openai}`,
      `val=${fakeMarkers.jwt}`,
      `(${fakeMarkers.stripe})`,
      `[${fakeMarkers.slack}]`,
      `"${fakeMarkers.aws}"`,
      `'${fakeMarkers.github}'`,
    ];

    for (const sample of positiveInputs) {
      const res = redactSecrets(sample);
      assert.ok(res.redactionsCount >= 1, `Expected redaction for sample: ${sample}`);
      for (const marker of Object.values(fakeMarkers)) {
        assert.equal(res.text.includes(marker), false, `Marker leaked in: ${res.text}`);
      }
      assert.ok(res.text.includes("[REDACTED"), `Expected [REDACTED placeholder in: ${res.text}`);
    }

    // Truncation boundary with underscore-prefixed secret + Unicode preserved
    const boundaryInput = `facturación_ñ_${"A".repeat(30)}_${fakeMarkers.stripe}_final`;
    const boundaryRes = sanitizeExternalText(boundaryInput, { maxChars: 52, singleLine: true });
    assert.equal(boundaryRes.truncated, true);
    assert.equal(boundaryRes.redactionsCount, 1);
    assert.equal(boundaryRes.text.includes("FAKE_H20_STRIPE"), false);
    assert.ok(boundaryRes.text.startsWith("facturación_ñ_"));
    assert.ok(boundaryRes.text.length <= 52);

    // Negative controls: legitimate code identifiers and prose must NOT be redacted
    const negativeInputs = [
      "src/services/task-manager-configuration-service.ts",
      "src/drivers/disk-controller-1234567890123456.ts",
      "src/handlers/ask-question-handler-implementation.ts",
      "nonbearer LongLegitimateIdentifier1234567890",
      "customhttps://docs.example.invalid/reference",
      "nota_AKIA1234567890ABCDEF12345_too_long_not_aws_key.ts",
      "Nota técnica en español: autenticación básica y configuración de validación del SRI.",
      "export const state_machine_v2 = { status: 'ok', module: 'crédito' };",
    ];
    for (const safe of negativeInputs) {
      const res = redactSecrets(safe);
      assert.equal(res.redactionsCount, 0, `False positive redaction on legitimate text: ${safe} -> ${res.text}`);
      assert.equal(res.text, safe);
    }
  });

  it("H20 integration: redacts underscore-prefixed synthetic secrets in git summary filenames/commits, JSONL reports, and stderr errors", async () => {
    const h20Dir = path.join(baseTemp, "h20-integration");
    fs.mkdirSync(h20Dir, { recursive: true });
    initSyntheticRepo(h20Dir);

    const fileTok = "sk_live_H20_FILE_UNDERSCORE_123456";
    const commitTok = "ghp_H20COMMITUNDERSCORE1234567890AB";
    const jsonlTok = "FakeH20JsonlBearer1234567890";
    const errTok = "AKIAIOSFODNN7EXAMPLE";

    writeTextFile(h20Dir, `src/nota_${fileTok}.ts`, "export const ok = true;\n");
    gitIn(h20Dir, ["add", "."]);
    gitIn(h20Dir, ["commit", "-m", `fix: ajuste_${commitTok} en crédito`]);
    writeTextFile(h20Dir, `src/nota_${fileTok}.ts`, "export const ok = false;\n");

    const repDir = path.join(h20Dir, "reports");
    writeTextFile(
      h20Dir,
      "reports/run.jsonl",
      JSON.stringify({
        suite: `suite_${fileTok}`,
        status: "no_ejecutada",
        reason: `fallo_bearer ${jsonlTok} en validación ñ`,
      }) + "\n",
    );

    // 1) git summary (--compact & --json)
    for (const flags of [["--compact"], ["--json"], ["--json", "--compact"]]) {
      const sumRes = await runCli(["git", "summary", "--project", h20Dir, ...flags]);
      assert.equal(sumRes.exitCode, EXIT_CODE.OK);
      assert.equal(sumRes.stdout.includes(fileTok), false, `Filename token leaked in git summary ${flags.join(" ")}`);
      assert.equal(sumRes.stdout.includes(commitTok), false, `Commit token leaked in git summary ${flags.join(" ")}`);
      assert.equal(sumRes.stderr.includes(fileTok), false);
    }

    // 2) reports summary (JSONL suite & reason)
    for (const flags of [["--compact"], ["--json"], ["--json", "--compact"]]) {
      const repRes = await runCli(["reports", "summary", "--project", h20Dir, "--dir", path.relative(h20Dir, repDir), ...flags]);
      assert.equal(repRes.exitCode, EXIT_CODE.OK);
      assert.equal(repRes.stdout.includes(fileTok), false, `JSONL suite token leaked in ${flags.join(" ")}`);
      assert.equal(repRes.stdout.includes(jsonlTok), false, `JSONL reason bearer leaked in ${flags.join(" ")}`);
    }

    // 3) CLI stderr error (human & JSON)
    for (const flags of [[], ["--json"], ["--json", "--compact"]]) {
      const errRes = await runCli(["git", "diff", "--max-bytes", `bad_${errTok}_limit`, ...flags]);
      assert.equal(errRes.exitCode, EXIT_CODE.USAGE_OR_CONFIG_ERROR);
      assert.equal(errRes.stdout, "");
      assert.equal(errRes.stderr.includes(errTok), false, `Error token leaked in stderr (${flags.join(" ")})`);
      assert.ok(errRes.stderr.includes("[REDACTED_TOKEN]"));
      if (flags.includes("--json")) {
        const parsed = JSON.parse(errRes.stderr) as { ok: boolean };
        assert.equal(parsed.ok, false);
      }
    }
  });
});
