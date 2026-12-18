import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { describe, it, type TestContext } from "node:test";
import type { DetachedOptions } from "../../../plugins/opencode/src/lib/process.ts";
import { CompanionError, EXIT } from "../../../plugins/opencode/src/lib/errors.ts";
import {
  displayPath, MAX_ATTACHMENT_BYTES, promptFiles, resolveAttachments,
} from "../../../plugins/opencode/src/lib/attachments.ts";
import { notificationCommand, notifier, sendNotification, type NotificationDeps } from "../../../plugins/opencode/src/lib/notify.ts";
import {
  bundledClientVersion, compareServerVersion, parseVersion, versionWarning,
} from "../../../plugins/opencode/src/lib/version-check.ts";
import { tmp } from "./helpers.ts";

const usage = (pattern: RegExp) => (error: unknown): boolean =>
  error instanceof CompanionError && error.exitCode === EXIT.USAGE && pattern.test(error.message);

describe("attachments", () => {
  it("resolves files and folders to real absolute paths, relative to the base directory", (t) => {
    const ws = tmp(t, "att");
    fs.mkdirSync(path.join(ws, "src"));
    fs.writeFileSync(path.join(ws, "src", "a.ts"), "x");
    assert.deepEqual(resolveAttachments(["src", "src/a.ts"], ws, ws), [path.join(ws, "src"), path.join(ws, "src", "a.ts")]);
    assert.deepEqual(resolveAttachments(["a.ts"], path.join(ws, "src"), ws), [path.join(ws, "src", "a.ts")]);
  });

  it("returns each path once, even when two names reach the same file", (t) => {
    const ws = tmp(t, "att-dup");
    fs.writeFileSync(path.join(ws, "a.txt"), "x");
    assert.equal(resolveAttachments(["a.txt", "./a.txt", path.join(ws, "a.txt")], ws, ws).length, 1);
  });

  it("returns none for no files", (t) => {
    assert.deepEqual(resolveAttachments([], tmp(t, "att-none"), tmp(t, "att-none2")), []);
  });

  it("rejects a path that does not exist and names it", (t) => {
    const ws = tmp(t, "att-missing");
    assert.throws(() => resolveAttachments(["nope.txt"], ws, ws), usage(/--file nope\.txt: no such file or folder\./));
  });

  it("rejects a path outside the workspace, also with ..", (t) => {
    const ws = tmp(t, "att-out");
    const outside = tmp(t, "att-outside");
    fs.writeFileSync(path.join(outside, "x.txt"), "x");
    assert.throws(() => resolveAttachments([path.join(outside, "x.txt")], ws, ws), usage(/is outside the workspace/));
    const relative = path.relative(ws, path.join(outside, "x.txt"));
    assert.throws(() => resolveAttachments([relative], ws, ws), usage(/is outside the workspace/));
  });

  it("rejects a symlink that leaves the workspace", (t) => {
    const ws = tmp(t, "att-link");
    const outside = tmp(t, "att-link-target");
    fs.writeFileSync(path.join(outside, "secret.txt"), "x");
    try {
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(ws, "link.txt"));
    } catch {
      t.skip("symlinks are not allowed here");
      return;
    }
    assert.throws(() => resolveAttachments(["link.txt"], ws, ws), usage(/is outside the workspace/));
  });

  it("accepts a file of exactly the size limit and rejects one byte more", (t) => {
    const ws = tmp(t, "att-size");
    fs.writeFileSync(path.join(ws, "ok.bin"), Buffer.alloc(MAX_ATTACHMENT_BYTES));
    fs.writeFileSync(path.join(ws, "big.bin"), Buffer.alloc(MAX_ATTACHMENT_BYTES + 1));
    assert.equal(resolveAttachments(["ok.bin"], ws, ws).length, 1);
    assert.throws(() => resolveAttachments(["big.bin"], ws, ws), usage(/is larger than 2 MiB; reference it by path/));
  });

  it("does not apply the size limit to folders", (t) => {
    const ws = tmp(t, "att-dir");
    fs.mkdirSync(path.join(ws, "d"));
    assert.equal(resolveAttachments(["d"], ws, ws).length, 1);
  });

  it("displayPath is relative with forward slashes and '.' for the workspace itself", (t) => {
    const ws = tmp(t, "att-display");
    assert.equal(displayPath(ws, path.join(ws, "a", "b.ts")), "a/b.ts");
    assert.equal(displayPath(ws, ws), ".");
  });

  it("promptFiles gives file URLs and base names", (t) => {
    const ws = tmp(t, "att-uri");
    const file = path.join(ws, "dir with space", "a b.txt");
    const [only, ...rest] = promptFiles([file]);
    assert.equal(rest.length, 0);
    assert.equal(only?.name, "a b.txt");
    assert.match(only?.uri ?? "", /^file:\/\/\/.*dir%20with%20space\/a%20b\.txt$/);
    assert.deepEqual(promptFiles([]), []);
  });
});

