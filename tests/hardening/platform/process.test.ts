import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { buildSpawnCommand, escapeCmdArgument, isProcessAlive, isScriptProcess, killProcessTree, mergeEnv, opencodeServiceCommand, processCommandLine, resolveExecutable, spawnDetached } from "../../../plugins/opencode/src/lib/process.ts";
import { runCommand, spawnOrphan } from "../../promise-api/process.ts";
import { availableRuntimes, eventually, FIXTURES, IS_WINDOWS, NO_COVERAGE, parseObject, runScript, SRC_ROOT, startScript, trickyDir } from "./helpers.ts";
import { childExit } from "../../helpers.mjs";

const PRINT_CODE_POINTS = "process.stdout.write(JSON.stringify(process.argv.slice(2).map((a) => [...a].map((c) => c.codePointAt(0)))))";
const codePoints = (text: string): Array<number | undefined> => [...text].map((c) => c.codePointAt(0));
const present = (...files: ReadonlyArray<string>) => (file: string) => files.includes(file);

describe("resolveExecutable on a simulated Windows with spaces and unicode in PATH", () => {
  const dir = "C:\\Program Files\\Ünïcode ツール\\bin";
  const env = { Path: `C:\\empty;${dir}` };

  it("finds native binaries before shims, whatever the case of the variable", () => {
    const exists = present(`${dir}\\tool.exe`, `${dir}\\tool.cmd`, "C:\\empty\\tool.cmd");
    assert.equal(resolveExecutable("tool", { env, platform: "win32", exists }), `${dir}\\tool.exe`);
  });

  it("falls back to .cmd, .bat and .ps1 shims in that order", () => {
    assert.equal(resolveExecutable("tool", { env, platform: "win32", exists: present(`${dir}\\tool.ps1`, `${dir}\\tool.bat`) }), `${dir}\\tool.bat`);
    assert.equal(resolveExecutable("tool", { env, platform: "win32", exists: present(`${dir}\\tool.ps1`) }), `${dir}\\tool.ps1`);
  });

  it("keeps a name that already has an extension, and resolves explicit paths of both slash styles", () => {
    assert.equal(resolveExecutable("tool.cmd", { env, platform: "win32", exists: present(`${dir}\\tool.cmd`) }), `${dir}\\tool.cmd`);
    assert.equal(resolveExecutable("D:\\x y\\run", { env, platform: "win32", exists: present("D:\\x y\\run.exe") }), "D:\\x y\\run.exe");
    assert.equal(resolveExecutable("D:/x y/run", { env, platform: "win32", exists: present("D:/x y/run.cmd") }), "D:/x y/run.cmd");
  });

  it("returns null without PATH or without a match", () => {
    assert.equal(resolveExecutable("tool", { env: {}, platform: "win32", exists: () => true }), null);
    assert.equal(resolveExecutable("tool", { env, platform: "win32", exists: () => false }), null);
    assert.equal(resolveExecutable("D:\\none", { env, platform: "win32", exists: () => false }), null);
  });
});

describe("resolveExecutable on a simulated POSIX system", () => {
  it("never adds extensions, skips empty PATH entries and does not treat backslashes as separators", () => {
    const env = { PATH: "::/opt/üñí code:/usr/bin" };
    assert.equal(resolveExecutable("tool", { env, platform: "linux", exists: present("/opt/üñí code/tool") }), "/opt/üñí code/tool");
    assert.equal(resolveExecutable("tool", { env, platform: "linux", exists: present("/usr/bin/tool.exe") }), null);
    assert.equal(resolveExecutable("a\\b", { env: { PATH: "/bin" }, platform: "linux", exists: present("/bin/a\\b") }), "/bin/a\\b");
    assert.equal(resolveExecutable("./x", { env, platform: "linux", exists: present("./x") }), "./x");
  });
});

describe("resolveExecutable on this machine", () => {
  it("finds the running Node binary by name and by full path with spaces", (t) => {
    assert.ok(resolveExecutable("node"));
    const dir = trickyDir(t, "bin");
    const copy = path.join(dir, IS_WINDOWS ? "tool.exe" : "tool");
    fs.copyFileSync(process.execPath, copy);
    assert.equal(resolveExecutable(copy), copy);
    assert.equal(resolveExecutable(path.join(dir, "tool")), copy);
    assert.equal(resolveExecutable(path.join(dir, "missing")), null);
  });

  it("does not resolve a directory or a non-executable file", (t) => {
    const dir = trickyDir(t, "bin");
    fs.mkdirSync(path.join(dir, "folder"));
    assert.equal(resolveExecutable("folder", { env: { PATH: dir } }), null);
    if (!IS_WINDOWS) {
      fs.writeFileSync(path.join(dir, "plain"), "x", { mode: 0o644 });
      assert.equal(resolveExecutable("plain", { env: { PATH: dir } }), null);
    }
  });
});

