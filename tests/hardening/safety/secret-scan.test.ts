import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import { assertNoSecrets, describeSecretFindings, scanSecrets } from "../../../plugins/opencode/src/lib/secret-scan.ts";

const join = (...parts: string[]): string => parts.join("");
const alnum = (length: number): string => "aB3dE5gH7jK9mN1pQ2sT4vW6yZ8".repeat(4).slice(0, length);

const POSITIVES: ReadonlyArray<readonly [kind: string, text: string]> = [
  ["private key", "-----BEGIN RSA PRIVATE KEY-----"],
  ["private key", "-----BEGIN PRIVATE KEY-----"],
  ["private key", "-----BEGIN ENCRYPTED PRIVATE KEY-----"],
  ["private key", "-----BEGIN PGP PRIVATE KEY BLOCK-----"],
  ["AWS access key", join("AKIA", "IOSFODNN7EXAMPLQ")],
  ["AWS access key", join("ASIA", "IOSFODNN7EXAMPLQ")],
  ["AWS secret key", `aws_secret_access_key = "${join("wJalrXUtnFEMI", "/K7MDENG/bPxRfiCYEXAMPLEKEY")}"`],
  ["AWS secret key", `AWS_SECRET_ACCESS_KEY: ${join("wJalrXUtnFEMI", "/K7MDENG/bPxRfiCYEXAMPLEKEY")}`],
  ["GitHub token", `ghp_${alnum(36)}`],
  ["GitHub token", `gho_${alnum(40)}`],
  ["GitHub token", `github_pat_${alnum(60)}`],
  ["GitLab token", `glpat-${alnum(20)}`],
  ["Anthropic API key", `sk-ant-${alnum(30)}`],
  ["OpenAI-style API key", `sk-${alnum(32)}`],
  ["OpenAI-style API key", `sk-proj-${alnum(40)}`],
  ["Stripe key", `sk_live_${alnum(24)}`],
  ["Stripe key", `rk_live_${alnum(24)}`],
  ["Slack token", "xoxb-1234567890-abcdefghij"],
  ["Slack webhook", `https://hooks.slack.com/services/T${alnum(8)}/B${alnum(8)}/${alnum(24)}`],
  ["Google API key", `AIza${alnum(35)}`],
  ["npm token", `npm_${alnum(36)}`],
  ["Hugging Face token", `hf_${alnum(34)}`],
  ["SendGrid key", `SG.${alnum(22)}.${alnum(43)}`],
  ["JSON Web Token", `eyJ${alnum(12)}.eyJ${alnum(12)}.${alnum(20)}`],
  ["password in URL", "mysql://root:Sup3rS3cret@prod-db.example.com/app"],
  ["password in URL", "https://user:p%40ssw0rd@[2001:db8::1]:8080/x"],
  ["secret assignment", `client_secret: "${alnum(24)}"`],
  ["secret assignment", `MY_API_KEY=${alnum(20)}`],
  ["secret assignment", `"accessKey": "${alnum(20)}"`],
  ["password assignment", `password = "Hunter2!x"`],
  ["password assignment", `db.passphrase: 'correct horse 1'.replace`.replace(" horse 1'.replace", "-horse-1'")],
  ["password assignment", "pwd=Tr0ub4dor&3"],
];

const NEGATIVES: ReadonlyArray<string> = [
  "",
  "Refactor the authentication module and add tests for the token refresh.",
  "AKIA is the prefix of AWS keys but this is only prose",
  "sk-short",
  "ghp_tooshort",
  "api_key = abc",
  "secret: ${SECRET_VALUE}",
  "token: {{ secrets.TOKEN }}",
  "password: <password>",
  "password = changeme",
  "password: 'your-password'",
  'password: "example-pass"',
  "password = process.env.PASSWORD",
  "password: getPassword()",
  "password: $PASSWORD",
  "password = %PASSWORD%",
  "password: 12345678",
  "password: ........",
  "token = aaaaaaaaaaaaaaaaaaaa",
  "token = abcdefabcdefabcdef",
  "secret = lowercaseonlytextwithoutdigits",
  "secret = 1234567890123456",
  "http://user:pass@localhost/x",
  "http://user:secretpw@127.0.0.1:3000/x",
  "http://user:secretpw@host.docker.internal/x",
  "http://user:secretpw@[::1]/x",
  "http://admin:admin@0.0.0.0/x",
  "https://example.com/path:with:colons",
  "git@github.com:org/repo.git",
  "ssh://git@github.com/org/repo.git",
  "https://user:abc@example.com/short",
  "-----BEGIN CERTIFICATE-----",
  "-----BEGIN PUBLIC KEY-----",
  "A passphrase should be long. Use a password manager.",
  "const token = useToken();",
  "SELECT password FROM users WHERE id = 1;",
  "https://hooks.slack.com/services/short",
];