describe("notificationCommand", () => {
  it("builds a PowerShell toast that reads the text from the environment, never from the script", () => {
    const command = notificationCommand("win32", "Title $(evil)", "Body `x`");
    assert.equal(command.command, "powershell.exe");
    assert.deepEqual(command.env, { OPENCODE_NOTIFY_TITLE: "Title $(evil)", OPENCODE_NOTIFY_BODY: "Body `x`" });
    const encoded = command.args.at(-1) ?? "";
    const script = Buffer.from(encoded, "base64").toString("utf16le");
    assert.match(script, /\$env:OPENCODE_NOTIFY_TITLE/);
    assert.ok(!script.includes("evil"));
    assert.ok(command.args.includes("-NonInteractive"));
  });

  it("builds an osascript call that passes the text as arguments", () => {
    const command = notificationCommand("darwin", "T", "B");
    assert.equal(command.command, "osascript");
    assert.deepEqual(command.args.slice(-2), ["T", "B"]);
    assert.equal(command.env, undefined);
  });

  it("uses notify-send elsewhere, with -- before the text so a leading dash is not an option", () => {
    for (const platform of ["linux", "freebsd", "sunos"]) {
      const command = notificationCommand(platform, "-T", "-B");
      assert.equal(command.command, "notify-send");
      assert.deepEqual(command.args, ["--app-name=OpenCode", "--", "-T", "-B"]);
    }
  });

  it("cuts a long body to 240 characters ending in ...", () => {
    const body = notificationCommand("linux", "t", "x".repeat(500)).args.at(-1) ?? "";
    assert.equal(body.length, 240);
    assert.ok(body.endsWith("..."));
  });

  it("keeps a body of exactly 240 characters", () => {
    const body = notificationCommand("linux", "t", "y".repeat(240)).args.at(-1) ?? "";
    assert.equal(body, "y".repeat(240));
  });

  describe("sendNotification", () => {
    interface Spawned {
      readonly command: string;
      readonly args: string[];
      readonly options: DetachedOptions;
    }
    const fakeSpawn = () => {
      const spawned: Spawned[] = [];
      const child = new EventEmitter();
      const spawn: NonNullable<NotificationDeps["spawn"]> = (command, args, options) => {
        spawned.push({ command, args, options });
        return child;
      };
      return { spawned, child, spawn };
    };

    for (const [platform, command] of [["linux", "notify-send"], ["darwin", "osascript"], ["win32", "powershell.exe"]] as const) {
      it(`on ${platform} it spawns ${command} with the title and body`, () => {
        const { spawned, spawn } = fakeSpawn();
        assert.equal(sendNotification("title", "body", { platform, spawn }), true);
        assert.equal(spawned.length, 1);
        assert.equal(spawned[0]?.command, command);
        assert.ok(spawned[0]?.args.includes(platform === "win32" ? "-EncodedCommand" : "title"));
        if (platform === "win32") {
          assert.deepEqual(spawned[0]?.options.env, { OPENCODE_NOTIFY_TITLE: "title", OPENCODE_NOTIFY_BODY: "body" });
        } else {
          assert.deepEqual(spawned[0]?.options, {});
          assert.ok(spawned[0]?.args.includes("body"));
        }
      });
    }

    it("an error event of the notifier process is handled, not thrown", () => {
      const { child, spawn } = fakeSpawn();
      sendNotification("title", "body", { platform: "linux", spawn });
      assert.equal(child.listenerCount("error"), 1);
      assert.doesNotThrow(() => child.emit("error", new Error("ENOENT")));
    });

    it("never throws: a spawn that throws gives false", () => {
      const spawn = (): never => {
        throw new Error("no spawn");
      };
      assert.equal(sendNotification("title", "body", { platform: "linux", spawn }), false);
    });

    it("never throws: text the OS cannot pass to a process gives false", () => {
      assert.equal(sendNotification("bad\0title", "body", { platform: "linux" }), false);
    });
  });

  it("the default notifier is sendNotification", () => {
    assert.equal(notifier.send, sendNotification);
  });
});