describe("escapeCmdArgument", () => {
  it("quotes spaces and escapes metacharacters twice", () => {
    assert.equal(escapeCmdArgument("a b"), '^^^"a^^^ b^^^"');
    assert.equal(escapeCmdArgument("100%"), '^^^"100^^^%^^^"');
    assert.equal(escapeCmdArgument("x&y|z"), '^^^"x^^^&y^^^|z^^^"');
  });

  it("doubles backslashes before a quote and at the end", () => {
    assert.equal(escapeCmdArgument('a\\"b'), '^^^"a\\\\\\^^^"b^^^"');
    assert.equal(escapeCmdArgument("end\\"), '^^^"end\\\\^^^"');
    assert.equal(escapeCmdArgument(""), '^^^"^^^"');
  });

  it("keeps unicode characters unchanged", () => {
    assert.equal(escapeCmdArgument("日本ü"), '^^^"日本ü^^^"');
  });

  it("rejects an argument with a line break", () => {
    assert.throws(() => escapeCmdArgument("a\nb"), /multi-line/);
    assert.throws(() => escapeCmdArgument("a\rb"), /multi-line/);
  });
});

describe("buildSpawnCommand", () => {
  const dir = "C:\\Users\\Ünï Çode\\bin";
  const windows = (files: ReadonlyArray<string>, env: Record<string, string> = { Path: dir }) => ({ platform: "win32", env, exists: present(...files) });

  it("passes the command through on POSIX", () => {
    assert.deepEqual(buildSpawnCommand("git", ["a b"], { platform: "linux" }), { command: "git", args: ["a b"] });
  });

  it("runs a native binary directly", () => {
    assert.deepEqual(buildSpawnCommand("tool", ["a b"], windows([`${dir}\\tool.exe`])), { command: `${dir}\\tool.exe`, args: ["a b"] });
  });

  it("keeps an unresolved command as it is", () => {
    assert.deepEqual(buildSpawnCommand("ghost", ["x"], windows([])), { command: "ghost", args: ["x"] });
  });

  it("runs .cmd and .bat shims through COMSPEC with verbatim, escaped arguments", () => {
    for (const ext of [".cmd", ".bat"]) {
      const spec = buildSpawnCommand("tool", ["a b", "100%"], windows([`${dir}\\tool${ext}`], { Path: dir, ComSpec: "D:\\win\\cmd.exe" }));
      assert.equal(spec.command, "D:\\win\\cmd.exe");
      assert.equal(spec.windowsVerbatimArguments, true);
      assert.deepEqual(spec.args.slice(0, 3), ["/d", "/s", "/c"]);
      assert.equal(spec.args[3], `"C:\\Users\\Ünï^ Çode\\bin\\tool${ext} ^^^"a^^^ b^^^" ^^^"100^^^%^^^""`);
    }
  });

  it("falls back to cmd.exe when COMSPEC is not set", () => {
    assert.equal(buildSpawnCommand("tool", [], windows([`${dir}\\tool.cmd`])).command, "cmd.exe");
  });

  it("runs .ps1 shims through PowerShell -File", () => {
    assert.deepEqual(buildSpawnCommand("tool", ["x y"], windows([`${dir}\\tool.ps1`])), {
      command: "powershell.exe",
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", `${dir}\\tool.ps1`, "x y"],
    });
  });
});

describe("mergeEnv", () => {
  it("overlays variables and adds new ones", () => {
    const merged = mergeEnv({ OPENCODE_PLATFORM_TEST: "1" });
    assert.equal(merged["OPENCODE_PLATFORM_TEST"], "1");
    assert.equal(merged["PATH"] ?? merged["Path"], process.env["PATH"] ?? process.env["Path"]);
  });

  it("replaces a variable whatever the case of its name on Windows", { skip: !IS_WINDOWS && "case-insensitive names are Windows only" }, () => {
    const merged = mergeEnv({ PATH: "C:\\only" });
    const keys = Object.keys(merged).filter((key) => key.toUpperCase() === "PATH");
    assert.deepEqual(keys, ["PATH"]);
    assert.equal(merged["PATH"], "C:\\only");
  });

  it("keeps names with a different case apart on POSIX", { skip: IS_WINDOWS && "names are case-insensitive on Windows" }, () => {
    const merged = mergeEnv({ opencode_platform_case: "a", OPENCODE_PLATFORM_CASE: "b" });
    assert.equal(merged["opencode_platform_case"], "a");
    assert.equal(merged["OPENCODE_PLATFORM_CASE"], "b");
  });
});

