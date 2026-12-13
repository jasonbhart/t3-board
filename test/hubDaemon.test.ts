import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildHubDaemonArgs } from "../src/hubDaemon.ts";

describe("hub daemon spawn arguments", () => {
  it("starts a hub-only daemon (no demo project) when no project or tracker is requested", () => {
    const args = buildHubDaemonArgs({ cliEntryPath: "/opt/t3-board/dist/cli.js", host: "127.0.0.1", port: 7840 });
    assert.ok(args.includes("--hub-only"));
    assert.ok(!args.includes("memory"), `unexpected demo tracker in ${args.join(" ")}`);
    assert.deepEqual(args.slice(0, 3), ["/opt/t3-board/dist/cli.js", "serve", "--daemon"]);
  });

  it("still honors an explicitly requested project, tracker, and repo", () => {
    const args = buildHubDaemonArgs({
      cliEntryPath: "cli.js",
      host: "127.0.0.1",
      port: 7841,
      projectDir: "/work/app",
      tracker: "memory",
      repo: "acme/app",
      syncInterval: "45",
    });
    assert.ok(!args.includes("--hub-only"));
    assert.deepEqual(args.slice(args.indexOf("--tracker"), args.indexOf("--tracker") + 2), ["--tracker", "memory"]);
    assert.ok(args.includes("/work/app") && args.includes("acme/app") && args.includes("45") && args.includes("7841"));
  });
});
