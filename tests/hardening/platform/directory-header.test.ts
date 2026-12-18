import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createClient, directoryHeader } from "../../../plugins/opencode/src/lib/opencode-server.ts";
import { serveV2 } from "../../v2-fixture.mjs";

const DIRECTORIES = ["/work/plain", "C:\\Users\\Ünï Çode\\My Project", "D:/日本語/repo [1]", "/tmp/with space/ñ", "/100%/日本"];

describe("directoryHeader", () => {
  it("keeps a printable ASCII folder as it is, spaces and backslashes included", () => {
    for (const directory of ["/workspace", "C:\\Program Files\\x y", "/a b/c%20d"]) assert.equal(directoryHeader(directory), directory);
  });

  it("percent-encodes a folder with other characters, so the header stays valid and the service can decode it", () => {
    for (const directory of DIRECTORIES.slice(1)) {
      const header = directoryHeader(directory);
      assert.match(header, /^[\x20-\x7e]*$/);
      assert.equal(decodeURIComponent(header), directory);
    }
  });

  it("encodes control characters too", () => {
    assert.equal(decodeURIComponent(directoryHeader("/a\tb")), "/a\tb");
    assert.match(directoryHeader("/a\tb"), /^[\x20-\x7e]*$/);
  });
});

describe("the client in a workspace with spaces and unicode", () => {
  for (const directory of DIRECTORIES) {
    it(`reaches the service from ${directory}`, async (t) => {
      const { baseUrl, calls } = await serveV2(t);
      const client = createClient(baseUrl, { directory, headers: { authorization: "Basic b3BlbmNvZGU6Zml4dHVyZQ==" } });
      await client.createSession({ readOnly: true });
      assert.ok(calls.length > 0);
      for (const call of calls) {
        const header = call.headers["x-opencode-directory"];
        assert.equal(typeof header, "string");
        assert.equal(decodeURIComponent(String(header)), directory);
      }
    });
  }
});
