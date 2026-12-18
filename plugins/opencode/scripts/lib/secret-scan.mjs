// Finds text that looks like credentials before a prompt leaves the machine.

import { usageError } from "./errors.mjs";

/** @typedef {{ kind: string, line: number, preview: string }} SecretFinding */

const PLACEHOLDER = /^(?:x+|\*+|\.+|<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|your[\w-]*|changeme|example[\w-]*|dummy[\w-]*|placeholder|redacted|test|null|undefined|none)$/i;

const LOCAL_HOST = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|host\.docker\.internal)$/i;

const RULES = [
  { kind: "private key", pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g },
  { kind: "AWS access key", pattern: /\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/g },
  { kind: "AWS secret key", pattern: /aws_?secret_?access_?key["']?\s*[:=]\s*["']?([A-Za-z0-9/+]{40})\b/gi, group: 1 },
  { kind: "GitHub token", pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g },
  { kind: "GitLab token", pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { kind: "Anthropic API key", pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { kind: "OpenAI-style API key", pattern: /\bsk-(?!ant-)(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/g },
  { kind: "Stripe key", pattern: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}\b/g },
  { kind: "Slack token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g },
  { kind: "Slack webhook", pattern: /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]{20,}/g },
  { kind: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { kind: "Hugging Face token", pattern: /\bhf_[A-Za-z0-9]{34,}\b/g },
  { kind: "SendGrid key", pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g },
  { kind: "JSON Web Token", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  {
    kind: "password in URL",
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/([^\s:/@'"]+):([^\s@/'"]{4,})@(\[[^\]\s/]+\]|[^\s/'":]+)/gi,
    group: 2,
    accept: (value, match) => value !== match[1] && !LOCAL_HOST.test(match[3]),
  },
  {
    kind: "secret assignment",
    pattern: /\b[\w.-]*(?:api[_-]?key|secret|token|passw(?:or)?d|pwd|credentials?|auth[_-]?key|access[_-]?key)["']?\s*[:=]\s*["']?([A-Za-z0-9/+_=.~-]{16,})/gi,
    group: 1,
    accept: (value) => /[A-Za-z]/.test(value) && /\d/.test(value) && new Set(value).size >= 8,
  },
  {
    kind: "password assignment",
    pattern: /\b[\w.-]*(?:passw(?:or)?d|passphrase|pwd)["']?\s*[:=]\s*(?:"([^"\s]{8,})"|'([^'\s]{8,})'|([^\s"'`,;]{8,}))/gi,
    group: [1, 2, 3],
    accept: (value) => /[A-Za-z]/.test(value) && /[\d]|[^\w.]/.test(value) && !/[()]/.test(value) && !/^[$%]/.test(value),
  },
];

/**
 * A preview that never shows more than 2 characters, and none of a short value.
 * @param {string} value
 * @returns {string}
 */
function mask(value) {
  return value.length >= 16 ? `${value.slice(0, 2)}***` : "***";
}

/**
 * Find text that looks like credentials.
 * @param {string} text
 * @returns {SecretFinding[]} at most one finding per kind and line
 */
export function scanSecrets(text) {
  const source = String(text ?? "");
  const lineStarts = [0];
  for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const lineOf = (index) => {
    let line = 0;
    while (line + 1 < lineStarts.length && lineStarts[line + 1] <= index) line++;
    return line + 1;
  };
  const findings = [];
  const seen = new Set();
  for (const rule of RULES) {
    for (const match of source.matchAll(rule.pattern)) {
      const value = rule.group ? [rule.group].flat().map((group) => match[group]).find(Boolean) : match[0];
      if (!value || PLACEHOLDER.test(value) || (rule.accept && !rule.accept(value, match))) continue;
      const line = lineOf(match.index + match[0].indexOf(value));
      const key = `${line}:${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ kind: rule.kind, line, preview: mask(value) });
    }
  }
  return findings.sort((a, b) => a.line - b.line);
}

/**
 * @param {SecretFinding[]} findings
 * @returns {string}
 */
export function describeSecretFindings(findings) {
  return findings.map((f) => `${f.kind} on line ${f.line} (${f.preview})`).join("; ");
}

/**
 * Reject text that looks like it holds credentials, unless allowed.
 * @param {string} text
 * @param {{ allow?: boolean, what?: string }} [opts]
 */
export function assertNoSecrets(text, { allow = false, what = "The prompt" } = {}) {
  if (allow) return;
  const findings = scanSecrets(text);
  if (findings.length === 0) return;
  throw usageError(
    `${what} looks like it contains secrets: ${describeSecretFindings(findings)}. ` +
    "Nothing was sent to OpenCode. Remove them, or pass --allow-secrets if sending them is intended.",
  );
}