describe("version check", () => {
  for (const [raw, expected] of [
    ["2.6.3", [2, 6, 3]],
    ["v2.6.3", [2, 6, 3]],
    ["opencode 2.6.3-beta.1", [2, 6, 3]],
    ["2.6", [2, 6, 0]],
    ["10.20.30", [10, 20, 30]],
  ] as const) {
    it(`parses ${JSON.stringify(raw)}`, () => {
      assert.deepEqual(parseVersion(raw), expected);
    });
  }

  for (const raw of [null, undefined, "", "dev", "2", "x.y.z"]) {
    it(`does not parse ${JSON.stringify(raw)}`, () => {
      assert.equal(parseVersion(raw), null);
    });
  }

  it("warns about a newer major release and tells to update the plugin or run an older server", () => {
    const warning = versionWarning("3.0.0", "2.6.3");
    assert.match(warning ?? "", /newer major release/);
    assert.match(warning ?? "", /run an OpenCode 2\.x server/);
  });

  it("warns about a newer minor release", () => {
    assert.match(versionWarning("2.7.0", "2.6.3") ?? "", /is newer than the bundled/);
    assert.match(versionWarning("2.7.0", "2.6.9") ?? "", /New server features may be missing/);
  });

  for (const [server, client] of [
    ["2.6.3", "2.6.3"],
    ["2.6.9", "2.6.3"],
    ["2.6.0", "2.6.3"],
  ] as const) {
    it(`does not warn for server ${server} with client ${client}`, () => {
      assert.equal(versionWarning(server, client), null);
    });
  }

  for (const server of ["2.5.9", "1.9.0"]) {
    it(`warns that server ${server} is older than client 2.6.3 and names the update command`, () => {
      assert.match(versionWarning(server, "2.6.3") ?? "", new RegExp(`OpenCode server ${server.replaceAll(".", "\\.")} is older than .*update OpenCode: opencode upgrade`));
    });
  }

  it("does not warn when a version is unknown", () => {
    assert.equal(versionWarning(null, "2.6.3"), null);
    assert.equal(versionWarning("2.6.3", null), null);
    assert.equal(versionWarning("junk", "2.6.3"), null);
    assert.equal(versionWarning(undefined, undefined), null);
  });

  it("reads the version of the installed client package", () => {
    assert.match(bundledClientVersion() ?? "", /^\d+\.\d+\.\d+/);
  });

  describe("when the client package is not readable", () => {
    const packageAt = (t: TestContext, manifest: string | null): string => {
      const dir = tmp(t, "client-pkg");
      if (manifest !== null) fs.writeFileSync(path.join(dir, "package.json"), manifest);
      return pathToFileURL(path.join(dir, "index.js")).href;
    };

    it("is unknown when the package cannot be resolved", () => {
      assert.equal(bundledClientVersion(() => {
        throw new Error("not found");
      }), null);
    });

    it("reads the version of the package it resolves", (t) => {
      assert.equal(bundledClientVersion(() => packageAt(t, JSON.stringify({ name: "@opencode/client", version: "4.5.6" }))), "4.5.6");
    });

    it("is unknown when the package has no string version", (t) => {
      assert.equal(bundledClientVersion(() => packageAt(t, JSON.stringify({ name: "@opencode/client", version: 4 }))), null);
    });

    it("is unknown when package.json is not valid JSON", (t) => {
      assert.equal(bundledClientVersion(() => packageAt(t, "{")), null);
    });

    it("is unknown when no package.json names the client", (t) => {
      assert.equal(bundledClientVersion(() => packageAt(t, JSON.stringify({ name: "other", version: "1.0.0" }))), null);
    });
  });

  it("uses the version the build bakes into a bundle", (t) => {
    Reflect.set(globalThis, "__OPENCODE_CLIENT_VERSION__", "9.8.7");
    t.after(() => {
      Reflect.deleteProperty(globalThis, "__OPENCODE_CLIENT_VERSION__");
    });
    assert.equal(bundledClientVersion(), "9.8.7");
    assert.match(compareServerVersion("9.9.0").warning ?? "", /is newer than the bundled @opencode\/client 9\.8\.7/);
  });

  it("compares a server with the bundled client", () => {
    const bundled = bundledClientVersion();
    assert.ok(bundled);
    const same = compareServerVersion(bundled);
    assert.deepEqual(same, { serverVersion: bundled, clientVersion: bundled, warning: null });
    const major = parseVersion(bundled)?.[0] ?? 0;
    const newer = compareServerVersion(`${major + 1}.0.0`);
    assert.match(newer.warning ?? "", /newer major release/);
    assert.deepEqual(compareServerVersion(null), { serverVersion: null, clientVersion: bundled, warning: null });
    assert.equal(compareServerVersion(undefined).serverVersion, null);
  });
});
