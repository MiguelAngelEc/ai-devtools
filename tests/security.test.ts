import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  isSensitivePath,
  redactSecrets,
  resolveSafeProjectPath,
} from "../src/core/security.ts";
import { SecurityGuardError } from "../src/core/types.ts";
import { createTempDir, removeTempDir, writeTextFile } from "./helpers/tempEnv.ts";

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
});
