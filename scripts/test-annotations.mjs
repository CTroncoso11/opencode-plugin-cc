// @ts-check
// Turns the failed tests of a node --test TAP log into GitHub Actions error
// annotations, so a failed CI run names each failing test without its log.

import { readFileSync } from "node:fs";

const [logFile] = process.argv.slice(2);
if (!logFile) {
  console.error("usage: node scripts/test-annotations.mjs <tap log>");
  process.exit(3);
}

/** @param {string} text */
const escapeData = (text) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

const lines = readFileSync(logFile, "utf8").split(/\r?\n/);
let count = 0;
for (const [index, line] of lines.entries()) {
  const failed = /^\s*not ok \d+ - (.*)$/.exec(line);
  if (!failed) continue;
  const block = [];
  for (const next of lines.slice(index + 1)) {
    if (/^\s*(ok|not ok) \d+ - /.test(next)) break;
    block.push(next);
  }
  if (block.some((entry) => /failureType: '(subtestsFailed|cancelledByParent)'/.test(entry))) continue;
  const location = block.map((entry) => /location: '(.*):(\d+):\d+'/.exec(entry)).find(Boolean);
  const detail = block
    .filter((entry) => !/^\s*(---|\.\.\.|duration_ms|type|location|failureType|code|stack|operator|generatedMessage|name):?/.test(entry.trim()))
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, 12)
    .join("\n");
  const file = location?.[1] ? location[1].replace(/^.*?[\\/](tests[\\/])/, "$1").replaceAll("\\", "/") : "";
  const position = file && location?.[2] ? `file=${file},line=${location[2]},` : "";
  console.log(`::error ${position}title=${escapeData(failed[1] ?? "").replaceAll(",", "%2C").replaceAll(":", "%3A")}::${escapeData(detail)}`);
  count += 1;
}
console.log(`${count} failed test(s) annotated.`);
