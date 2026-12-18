// @ts-check
// Turns the failed tests of a node --test log (TAP, or the spec reporter that
// Node 23+ uses by default) into GitHub Actions error annotations, so a failed
// CI run names each failing test without its log.

import { readFileSync } from "node:fs";

/** @typedef {{ title: string, location: string, detail: string[] }} Failure */

const [logFile] = process.argv.slice(2);
if (!logFile) {
  console.error("usage: node scripts/test-annotations.mjs <test log>");
  process.exit(3);
}

/** @param {string} text */
const escapeData = (text) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
/** @param {string} text */
const escapeProperty = (text) => escapeData(text).replaceAll(",", "%2C").replaceAll(":", "%3A");

/** @param {string[]} lines @returns {Failure[]} */
function tapFailures(lines) {
  /** @type {Failure[]} */
  const failures = [];
  for (const [index, line] of lines.entries()) {
    const failed = /^\s*not ok \d+ - (.*)$/.exec(line);
    if (!failed) continue;
    const block = [];
    for (const next of lines.slice(index + 1)) {
      if (/^\s*(ok|not ok) \d+ - /.test(next)) break;
      block.push(next.trim());
    }
    if (block.some((entry) => /failureType: '(subtestsFailed|cancelledByParent)'/.test(entry))) continue;
    const location = block.map((entry) => /^location: '(.*)'$/.exec(entry)?.[1]).find(Boolean) ?? "";
    const detail = block.filter((entry) => entry && !/^(---|\.\.\.|duration_ms|type|location|failureType|code|stack|operator|generatedMessage|name):?/.test(entry));
    failures.push({ title: failed[1] ?? "", location, detail });
  }
  return failures;
}

/** @param {string[]} lines @returns {Failure[]} */
function specFailures(lines) {
  const start = lines.findIndex((line) => /^✖ failing tests:/.test(line));
  if (start < 0) return [];
  /** @type {Failure[]} */
  const failures = [];
  /** @type {Failure | undefined} */
  let current;
  for (const line of lines.slice(start + 1)) {
    const at = /^test at (.*)$/.exec(line);
    if (at) {
      current = { title: "", location: at[1] ?? "", detail: [] };
      failures.push(current);
    } else if (current && !current.title && /^✖ /.test(line)) {
      current.title = line.replace(/^✖ /, "").replace(/ \([\d.]+ms\)$/, "");
    } else if (current && line.trim()) {
      current.detail.push(line.trim());
    }
  }
  return failures;
}

const lines = readFileSync(logFile, "utf8").split(/\r?\n/);
const tap = tapFailures(lines);
const failures = tap.length > 0 ? tap : specFailures(lines);
for (const { title, location, detail } of failures) {
  const where = /^(.*):(\d+):\d+$/.exec(location);
  const file = where?.[1]?.replace(/^.*?[\\/]+(tests[\\/])/, "$1").replace(/[\\/]+/g, "/") ?? "";
  const position = file && where?.[2] ? `file=${file},line=${where[2]},` : "";
  console.log(`::error ${position}title=${escapeProperty(title)}::${escapeData(detail.slice(0, 12).join("\n"))}`);
}
console.log(`${failures.length} failed test(s) annotated.`);
