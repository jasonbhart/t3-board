import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { installT3BoardIntoProjects, uninstallT3BoardFromProjects } from "../src/t3/install.ts";
import {
  extractPairingUrlFromCliOutput,
  LiveT3Bridge,
  loadPairingCredential,
  MockT3Bridge,
  pairWithT3Code,
  resolveRuntimeMode,
  savePairingCredential,
} from "../src/t3/T3Bridge.ts";

describe("T3Bridge v0.1.16 wire protocol compatibility", () => {
  it("exchanges environment-bootstrap tokens as application/x-www-form-urlencoded with requested_token_type", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3-board-auth-"));
    const authPath = join(tmp, "auth.json");
    let capturedContentType = "";
    let capturedBody = "";

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/.well-known/t3/environment")) {
        return new Response(JSON.stringify({ label: "Desktop", serverVersion: "0.1.16" }), { status: 200 });
      }
      if (url.endsWith("/oauth/token")) {
        capturedContentType = String((init?.headers as Record<string, string>)?.["Content-Type"] ?? "");
        capturedBody = String(init?.body ?? "");
        return new Response(
          JSON.stringify({
            access_token: "t3_at_secret",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "orchestration:read orchestration:operate settings:write",
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    try {
      const cred = await pairWithT3Code("http://127.0.0.1:3773/pair#token=boot123", undefined, {
        fetchImpl: fakeFetch,
        authPath,
      });
      assert.equal(cred.accessToken, "t3_at_secret");
      assert.equal(capturedContentType, "application/x-www-form-urlencoded");
      const params = new URLSearchParams(capturedBody);
      assert.equal(params.get("grant_type"), "urn:ietf:params:oauth:grant-type:token-exchange");
      assert.equal(params.get("subject_token"), "boot123");
      assert.equal(params.get("subject_token_type"), "urn:t3:params:oauth:token-type:environment-bootstrap");
      assert.equal(params.get("requested_token_type"), "urn:ietf:params:oauth:token-type:access_token");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("sends x-t3-orchestration-protocol: 2 on thread status snapshots and parses nested projection runs", async () => {
    let sawHeader = "";
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      sawHeader = headers["x-t3-orchestration-protocol"] ?? "";
      if (url.endsWith("/api/orchestration/threads/thr_waiting")) {
        return new Response(
          JSON.stringify({
            snapshotSequence: 5,
            projection: {
              thread: { id: "thr_waiting" },
              runs: [{ id: "run_1", status: "running" }],
              runtimeRequests: [{ id: "req_1", kind: "permission", blocking: true }],
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/orchestration/threads/thr_done")) {
        return new Response(
          JSON.stringify({
            snapshotSequence: 9,
            projection: {
              thread: { id: "thr_done" },
              runs: [{ id: "run_1", status: "completed" }],
              runtimeRequests: [],
            },
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const bridge = new LiveT3Bridge({
      credential: {
        serverUrl: "http://127.0.0.1:3773",
        accessToken: "t3_at_test",
        pairedAt: new Date().toISOString(),
      },
      fetchImpl: fakeFetch,
    });

    assert.equal(await bridge.getThreadStatus("thr_waiting"), "waiting_input");
    assert.equal(sawHeader, "2");
    assert.equal(await bridge.getThreadStatus("thr_done"), "idle");
    assert.equal(await bridge.getThreadStatus("thr_missing"), "not_found");
  });

  it("lists T3 Code projects and installs/uninstalls the T3 Board script while preserving existing scripts", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3-board-install-"));
    const ghRepoDir = join(tmp, "my-app");
    try {
      execFileSync("git", ["init", "-b", "main", ghRepoDir]);
      execFileSync("git", ["-C", ghRepoDir, "remote", "add", "origin", "https://github.com/acme/my-app.git"]);

      const bridge = new MockT3Bridge();
      bridge.mockProjects = [
        {
          id: "proj_gh",
          title: "my-app",
          workspaceRoot: ghRepoDir,
          archived: false,
          scripts: [
            { id: "dev", name: "Dev Server", command: "npm run dev", icon: "play", runOnWorktreeCreate: false },
          ],
        },
        {
          id: "proj_arch",
          title: "old-repo",
          workspaceRoot: tmp,
          archived: true,
          scripts: [],
        },
      ];

      const res = await installT3BoardIntoProjects(bridge, {
        cliEntryPath: "/opt/t3-board/dist/cli.js",
        port: 7840,
        hubToken: "tok_hub_123",
        platform: "linux",
      });

      assert.equal(res.updated.length, 1);
      assert.equal(res.updated[0]?.scope, "acme/my-app");
      assert.equal(res.skipped.length, 1);
      assert.equal(res.skipped[0]?.reason, "archived");

      const updatedProj = bridge.mockProjects.find((p) => p.id === "proj_gh")!;
      assert.equal(updatedProj.scripts.length, 2);
      assert.equal(updatedProj.scripts[0]?.id, "dev");
      const boardScript = updatedProj.scripts[1]!;
      assert.equal(boardScript.id, "t3-board");
      assert.match(boardScript.command, /--tracker auto/);
      // Exit the shell on success so T3 Code closes the terminal it forced open
      assert.match(boardScript.command, / && exit$/);
      // ...in a fresh terminal of its own, never one of the user's idle shells
      assert.equal(boardScript.stopOnSettle, true);
      assert.equal(
        boardScript.previewUrl,
        "http://127.0.0.1:7840/auth?token=tok_hub_123&project=acme%2Fmy-app",
      );

      // Windows PowerShell 5.1 can't parse `&&`: no exit, and so no fresh terminal per click
      await installT3BoardIntoProjects(bridge, {
        cliEntryPath: "C:/t3-board/dist/cli.js",
        port: 7840,
        hubToken: "tok_hub_123",
        platform: "win32",
      });
      const winScript = bridge.mockProjects.find((p) => p.id === "proj_gh")!.scripts.find((s) => s.id === "t3-board")!;
      assert.doesNotMatch(winScript.command, /exit/);
      assert.equal(winScript.stopOnSettle, undefined);

      // Uninstall removes ONLY `t3-board` and keeps `dev` intact
      const removed = await uninstallT3BoardFromProjects(bridge);
      assert.deepEqual(removed, ["my-app"]);
      assert.deepEqual(
        bridge.mockProjects.find((p) => p.id === "proj_gh")!.scripts.map((s) => s.id),
        ["dev"],
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("auto-pairs via official t3 pair output and silently rotates near-expiry access tokens", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3-board-autopair-"));
    const authPath = join(tmp, "auth.json");
    let tokenCalls = 0;
    const seenSubjectTypes: string[] = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/.well-known/t3/environment")) {
        return new Response(JSON.stringify({ label: "Desktop", serverVersion: "0.1.16" }), { status: 200 });
      }
      if (url.endsWith("/oauth/token")) {
        tokenCalls++;
        const params = new URLSearchParams(String(init?.body ?? ""));
        seenSubjectTypes.push(params.get("subject_token_type") ?? "");
        return new Response(
          JSON.stringify({
            access_token: tokenCalls === 1 ? "t3_at_initial" : "t3_at_rotated",
            issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "orchestration:read orchestration:operate settings:write",
          }),
          { status: 200 },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    try {
      const ansiOutput = "\u001b[32mScan or open:\u001b[0m\n  http://127.0.0.1:3773/pair#token=boot_xyz\n";
      assert.equal(extractPairingUrlFromCliOutput(ansiOutput), "http://127.0.0.1:3773/pair#token=boot_xyz");

      const bridge = new LiveT3Bridge({
        authPath,
        fetchImpl: fakeFetch,
        autoPair: true,
        runPairCli: async () => ansiOutput,
      });

      // 1. Missing auth.json -> auto-pairs cleanly with zero copy-paste
      const initial = await bridge.ensureValidCredential();
      assert.equal(initial?.accessToken, "t3_at_initial");
      assert.ok(initial?.expiresAt);
      assert.equal(loadPairingCredential(authPath)?.accessToken, "t3_at_initial");

      // 2. Simulate near-expiry token -> rotates silently via access_token self-exchange!
      savePairingCredential(
        { ...initial!, expiresAt: new Date(Date.now() + 60_000).toISOString() },
        authPath,
      );
      const rotated = await bridge.ensureValidCredential();
      assert.equal(rotated?.accessToken, "t3_at_rotated");
      assert.deepEqual(seenSubjectTypes, [
        "urn:t3:params:oauth:token-type:environment-bootstrap",
        "urn:ietf:params:oauth:token-type:access_token",
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("runtime mode resolution fails closed", () => {
  it("refuses to launch when server.getConfig failed instead of falling back to full-access", () => {
    assert.throws(() => resolveRuntimeMode(null, "socket hang up"), /server\.getConfig failed: socket hang up/);
  });

  it("uses T3 Code's configured defaultRuntimeMode when present", () => {
    assert.equal(resolveRuntimeMode({ settings: { defaultRuntimeMode: "auto-accept-edits" } }, null), "auto-accept-edits");
  });

  it("defaults to approval-required (never full-access) when no runtime mode is configured", () => {
    assert.equal(resolveRuntimeMode({ settings: {} }, null), "approval-required");
    assert.equal(resolveRuntimeMode({}, null), "approval-required");
  });
});
