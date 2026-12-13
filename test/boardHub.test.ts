import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardMcpServer } from "../src/mcp/McpServer.ts";
import { BoardHub } from "../src/runtime/BoardHub.ts";
import { MissionControl } from "../src/runtime/MissionControl.ts";
import { RuntimeStore } from "../src/runtime/RuntimeStore.ts";
import { MockWorktreeProvisioner } from "../src/runtime/WorktreeManager.ts";
import { BoardServer } from "../src/server/BoardServer.ts";
import { MockT3Bridge } from "../src/t3/T3Bridge.ts";
import { MemoryTrackerAdapter } from "../src/tracker/MemoryTrackerAdapter.ts";

describe("BoardHub multi-project concurrency & global MCP routing", () => {
  it("runs multiple isolated projects behind one port + one global /mcp and routes stepTokens cleanly", async () => {
    const hub = new BoardHub({ registryPath: null });

    const makeProject = (scope: string) => {
      const runtime = new RuntimeStore(":memory:");
      const tracker = new MemoryTrackerAdapter({ scope, seed: false });
      const bridge = new MockT3Bridge();
      const worktrees = new MockWorktreeProvisioner();
      const control = new MissionControl({
        tracker,
        runtime,
        bridge,
        worktrees,
        projectDir: process.cwd(),
      });
      hub.registerManagedProject({
        info: {
          id: scope,
          name: scope,
          kind: "memory",
          projectDir: process.cwd(),
          addedAt: new Date().toISOString(),
        },
        runtime,
        tracker,
        control,
        ownsRuntime: true,
      });
      return { runtime, tracker, bridge, control };
    };

    const projA = makeProject("acme/frontend");
    const projB = makeProject("acme/backend");

    const issueA = await projA.tracker.createIssue({ title: "Fix CSS grid", body: "Frontend issue" });
    const issueB = await projB.tracker.createIssue({ title: "Fix SQL index", body: "Backend issue" });

    const mcp = new BoardMcpServer(hub);
    const server = new BoardServer({ hub, mcp });
    const { url, authUrl } = await server.listen(0, "127.0.0.1");

    try {
      // 1. Single `/auth?token=...&project=acme/backend` unlocks BOTH projects and redirects to ?project=acme/backend
      const authRes = await fetch(`${authUrl}&project=${encodeURIComponent("acme/backend")}`, {
        redirect: "manual",
      });
      assert.equal(authRes.status, 302);
      assert.equal(authRes.headers.get("location"), "/?project=acme%2Fbackend");
      const cookie = (authRes.headers.get("set-cookie") ?? "").split(";")[0]!;

      // 2. GET /api/board?project=... returns strictly that project's cards + full projects list
      const boardA = (await (
        await fetch(`${url}/api/board?project=${encodeURIComponent("acme/frontend")}`, { headers: { Cookie: cookie } })
      ).json()) as {
        readonly project: { readonly id: string };
        readonly projects: readonly { readonly id: string }[];
        readonly cards: readonly { readonly id: string; readonly title: string }[];
      };
      assert.equal(boardA.project.id, "acme/frontend");
      assert.equal(boardA.projects.length, 2);
      assert.deepEqual(boardA.cards.map((c) => c.title), ["Fix CSS grid"]);

      const boardB = (await (
        await fetch(`${url}/api/board?project=${encodeURIComponent("acme/backend")}`, { headers: { Cookie: cookie } })
      ).json()) as {
        readonly project: { readonly id: string };
        readonly cards: readonly { readonly id: string; readonly title: string }[];
      };
      assert.equal(boardB.project.id, "acme/backend");
      assert.deepEqual(boardB.cards.map((c) => c.title), ["Fix SQL index"]);

      // 3. Dispatch concurrent agents in BOTH projects and route BOTH through the SINGLE `/mcp` endpoint!
      const runA = await projA.control.dispatch(issueA.id, "plan");
      const runB = await projB.control.dispatch(issueB.id, "build");

      const callMcp = async (name: string, args: Record<string, unknown>) => {
        const res = await fetch(`${url}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        return (await res.json()) as {
          readonly result: { readonly isError?: boolean; readonly structuredContent?: Record<string, unknown> };
        };
      };

      const taskA = await callMcp("board_get_task", { stepToken: runA.stepToken });
      const taskB = await callMcp("board_get_task", { stepToken: runB.stepToken });
      assert.equal((taskA.result.structuredContent?.["card"] as { readonly scope: string }).scope, "acme/frontend");
      assert.equal((taskB.result.structuredContent?.["card"] as { readonly scope: string }).scope, "acme/backend");

      // Report completion for Project A via global `/mcp`
      const repA = await callMcp("board_report_status", {
        stepToken: runA.stepToken,
        status: "plan_ready",
        summary: "CSS plan ready",
        idempotencyKey: "css-plan-1",
        planMarkdown: "1. Update grid-template-columns",
      });
      assert.equal(repA.result.isError, undefined);
      assert.equal(repA.result.structuredContent?.["applied"], true);

      // Idempotent retry on Project A still routes through global `/mcp` after token revocation!
      const replayA = await callMcp("board_report_status", {
        stepToken: runA.stepToken,
        status: "plan_ready",
        summary: "CSS plan ready",
        idempotencyKey: "css-plan-1",
        planMarkdown: "1. Update grid-template-columns",
      });
      assert.equal(replayA.result.structuredContent?.["replayed"], true);

      // Project B's running agent is completely unaffected; deleting Project B while running MUST fail!
      const delBusy = await fetch(`${url}/api/projects/${encodeURIComponent("acme/backend")}`, {
        method: "DELETE",
        headers: { Cookie: cookie },
      });
      assert.equal(delBusy.status, 409);

      // Stop Project B -> now DELETE succeeds cleanly!
      await projB.control.stop(issueB.id);
      const delOk = await fetch(`${url}/api/projects/${encodeURIComponent("acme/backend")}`, {
        method: "DELETE",
        headers: { Cookie: cookie },
      });
      assert.equal(delOk.status, 200);

      // Runtime POST /api/projects adds a new project live
      const addRes = await fetch(`${url}/api/projects`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ tracker: "memory", scope: "acme/mobile" }),
      });
      assert.equal(addRes.status, 201);
      const added = (await addRes.json()) as { readonly project: { readonly id: string } };
      assert.equal(added.project.id, "acme/mobile");
    } finally {
      await server.close();
      hub.close();
    }
  });
});

describe("BoardHub project registry persistence", () => {
  it("does not overwrite persisted projects when a primary project is registered before hydration (cold start)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3-board-registry-"));
    const registryPath = join(tmp, "projects.json");
    const dirs = ["one", "two", "primary"].map((name) => {
      const dir = join(tmp, name);
      mkdirSync(dir);
      return dir;
    });
    writeFileSync(
      registryPath,
      JSON.stringify({
        projects: [
          { id: "acme/one", name: "acme/one", kind: "github", projectDir: dirs[0], owner: "acme", repo: "one", addedAt: "2026-01-01T00:00:00.000Z" },
          { id: "acme/two", name: "acme/two", kind: "github", projectDir: dirs[1], owner: "acme", repo: "two", addedAt: "2026-01-01T00:00:00.000Z" },
        ],
      }),
    );
    // GitHub-tracker projects need a token to construct; CI has no `gh` login. eagerSync is off, so no network.
    const prevToken = process.env["GITHUB_TOKEN"];
    process.env["GITHUB_TOKEN"] = "gho_test_dummy";
    const hub = new BoardHub({ registryPath, boardsDir: join(tmp, "boards") });
    try {
      // cli `serve` registers the primary project first (and that persists), then hydrates the registry.
      hub.addProject({ projectDir: dirs[2]!, tracker: "github", repo: "acme/primary", eagerSync: false });
      hub.loadPersistedProjects();

      const onDisk = (JSON.parse(readFileSync(registryPath, "utf8")) as { projects: { id: string }[] }).projects
        .map((p) => p.id)
        .sort();
      assert.deepEqual(onDisk, ["acme/one", "acme/primary", "acme/two"]);
    } finally {
      hub.close();
      rmSync(tmp, { recursive: true, force: true });
      if (prevToken === undefined) delete process.env["GITHUB_TOKEN"];
      else process.env["GITHUB_TOKEN"] = prevToken;
    }
  });

  it("keeps projects it could not load, keeps addedAt, and drops an entry only when the project is removed", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3-board-registry-"));
    const registryPath = join(tmp, "projects.json");
    const present = join(tmp, "present");
    mkdirSync(present);
    const missing = join(tmp, "missing-checkout");
    const added = "2026-01-01T00:00:00.000Z";
    writeFileSync(
      registryPath,
      JSON.stringify({
        projects: [
          { id: "acme/gone", name: "acme/gone", kind: "github", projectDir: missing, owner: "acme", repo: "gone", addedAt: added },
          { id: "acme/here", name: "acme/here", kind: "github", projectDir: present, owner: "acme", repo: "here", addedAt: added },
        ],
      }),
    );
    const prevToken = process.env["GITHUB_TOKEN"];
    process.env["GITHUB_TOKEN"] = "gho_test_dummy";
    const hub = new BoardHub({ registryPath, boardsDir: join(tmp, "boards") });
    const readDisk = () =>
      (JSON.parse(readFileSync(registryPath, "utf8")) as { projects: { id: string; addedAt: string }[] }).projects;
    try {
      hub.loadPersistedProjects();
      // Any later write (here: adding a project) must not erase the checkout that was missing at startup.
      const extra = join(tmp, "extra");
      mkdirSync(extra);
      hub.addProject({ projectDir: extra, tracker: "github", repo: "acme/extra", eagerSync: false });
      assert.deepEqual(readDisk().map((p) => p.id).sort(), ["acme/extra", "acme/gone", "acme/here"]);
      assert.equal(readDisk().find((p) => p.id === "acme/here")?.addedAt, added);

      await hub.removeProject("acme/here");
      assert.deepEqual(readDisk().map((p) => p.id).sort(), ["acme/extra", "acme/gone"]);
    } finally {
      hub.close();
      rmSync(tmp, { recursive: true, force: true });
      if (prevToken === undefined) delete process.env["GITHUB_TOKEN"];
      else process.env["GITHUB_TOKEN"] = prevToken;
    }
  });
});
