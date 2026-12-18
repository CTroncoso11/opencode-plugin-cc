import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { processCommandLine } from "../../../plugins/opencode/src/lib/process.ts";
import {
  parseProcessRows, windowsCommandLine, windowsProcessRows, wmiDateMs, wshScriptPath, type QueryRunner,
} from "../../../plugins/opencode/src/lib/win-processes.ts";
import { cleanupTmpDir, createTmpDir } from "../../helpers.mjs";

const recording = (answers: Record<string, { status: number | null; stdout: string }>) => {
  const calls: string[] = [];
  const run: QueryRunner = (command) => {
    calls.push(command);
    return answers[command] ?? { status: 1, stdout: "" };
  };
  return { run, calls };
};

test("WMI datetimes become epoch milliseconds with their UTC offset", () => {
  assert.equal(wmiDateMs("20260301120000.500000+000"), Date.UTC(2026, 2, 1, 12, 0, 0, 500));
  assert.equal(wmiDateMs("20260301120000.000000-180"), Date.UTC(2026, 2, 1, 15, 0, 0));
  assert.ok(Number.isNaN(wmiDateMs("yesterday")));
});

test("process rows parse WMI datetimes and PowerShell ticks, and skip broken lines", () => {
  assert.deepEqual(parseProcessRows("4 0 20260301120000.000000+000\r\n10 4 638000000000000000\nbroken\n0 0 1\n"), [
    { pid: 4, parent: 0, created: Date.UTC(2026, 2, 1, 12) },
    { pid: 10, parent: 4, created: 638000000000000000 },
  ]);
});

test("the process table comes from cscript without starting PowerShell", () => {
  const { run, calls } = recording({ "cscript.exe": { status: 0, stdout: "8 4 20260301120000.000000+000" } });
  assert.deepEqual(windowsProcessRows(run, "C:/tmp/wmi.js"), [{ pid: 8, parent: 4, created: Date.UTC(2026, 2, 1, 12) }]);
  assert.deepEqual(calls, ["cscript.exe"]);
});

test("PowerShell is the fallback when cscript fails or its script cannot be written", () => {
  const blocked = recording({ "cscript.exe": { status: 1, stdout: "" }, "powershell.exe": { status: 0, stdout: "node.exe app.js\r\n" } });
  assert.equal(windowsCommandLine(42, blocked.run, "C:/tmp/wmi.js"), "node.exe app.js");
  assert.deepEqual(blocked.calls, ["cscript.exe", "powershell.exe"]);
  const noScript = recording({ "powershell.exe": { status: 0, stdout: "5 4 7" } });
  assert.deepEqual(windowsProcessRows(noScript.run, null), [{ pid: 5, parent: 4, created: 7 }]);
  assert.deepEqual(noScript.calls, ["powershell.exe"]);
  assert.deepEqual(windowsProcessRows(recording({}).run, null), []);
  assert.equal(windowsCommandLine(42, recording({}).run, null), null);
});

test("the WSH script is written once per content", (t) => {
  const dir = createTmpDir("opencode-wmi");
  t.after(() => cleanupTmpDir(dir));
  const first = wshScriptPath(dir);
  assert.ok(first);
  assert.equal(wshScriptPath(dir), first);
  assert.equal(wshScriptPath(`${dir}/missing/deeper`), null);
  fs.writeFileSync(first, "WScript.Echo('planted');");
  assert.equal(wshScriptPath(dir), first);
  assert.doesNotMatch(fs.readFileSync(first, "utf8"), /planted/);
});

test("on Windows the live table holds this process and its command line", { skip: process.platform !== "win32" }, () => {
  const rows = windowsProcessRows();
  const self = rows.find((row) => row.pid === process.pid);
  assert.equal(self?.parent, process.ppid);
  const runtime = path.basename(process.execPath, ".exe").toLowerCase();
  assert.ok((processCommandLine(process.pid) ?? "").toLowerCase().includes(runtime));
});