describe("runCommand", () => {
  it("reports a spawn failure as exit code 1 with the error on stderr", async () => {
    const result = await runCommand(process.execPath, ["-e", "0"], { cwd: path.join(process.cwd(), "does", "not", "exist") });
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /ENOENT|not exist|No such file/i);
  });

  it("returns exit code 1 when the child is killed by a signal", { skip: IS_WINDOWS && "signals do not exist on Windows" }, async () => {
    const result = await runCommand(process.execPath, ["-e", "process.kill(process.pid, 'SIGKILL')"]);
    assert.equal(result.exitCode, 1);
  });

  it("runs in a folder whose name has spaces and unicode, and sees merged environment values", async (t) => {
    const dir = trickyDir(t, "cwd");
    const result = await runCommand(process.execPath, ["-e", "process.stdout.write(process.cwd() + '|' + process.env.OC_PLAT)"], { cwd: dir, env: { OC_PLAT: "ü 日本" } });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(fs.realpathSync(result.stdout.split("|")[0] ?? ""), fs.realpathSync(dir));
    assert.equal(result.stdout.split("|")[1], "ü 日本");
  });

  it("runs a binary in a folder with spaces and unicode, with unicode arguments", async (t) => {
    const dir = trickyDir(t, "bin");
    const copy = path.join(dir, IS_WINDOWS ? "nódé.exe" : "nódé");
    fs.copyFileSync(process.execPath, copy);
    const args = ["日本語 ü", "a b", "tail\\"];
    const result = await runCommand(copy, ["-e", PRINT_CODE_POINTS, "x", ...args]);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), args.map(codePoints));
  });

  it("runs a .cmd shim from a folder with spaces and unicode with tricky arguments", { skip: !IS_WINDOWS && "batch shims are Windows only" }, async (t) => {
    const dir = trickyDir(t, "shim");
    fs.writeFileSync(path.join(dir, "print.js"), PRINT_CODE_POINTS);
    fs.writeFileSync(path.join(dir, "shim tool.cmd"), `@echo off\r\n"${process.execPath}" "%~dp0print.js" %*\r\n`);
    const args = ["a b", "100%", "x&y|z", "日本", 'q"uote', "end\\", "(p)"];
    const result = await runCommand(path.join(dir, "shim tool.cmd"), args);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), args.map(codePoints));
    const bare = await runCommand("shim tool", ["z"], { env: { PATH: `${dir}${path.delimiter}${process.env["PATH"] ?? ""}` } });
    assert.deepEqual(JSON.parse(bare.stdout), [codePoints("z")]);
  });

  it("reports a multi-line argument for a .cmd shim as a failed spawn", { skip: !IS_WINDOWS && "batch shims are Windows only" }, async (t) => {
    const dir = trickyDir(t, "shim");
    fs.writeFileSync(path.join(dir, "tool.cmd"), "@echo off\r\n");
    const result = await runCommand(path.join(dir, "tool.cmd"), ["a\nb"]);
    assert.equal(result.exitCode, 1);
    assert.match(result.stderr, /multi-line/);
  });

  it("runs a .ps1 shim through PowerShell with unicode arguments", { skip: !IS_WINDOWS && "PowerShell shims are Windows only" }, async (t) => {
    const dir = trickyDir(t, "ps1");
    fs.writeFileSync(path.join(dir, "print.js"), PRINT_CODE_POINTS);
    fs.writeFileSync(path.join(dir, "show tool.ps1"), `& "${process.execPath}" "$PSScriptRoot\\print.js" @args\r\n`);
    const args = ["a b", "ü日"];
    const result = await runCommand(path.join(dir, "show tool.ps1"), args);
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), args.map(codePoints));
  });
});

