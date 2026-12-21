import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PolicyError } from "../src/errors.js";
import {
  assertPathAllowed,
  assertRepositoryAllowed,
  isPathAllowed,
  isRepositoryAllowed,
  normalizeRepositoryPath,
  redactSecrets,
  REDACTED,
} from "../src/security.js";

describe("repository and path policy", () => {
  it("denies repositories and paths by default", () => {
    assert.equal(isRepositoryAllowed("octo/project"), false);
    assert.equal(isRepositoryAllowed("octo/project", {}), false);
    assert.equal(isRepositoryAllowed("octo/project", []), false);
    assert.equal(isPathAllowed("src/index.ts"), false);
    assert.equal(isPathAllowed("src/index.ts", {}), false);
    assert.equal(isPathAllowed("src/index.ts", []), false);
    assert.throws(() => assertRepositoryAllowed("octo/project", []), PolicyError);
    assert.throws(() => assertPathAllowed("src/index.ts", []), PolicyError);
  });

  it("allows only exact repositories and matching writable paths", () => {
    assert.equal(isRepositoryAllowed("octo/project", ["octo/project"]), true);
    assert.equal(isRepositoryAllowed("octo/other", ["octo/project"]), false);
    assert.equal(isPathAllowed("src/index.ts", ["src/"]), true);
    assert.equal(isPathAllowed("src/nested/index.ts", ["src/**"]), true);
    assert.equal(isPathAllowed("test/index.ts", ["src/"]), false);
    assert.equal(isPathAllowed("src/index.ts", ["test/"]), false);
    assert.equal(isPathAllowed("src/index.ts", ["src/*.ts"]), true);
    assert.equal(isPathAllowed("src/nested/index.ts", ["src/*.ts"]), false);
  });

  it("normalizes separators and benign dot segments", () => {
    assert.equal(normalizeRepositoryPath("src//feature/./index.ts"), "src/feature/index.ts");
    assert.equal(normalizeRepositoryPath("src\\feature\\index.ts"), "src/feature/index.ts");
    assert.equal(isPathAllowed("src\\feature\\index.ts", ["src/"]), true);
  });

  it("rejects traversal, absolute paths, and NUL bytes", () => {
    const attacks = [
      "../secret.txt",
      "src/../../secret.txt",
      "..\\secret.txt",
      "src\\..\\..\\secret.txt",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      "C:secret.txt",
      "~/credentials",
      "src/\0index.ts",
    ];
    for (const attack of attacks) {
      assert.equal(isPathAllowed(attack, ["**"]), false, attack);
      assert.throws(() => assertPathAllowed(attack, ["**"]), PolicyError);
    }
  });

  it("rejects sensitive paths even under an allow-all rule", () => {
    const sensitive = [
      ".git/config",
      "nested/.git/HEAD",
      ".env",
      ".env.production",
      ".envrc",
      "config/.ENV.local",
      "keys/id_rsa",
      "keys/id_ed25519",
      "keys/server.pem",
      "keys/server.key",
      "keys/server.p12",
      "keys/server.ppk",
      ".github/workflows/release.yml",
      ".github\\workflows\\deploy.yml",
      ".GITHUB/WORKFLOWS/release.yml",
    ];
    for (const path of sensitive) {
      assert.equal(isPathAllowed(path, ["**"]), false, path);
    }
    assert.equal(isPathAllowed(".github/actions/action.yml", [".github/"]), true);
  });
});

describe("secret redaction", () => {
  it("redacts every configured secret literally", () => {
    const input = "alpha=short configured.value+[1] omega=short";
    const output = redactSecrets(input, ["short", "configured.value+[1]"]);
    assert.equal(output, `alpha=${REDACTED} ${REDACTED} omega=${REDACTED}`);
    assert.equal(output.includes("configured.value+[1]"), false);
  });

  it("redacts common service token formats", () => {
    const tokens = [
      `ghp_${"a".repeat(36)}`,
      `github_pat_${"A1_".repeat(12)}`,
      `AKIA${"A".repeat(16)}`,
      `xoxb-${"1234567890-".repeat(3)}`,
      `sk-${"a".repeat(32)}`,
      `sk-ant-${"a".repeat(32)}`,
      `AIza${"a".repeat(35)}`,
      `sk_live_${"a".repeat(24)}`,
      `npm_${"a".repeat(36)}`,
      `pypi-${"a".repeat(36)}`,
      `glpat-${"a".repeat(20)}`,
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c",
    ];
    const output = redactSecrets(tokens.join("\n"));
    for (const token of tokens) {
      assert.equal(output.includes(token), false, token);
    }
    assert.equal(output.includes("ghp_"), false);
    assert.equal(output.includes("github_pat_"), false);
    assert.equal(output.includes("AKIA"), false);
    assert.equal(output.includes("sk_live_"), false);
  });

  it("redacts authorization headers and named credentials", () => {
    const output = redactSecrets([
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456",
      "Authorization: Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ==",
      "api_key=abcdEFGH1234",
      "client_secret: \"supersecretvalue\"",
      "password='anothersecret'",
    ].join("\n"));

    assert.doesNotMatch(output, /abcdefghijklmnopqrstuvwxyz123456/);
    assert.doesNotMatch(output, /QWxhZGRpbjpvcGVuIHNlc2FtZQ/);
    assert.doesNotMatch(output, /abcdEFGH1234/);
    assert.doesNotMatch(output, /supersecretvalue/);
    assert.doesNotMatch(output, /anothersecret/);
    assert.match(output, /Bearer \[REDACTED\]/);
    assert.match(output, /api_key=\[REDACTED\]/);
  });

  it("redacts complete PEM private keys", () => {
    const key = "-----BEGIN PRIVATE KEY-----\nabc123\nxyz789\n-----END PRIVATE KEY-----";
    const output = redactSecrets(`before\n${key}\nafter`);
    assert.equal(output, `before\n${REDACTED}\nafter`);
    assert.equal(redactSecrets(output), output);
  });
});