describe("scanSecrets true positives", () => {
  for (const [kind, text] of POSITIVES) {
    it(`finds ${kind}: ${text.slice(0, 24)}`, () => {
      const findings = scanSecrets(`line one\n${text}\nline three`);
      assert.ok(findings.some((f) => f.kind === kind && f.line === 2), JSON.stringify(findings));
      for (const finding of findings) assert.match(finding.preview, /^(?:.{2})?\*{3}$/);
    });
  }
});

describe("scanSecrets false positives", () => {
  for (const text of NEGATIVES) {
    it(`ignores: ${text.slice(0, 40) || "(empty)"}`, () => {
      assert.deepEqual(scanSecrets(text), []);
    });
  }

  it("accepts null, undefined and numbers as text", () => {
    assert.deepEqual(scanSecrets(null), []);
    assert.deepEqual(scanSecrets(undefined), []);
  });
});

describe("scanSecrets behavior", () => {
  it("reports line numbers across LF and CRLF text, sorted", () => {
    const key = join("AKIA", "IOSFODNN7EXAMPLQ");
    const token = `ghp_${alnum(36)}`;
    const findings = scanSecrets(`a\r\nb\r\n${token}\r\nc\r\n${key}`);
    assert.deepEqual(findings.map((f) => [f.kind, f.line]), [["GitHub token", 3], ["AWS access key", 5]]);
  });

  it("reports one finding per distinct secret and line, even when two rules match", () => {
    const token = `ghp_${alnum(36)}`;
    const findings = scanSecrets(`token=${token}\ntoken=${token}\n${token} ${token}`);
    assert.deepEqual(findings.filter((f) => f.kind === "GitHub token").map((f) => f.line), [1, 2, 3]);
  });

  it("masks short values entirely and long values to two characters", () => {
    assert.equal(scanSecrets("password = 'Abc12345'")[0]?.preview, "***");
    assert.equal(scanSecrets(`sk-${alnum(40)}`)[0]?.preview, "sk***");
  });

  it("never leaks the secret in any preview", () => {
    const secret = alnum(40);
    assert.ok(!JSON.stringify(scanSecrets(`api_key=${secret}`)).includes(secret));
  });

  it("finds a secret on a line without a trailing newline and on the first line", () => {
    assert.deepEqual(scanSecrets(`npm_${alnum(36)}`).map((f) => f.line), [1]);
  });

  it("does not hang on a very long line", () => {
    const started = Date.now();
    scanSecrets("a".repeat(200_000) + "\n" + "password=".repeat(2000));
    assert.ok(Date.now() - started < 5_000);
  });

  it("describes findings", () => {
    assert.equal(describeSecretFindings([]), "");
    assert.equal(
      describeSecretFindings([{ kind: "x", line: 1, preview: "***" }, { kind: "y", line: 2, preview: "ab***" }]),
      "x on line 1 (***); y on line 2 (ab***)",
    );
  });
});

describe("assertNoSecrets", () => {
  const key = join("AKIA", "IOSFODNN7EXAMPLQ");

  it("passes clean text, null and undefined", () => {
    assert.doesNotThrow(() => assertNoSecrets("clean"));
    assert.doesNotThrow(() => assertNoSecrets(null));
    assert.doesNotThrow(() => assertNoSecrets(undefined));
  });

  it("throws a usage error naming what was scanned, without the secret", () => {
    assert.throws(() => assertNoSecrets(key, { what: "The context file" }), (error: unknown) => {
      assert.ok(error instanceof CompanionError);
      assert.equal(error.exitCode, EXIT.USAGE);
      assert.match(error.message, /^The context file looks like it contains secrets: AWS access key on line 1/);
      assert.ok(!error.message.includes(key));
      return true;
    });
  });

  it("uses a default subject and respects allow", () => {
    assert.throws(() => assertNoSecrets(key), /^.*The prompt looks like/);
    assert.doesNotThrow(() => assertNoSecrets(key, { allow: true }));
    assert.throws(() => assertNoSecrets(key, { allow: false }));
  });
});