describe("opencodeServiceCommand", () => {
  const withPath = (t: { after: (fn: () => void) => void }, dir: string): void => {
    const key = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
    const previous = process.env[key];
    process.env[key] = dir;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  };

  it("is undefined when opencode is not on PATH", (t) => {
    withPath(t, trickyDir(t, "empty"));
    assert.equal(opencodeServiceCommand(), undefined);
  });

  it("starts a native binary without a shell, from a folder with spaces", (t) => {
    const dir = trickyDir(t, "oc");
    const bin = path.join(dir, IS_WINDOWS ? "opencode.exe" : "opencode");
    fs.copyFileSync(process.execPath, bin);
    fs.chmodSync(bin, 0o755);
    withPath(t, dir);
    assert.deepEqual(opencodeServiceCommand(), [bin, "serve", "--service"]);
  });

  it("keeps the client default when opencode is a Windows shim", { skip: !IS_WINDOWS && "shims are Windows only" }, (t) => {
    const dir = trickyDir(t, "oc");
    fs.writeFileSync(path.join(dir, "opencode.cmd"), "@echo off\r\n");
    withPath(t, dir);
    assert.equal(opencodeServiceCommand(), undefined);
  });
});

describe("isProcessAlive", () => {
  it("is false for missing, zero and unused pids and true for this process", () => {
    assert.equal(isProcessAlive(undefined), false);
    assert.equal(isProcessAlive(null), false);
    assert.equal(isProcessAlive(0), false);
    assert.equal(isProcessAlive(2 ** 22 + 12_345), false);
    assert.equal(isProcessAlive(process.pid), true);
  });
});

describe("processCommandLine and isScriptProcess", () => {
  it("rejects invalid pids", () => {
    for (const pid of [0, -1, 1.5, Number.NaN]) assert.equal(processCommandLine(pid), null);
  });

  it("reads the command line of a running process that has a unicode script path", async (t) => {
    const dir = trickyDir(t, "cmdline");
    const script = path.join(dir, "ünï idle.js");
    fs.writeFileSync(script, "console.log(process.pid); setInterval(() => {}, 1000)");
    const child = startScript(t, availableRuntimes()[0] ?? "node", script);
    const pid = Number.parseInt(await child.firstLine, 10);
    const line = processCommandLine(pid);
    assert.ok(line?.includes("idle.js"), String(line));
    assert.equal(isScriptProcess(pid, "idle.js"), true);
    assert.equal(isScriptProcess(pid, "another-script.js"), false);
  });

  it("is false for a dead, missing or zero pid", () => {
    assert.equal(isScriptProcess(0, "x"), false);
    assert.equal(isScriptProcess(undefined, "x"), false);
    assert.equal(isScriptProcess(2 ** 22 + 54_321, "x"), false);
    assert.equal(processCommandLine(2 ** 22 + 54_321), null);
  });
});

describe("killProcessTree", () => {
  it("ignores a missing pid and an unused pid", () => {
    assert.doesNotThrow(() => killProcessTree(undefined));
    assert.doesNotThrow(() => killProcessTree(null));
    assert.doesNotThrow(() => killProcessTree(2 ** 22 + 99_999));
  });

  for (const runtime of availableRuntimes()) {
    it(`stops a process and the child it started (${runtime})`, async (t) => {
      const tree = startScript(t, runtime, path.join(FIXTURES, "spawn-tree.ts"));
      const [parent = 0, grandchild = 0] = (await tree.firstLine).split(" ").map((value) => Number.parseInt(value, 10));
      assert.equal(isProcessAlive(parent), true);
      assert.equal(isProcessAlive(grandchild), true);
      killProcessTree(parent);
      await tree.exited;
      await eventually(() => !isProcessAlive(parent));
      if (IS_WINDOWS) await eventually(() => !isProcessAlive(grandchild));
      else killProcessTree(grandchild);
    });
  }

  it("signals only the process when it leads no process group", { skip: IS_WINDOWS && "Windows kills trees with taskkill" }, async (t) => {
    const idle = startScript(t, "node", path.join(FIXTURES, "idle.ts"));
    const pid = Number.parseInt(await idle.firstLine, 10);
    killProcessTree(pid, "SIGKILL");
    await idle.exited;
    assert.equal(isProcessAlive(pid), false);
  });
});

