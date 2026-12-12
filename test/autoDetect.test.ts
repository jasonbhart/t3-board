import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseGitRemoteUrl, resolveProjectDir } from "../src/tracker/autoDetect.ts";

describe("autoDetect", () => {
  it("resolves project dir using T3 Code env vars before cwd", () => {
    assert.equal(
      resolveProjectDir(undefined, { T3CODE_PROJECT_ROOT: "/repo/main", T3CODE_WORKTREE_PATH: "/repo/wt" }, "/other"),
      "/repo/main",
    );
    assert.equal(
      resolveProjectDir(undefined, { T3CODE_WORKTREE_PATH: "/repo/wt" }, "/other"),
      "/repo/wt",
    );
    assert.equal(resolveProjectDir("/explicit", { T3CODE_PROJECT_ROOT: "/repo/main" }, "/other"), "/explicit");
  });

  it("parses SSH and HTTPS remote URLs across forges", () => {
    const ghHttps = parseGitRemoteUrl("https://github.com/acme/t3-board.git");
    assert.deepEqual(
      { forge: ghHttps?.forge, owner: ghHttps?.owner, repo: ghHttps?.repo },
      { forge: "github", owner: "acme", repo: "t3-board" },
    );

    const ghSsh = parseGitRemoteUrl("git@github.com:pingdotgg/t3code.git");
    assert.deepEqual(
      { forge: ghSsh?.forge, owner: ghSsh?.owner, repo: ghSsh?.repo },
      { forge: "github", owner: "pingdotgg", repo: "t3code" },
    );

    const gl = parseGitRemoteUrl("https://gitlab.com/acme/platform.git");
    assert.equal(gl?.forge, "gitlab");
    assert.equal(gl?.owner, "acme");
    assert.equal(gl?.repo, "platform");
  });
});
