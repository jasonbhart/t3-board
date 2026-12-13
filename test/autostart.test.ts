import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { autostartPlan, isAutostartInstalled } from "../src/autostart.ts";

const spec = {
  nodePath: "/home/me/.nvm/versions/node/v22.13.0/bin/node",
  cliEntryPath: "/home/me/My Tools/t3-board/dist/cli.js",
  host: "127.0.0.1",
  port: 7840,
  logPath: "/home/me/.t3-board/hub.log",
  envPath: "/home/me/.local/bin:/usr/bin:/bin",
  home: "/home/me",
};

describe("login autostart: Linux (systemd user service)", () => {
  const plan = autostartPlan("linux", spec, 1000)!;

  it("writes a user unit that runs the hub-only daemon with an absolute node and quoted paths", () => {
    assert.equal(plan.filePath, "/home/me/.config/systemd/user/t3-board.service");
    assert.match(
      plan.content,
      /^ExecStart="\/home\/me\/\.nvm\/versions\/node\/v22\.13\.0\/bin\/node" "\/home\/me\/My Tools\/t3-board\/dist\/cli\.js" "serve" "--daemon" "--host" "127\.0\.0\.1" "--port" "7840" "--hub-only"$/m,
    );
  });

  it("keeps the install-time PATH so the hub can find gh and git, and restarts only after a crash", () => {
    assert.match(plan.content, /^Environment="PATH=\/home\/me\/\.local\/bin:\/usr\/bin:\/bin"$/m);
    // `t3-board stop` exits cleanly (code 0): on-failure keeps systemd from undoing it.
    assert.match(plan.content, /^Restart=on-failure$/m);
    assert.match(plan.content, /^WantedBy=default\.target$/m);
    assert.match(plan.content, /^StandardOutput=append:\/home\/me\/\.t3-board\/hub\.log$/m);
  });

  it("escapes systemd specifiers so a literal % or $ in a path is not expanded", () => {
    const odd = autostartPlan("linux", { ...spec, cliEntryPath: "/opt/100%/$HOME/cli.js" }, 1000)!;
    assert.match(odd.content, /"\/opt\/100%%\/\$\$HOME\/cli\.js"/);
  });

  it("enables at login, and uses systemctl restart to (re)start", () => {
    assert.deepEqual(
      plan.enable.map((c) => c.argv),
      [
        ["systemctl", "--user", "daemon-reload"],
        ["systemctl", "--user", "enable", "t3-board.service"],
      ],
    );
    assert.deepEqual(plan.restart.argv, ["systemctl", "--user", "restart", "t3-board.service"]);
    assert.deepEqual(plan.disable[0]!.argv, ["systemctl", "--user", "disable", "--now", "t3-board.service"]);
  });
});

describe("login autostart: macOS (LaunchAgent)", () => {
  const plan = autostartPlan("darwin", { ...spec, home: "/Users/me", cliEntryPath: "/Users/me/a&b/cli.js" }, 501)!;

  it("writes a LaunchAgent that runs at load, is kept alive only after a crash, and escapes XML", () => {
    assert.equal(plan.filePath, "/Users/me/Library/LaunchAgents/dev.t3board.hub.plist");
    assert.match(plan.content, /<string>\/Users\/me\/a&amp;b\/cli\.js<\/string>/);
    assert.match(plan.content, /<key>RunAtLoad<\/key>\s*<true\/>/);
    assert.match(plan.content, /<key>SuccessfulExit<\/key>\s*<false\/>/);
    assert.match(plan.content, /<key>PATH<\/key>\s*<string>\/home\/me\/\.local\/bin:\/usr\/bin:\/bin<\/string>/);
  });

  it("bootstraps into the GUI session and kickstarts (-k) to (re)start", () => {
    assert.deepEqual(plan.enable.map((c) => c.argv), [
      ["launchctl", "bootout", "gui/501/dev.t3board.hub"],
      ["launchctl", "bootstrap", "gui/501", "/Users/me/Library/LaunchAgents/dev.t3board.hub.plist"],
    ]);
    assert.equal(plan.enable[0]!.tolerateFailure, true);
    assert.deepEqual(plan.restart.argv, ["launchctl", "kickstart", "-k", "gui/501/dev.t3board.hub"]);
  });
});

describe("login autostart: other platforms and detection", () => {
  it("has no plan on Windows (install keeps the start-on-click hub there)", () => {
    assert.equal(autostartPlan("win32", spec, 0), null);
  });

  it("treats the service as installed only when its file exists for the same port", () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3-board-autostart-"));
    try {
      const plan = autostartPlan("linux", { ...spec, home: tmp }, 1000)!;
      assert.equal(isAutostartInstalled(plan), false);
      writeFileSync(join(tmp, "unit"), plan.content);
      const placed = { ...plan, filePath: join(tmp, "unit") };
      assert.equal(isAutostartInstalled(placed), true);
      const otherPort = autostartPlan("linux", { ...spec, home: tmp, port: 7841 }, 1000)!;
      assert.equal(isAutostartInstalled({ ...otherPort, filePath: join(tmp, "unit") }), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