describe("spawnDetached", () => {
  it("appends to a log file in a folder with spaces and unicode, and the child outlives the call", async (t) => {
    const dir = trickyDir(t, "detached");
    const logFile = path.join(dir, "log ü.txt");
    fs.writeFileSync(logFile, "before\n");
    const child = spawnDetached(process.execPath, ["-e", "console.log('日本'); console.error('err')"], { logFile, cwd: dir });
    await childExit(child);
    const text = fs.readFileSync(logFile, "utf8");
    assert.match(text, /^before\n/);
    assert.match(text, /日本/);
    assert.match(text, /err/);
  });

  it("spawns with no log file, ignoring output", async () => {
    const child = spawnDetached(process.execPath, ["-e", "console.log('x')"]);
    assert.ok(child.pid);
    await childExit(child);
  });

  it("closes the log file when the spawn fails", async (t) => {
    const dir = trickyDir(t, "detached");
    const logFile = path.join(dir, "log.txt");
    const child = spawnDetached(process.execPath, ["-e", "0"], { logFile, cwd: path.join(dir, "missing") });
    const error = await new Promise<Error>((resolve) => child.once("error", resolve));
    assert.match(error.message, /ENOENT/);
    assert.doesNotThrow(() => fs.rmSync(logFile));
  });
});

describe("spawnOrphan", () => {
  it("starts a detached process, reports its pid and leaves it running", async (t) => {
    const dir = trickyDir(t, "orphan");
    const logFile = path.join(dir, "orphan ü.log");
    const pid = await spawnOrphan(process.execPath, ["-e", "console.log('started'); setTimeout(() => {}, 30000)"], { logFile, env: NO_COVERAGE });
    t.after(() => killProcessTree(pid, "SIGKILL"));
    assert.ok(pid > 0);
    assert.equal(isProcessAlive(pid), true);
    await eventually(() => fs.existsSync(logFile) && fs.readFileSync(logFile, "utf8").includes("started"));
  });

  it("rejects when the command cannot be started", async (t) => {
    const dir = trickyDir(t, "orphan");
    await assert.rejects(spawnOrphan(process.execPath, ["-e", "0"], { logFile: path.join(dir, "missing", "x.log") }), /ENOENT|no such|launcher/i);
  });

  it("rejects when the launcher exits without a pid", async () => {
    await assert.rejects(spawnOrphan("definitely-not-a-command-xyz", ["a"]), /ENOENT|not found|launcher/i);
  });
});

describe("platform-specific branches", () => {
  it("resolveExecutable on POSIX checks the execute permission of real files", (t) => {
    const dir = trickyDir(t, "posix");
    fs.writeFileSync(path.join(dir, "tool"), "#!/bin/sh\n", { mode: 0o755 });
    fs.mkdirSync(path.join(dir, "folder"));
    const previous = process.cwd();
    process.chdir(dir);
    try {
      const env = { PATH: "." };
      assert.equal(resolveExecutable("tool", { env, platform: "linux" }), "tool");
      assert.equal(resolveExecutable("folder", { env, platform: "linux" }), null);
      assert.equal(resolveExecutable("missing", { env, platform: "linux" }), null);
    } finally {
      process.chdir(previous);
    }
  });

  it("processCommandLine reads /proc on Linux and gives up when it cannot", (t) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    t.after(() => {
      if (platform) Object.defineProperty(process, "platform", platform);
    });
    t.mock.method(fs, "readFileSync", (file: unknown) => {
      if (file === "/proc/4242/cmdline") return "node\0script ü.js\0--flag\0";
      if (file === "/proc/4243/cmdline") return "\0";
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    });
    assert.equal(processCommandLine(4242), "node script ü.js --flag");
    assert.equal(processCommandLine(4243), null);
    assert.equal(processCommandLine(4244), null);
  });

  for (const runtime of availableRuntimes()) {
    for (const platform of ["linux", "darwin"]) {
      it(`a process that believes it runs on ${platform} signals a process group or the process itself (${runtime})`, async (t) => {
        const result = await runScript(runtime, path.join(FIXTURES, "posix-probe.ts"), [platform, path.join(SRC_ROOT, "lib")]);
        assert.equal(result.exitCode, 0, result.stderr);
        const probe = parseObject(result.stdout);
        assert.equal(probe["aliveBefore"], true);
        assert.equal(probe["aliveAfter"], false);
        assert.equal(probe["hasLower"], true);
        assert.equal(probe["cmdlineInvalid"], null);
        assert.deepEqual(probe["spec"], { command: "anything", args: ["a b"] });
        t.diagnostic(`cmdline of own process: ${String(probe["cmdlineOwn"])}`);
      });
    }
  }
});
