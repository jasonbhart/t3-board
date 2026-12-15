import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BoardMcpServer } from "../src/mcp/McpServer.ts";
import { MissionControl } from "../src/runtime/MissionControl.ts";
import { RuntimeStore } from "../src/runtime/RuntimeStore.ts";
import { MockWorktreeProvisioner } from "../src/runtime/WorktreeManager.ts";
import { BoardServer, loadOrCreateSessionToken, openPrivateLogFile, redactHubToken } from "../src/server/BoardServer.ts";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockT3Bridge } from "../src/t3/T3Bridge.ts";
import { MemoryTrackerAdapter } from "../src/tracker/MemoryTrackerAdapter.ts";

describe("BoardServer loopback auth + Streamable HTTP MCP + drag-and-drop API E2E", () => {
  it("enforces loopback, port-scoped cookies, URL token paste, expired redirect, MCP compliance, and reorder/state routes", async () => {
    const tracker = new MemoryTrackerAdapter({ seed: true });
    const runtime = new RuntimeStore(":memory:");
    const bridge = new MockT3Bridge();
    const worktrees = new MockWorktreeProvisioner();
    const control = new MissionControl({
      tracker,
      runtime,
      bridge,
      worktrees,
      projectDir: process.cwd(),
    });
    const mcp = new BoardMcpServer(control);
    const server = new BoardServer({ tracker, control, mcp });

    await assert.rejects(() => server.listen(0, "0.0.0.0"), /non-loopback/);

    const { port, url, authUrl } = await server.listen(0, "127.0.0.1");
    try {
      // 1. Unauthenticated GET / serves lock screen and NEVER leaks uiSessionToken!
      const lockRes = await fetch(url);
      assert.equal(lockRes.status, 200);
      assert.equal(lockRes.headers.get("referrer-policy"), "no-referrer");
      const lockHtml = await lockRes.text();
      assert.match(lockHtml, /Unlock T3 Board/);
      assert.equal(lockHtml.includes(server.uiSessionToken), false);

      // 2. Expired GET /auth?token=bad redirects cleanly to /?expired=1 (not raw JSON!)
      const expiredRes = await fetch(`${url}/auth?token=stale`, { redirect: "manual" });
      assert.equal(expiredRes.status, 302);
      assert.equal(expiredRes.headers.get("location"), "/?expired=1");

      // 3. POST /auth accepts a pasted full `/auth?token=...` URL!
      const postAuthRes = await fetch(`${url}/auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: authUrl }),
      });
      assert.equal(postAuthRes.status, 200);
      const setCookie = postAuthRes.headers.get("set-cookie") ?? "";
      assert.match(setCookie, new RegExp(`^t3_board_session_${port}=`));
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Lax/i);
      assert.match(setCookie, /Max-Age=/i);
      const cookiePair = setCookie.split(";")[0]!;

      // 4. Unauthenticated /api/* rejected; Cross-origin rejected
      assert.equal((await fetch(`${url}/api/board`)).status, 401);
      assert.equal((await fetch(`${url}/api/events`)).status, 401);
      assert.equal((await fetch(`${url}/api/board`, { headers: { Origin: "https://evil.example" } })).status, 403);

      // 5. Cookie unlocks GET / and drag-and-drop endpoints (/api/queue/reorder, /api/cards/:id/state)
      const boardRes = await fetch(`${url}/api/board`, { headers: { Cookie: cookiePair } });
      assert.equal(boardRes.status, 200);
      const boardData = (await boardRes.json()) as { readonly cards: readonly { readonly id: string; readonly lane: string }[] };
      const queueCards = boardData.cards.filter((c) => c.lane === "queue");
      assert.ok(queueCards.length >= 1);

      const reorderRes = await fetch(`${url}/api/queue/reorder`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ orderedCardIds: [...queueCards.map((c) => c.id)].reverse() }),
      });
      assert.equal(reorderRes.status, 200);

      const closeRes = await fetch(`${url}/api/cards/${encodeURIComponent(queueCards[0]!.id)}/state`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ state: "closed" }),
      });
      assert.equal(closeRes.status, 200);
      const closedCard = (await closeRes.json()) as { readonly lane: string };
      assert.equal(closedCard.lane, "done");

      // 5b. Inline reply & in-thread resume routes (/api/cards/:id/stop, /resume, /reply)
      const activeCardId = queueCards[1]!.id;
      const dispRes = await fetch(`${url}/api/cards/${encodeURIComponent(activeCardId)}/dispatch`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "plan" }),
      });
      assert.equal(dispRes.status, 200);
      const stopRes = await fetch(`${url}/api/cards/${encodeURIComponent(activeCardId)}/stop`, {
        method: "POST",
        headers: { Cookie: cookiePair },
      });
      assert.equal(stopRes.status, 200);
      const resumeRes = await fetch(`${url}/api/cards/${encodeURIComponent(activeCardId)}/resume`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ extraInstruction: "Keep going" }),
      });
      assert.equal(resumeRes.status, 200);
      const replyRes = await fetch(`${url}/api/cards/${encodeURIComponent(activeCardId)}/reply`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ message: "Looks good, continue" }),
      });
      assert.equal(replyRes.status, 200);
      assert.equal(bridge.sentMessages.length, 2);

      // 5c. Custom column CRUD, placement, and transition instructions routes
      const createLaneRes = await fetch(`${url}/api/lanes`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ label: "Backlog", anchor: "before_queue", onDrop: "park", instruction: "Review {{issue.key}}" }),
      });
      assert.equal(createLaneRes.status, 201);
      const createdLaneData = (await createLaneRes.json()) as {
        readonly lane: { readonly id: string; readonly label: string };
        readonly lanes: readonly { readonly id: string }[];
      };
      assert.equal(createdLaneData.lanes[0]?.id, createdLaneData.lane.id);

      const presetRes = await fetch(`${url}/api/lanes/preset`, {
        method: "POST",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ preset: "plan" }),
      });
      assert.equal(presetRes.status, 201);
      const presetData = (await presetRes.json()) as {
        readonly created: readonly { readonly id: string }[];
        readonly lanes: readonly { readonly id: string; readonly stageKind?: string | null }[];
      };
      assert.ok(presetData.lanes.some((l) => l.stageKind === "plan"));
      assert.equal(presetData.created.length, 1);

      // A stage column's artifactPath round-trips through PATCH and the lane list, and null clears it.
      const stageLaneUrl = `${url}/api/lanes/${encodeURIComponent(presetData.created[0]!.id)}`;
      const setPathRes = await fetch(stageLaneUrl, {
        method: "PATCH",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ artifactPath: "docs/plans/{date}-{slug}.md" }),
      });
      assert.equal(setPathRes.status, 200);
      const setPathData = (await setPathRes.json()) as {
        readonly lane: { readonly artifactPath: string | null };
        readonly lanes: readonly { readonly id: string; readonly artifactPath?: string | null }[];
      };
      assert.equal(setPathData.lane.artifactPath, "docs/plans/{date}-{slug}.md");
      assert.equal(
        setPathData.lanes.find((l) => l.id === presetData.created[0]!.id)?.artifactPath,
        "docs/plans/{date}-{slug}.md",
      );
      const clearPathRes = await fetch(stageLaneUrl, {
        method: "PATCH",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ artifactPath: null }),
      });
      assert.equal(((await clearPathRes.json()) as { lane: { artifactPath: string | null } }).lane.artifactPath, null);

      const instrRes = await fetch(`${url}/api/instructions`, {
        method: "PUT",
        headers: { Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ build: "Run tests before opening PR for {{issue.key}}" }),
      });
      assert.equal(instrRes.status, 200);

      const delLaneRes = await fetch(`${url}/api/lanes/${encodeURIComponent(createdLaneData.lane.id)}`, {
        method: "DELETE",
        headers: { Cookie: cookiePair },
      });
      assert.equal(delLaneRes.status, 200);

      // Deleting a stage column while its agent runs is a conflict (409), not a server error (AG10).
      const busy = await tracker.createIssue({ title: "Busy stage", body: "" });
      await control.dispatch(busy.id, "plan", { stageLaneId: presetData.created[0]!.id as `custom:${string}` });
      const busyDelRes = await fetch(stageLaneUrl, { method: "DELETE", headers: { Cookie: cookiePair } });
      assert.equal(busyDelRes.status, 409);
      assert.match(((await busyDelRes.json()) as { error: string }).error, /Stop the agent/);

      // 6. MCP Streamable HTTP compliance
      assert.equal((await fetch(`${url}/mcp`)).status, 405);
      const notifRes = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      });
      assert.equal(notifRes.status, 202);
      assert.equal(await notifRes.text(), "");

      const badCall = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "board_get_task", arguments: { stepToken: "wrong-token" } },
        }),
      });
      const badJson = (await badCall.json()) as {
        readonly result?: { readonly isError?: boolean; readonly content?: readonly { readonly text: string }[] };
      };
      assert.equal(badJson.result?.isError, true);
      assert.match(badJson.result?.content?.[0]?.text ?? "", /Unauthorized/);
    } finally {
      await server.close();
      runtime.close();
    }
  });
});

describe("hub daemon log hygiene", () => {
  it("creates the daemon log owner-only (0600) and tightens an existing world-readable log", { skip: process.platform === "win32" }, () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3-board-log-"));
    try {
      const logPath = join(tmp, "nested", "hub.log");
      closeSync(openPrivateLogFile(logPath));
      assert.equal(statSync(logPath).mode & 0o777, 0o600);
      assert.equal(statSync(join(tmp, "nested")).mode & 0o777, 0o700);

      chmodSync(logPath, 0o644);
      closeSync(openPrivateLogFile(logPath));
      assert.equal(statSync(logPath).mode & 0o777, 0o600);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("tightens state directories that already exist with loose permissions (an older version made them)", { skip: process.platform === "win32" }, () => {
    const tmp = mkdtempSync(join(tmpdir(), "t3-board-dirs-"));
    try {
      const stateDir = join(tmp, "state");
      const sessions = join(stateDir, "sessions");
      mkdirSync(sessions, { recursive: true, mode: 0o755 });
      chmodSync(stateDir, 0o755);
      chmodSync(sessions, 0o755);

      closeSync(openPrivateLogFile(join(stateDir, "hub.log")));
      assert.equal(statSync(stateDir).mode & 0o777, 0o700);

      loadOrCreateSessionToken("hub", 7840, sessions);
      assert.equal(statSync(sessions).mode & 0o777, 0o700);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("redacts the hub session token from URLs written to daemon output", () => {
    assert.equal(
      redactHubToken("http://127.0.0.1:7840/auth?token=s3cr3t_tok&project=acme%2Fapp"),
      "http://127.0.0.1:7840/auth?token=REDACTED&project=acme%2Fapp",
    );
  });
});

describe("MCP initialize", () => {
  it("reports the package version as serverInfo.version", async () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
    const mcp = new BoardMcpServer({} as never);
    const res = await mcp.handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} } as never);
    assert.equal((res.body as { result: { serverInfo: { version: string } } }).result.serverInfo.version, pkg.version);
  });
});

describe("POST /api/cards/:id/dispatch stage launch", () => {
  it("passes stageLaneId through and launches the stage", async () => {
    const tracker = new MemoryTrackerAdapter({ seed: false });
    const runtime = new RuntimeStore(":memory:");
    const bridge = new MockT3Bridge();
    const control = new MissionControl({
      tracker,
      runtime,
      bridge,
      worktrees: new MockWorktreeProvisioner(),
      projectDir: process.cwd(),
    });
    const server = new BoardServer({ tracker, control, mcp: new BoardMcpServer(control) });
    const { url, authUrl } = await server.listen(0, "127.0.0.1");
    try {
      const auth = await fetch(`${url}/auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: authUrl }),
      });
      const cookie = (auth.headers.get("set-cookie") ?? "").split(";")[0]!;
      const design = control.createStagePreset("design_plan").created.find((l) => l.stageKind === "design")!;
      const issue = await tracker.createIssue({ title: "S", body: "" });

      const res = await fetch(`${url}/api/cards/${encodeURIComponent(issue.id)}/dispatch`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "plan", stageLaneId: design.id, stageFeedback: "Keep it small" }),
      });
      assert.equal(res.status, 200);
      const exec = runtime.getExecution(issue.id);
      assert.equal(exec.stageLaneId, design.id);
      assert.equal(exec.stageKind, "design");
      assert.equal(exec.stageFeedback, "Keep it small");
      assert.match(bridge.launchedThreads.at(-1)!.prompt, /Ask one question at a time/);
    } finally {
      await server.close();
      runtime.close();
    }
  });
});

describe("stage move and artifact routes", () => {
  it("returns 409 with the consequence for a confirm drop, and serves artifact routes", async () => {
    const tracker = new MemoryTrackerAdapter({ seed: false });
    const runtime = new RuntimeStore(":memory:");
    const bridge = new MockT3Bridge();
    const control = new MissionControl({
      tracker,
      runtime,
      bridge,
      worktrees: new MockWorktreeProvisioner(),
      projectDir: process.cwd(),
    });
    const server = new BoardServer({ tracker, control, mcp: new BoardMcpServer(control) });
    const { url, authUrl } = await server.listen(0, "127.0.0.1");
    try {
      const auth = await fetch(`${url}/auth`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: authUrl }),
      });
      const cookie = (auth.headers.get("set-cookie") ?? "").split(";")[0]!;
      const post = (path: string, body: unknown) =>
        fetch(`${url}${path}`, {
          method: "POST",
          headers: { Cookie: cookie, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      const created = control.createStagePreset("design_plan").created;
      const design = created.find((l) => l.stageKind === "design")!;
      const plan = created.find((l) => l.stageKind === "plan")!;
      const issue = await tracker.createIssue({ title: "S", body: "" });
      runtime.setCardPlacement(tracker.scope, issue.id, design.id);
      const spec = runtime.insertArtifact({
        scope: tracker.scope,
        cardId: issue.id,
        laneId: design.id,
        stageKind: "design",
        markdown: "SPEC",
        source: "agent",
        feedback: null,
        threadId: null,
        threadUrl: null,
        upstreamArtifactId: null,
      });
      const cardPath = `/api/cards/${encodeURIComponent(issue.id)}`;

      const listRes = await fetch(`${url}${cardPath}/artifacts`, { headers: { Cookie: cookie } });
      assert.equal(listRes.status, 200);
      const listed = (await listRes.json()) as { artifacts: { id: string; stale: boolean; laneLabel: string }[] };
      assert.equal(listed.artifacts[0]?.id, spec.id);
      assert.equal(listed.artifacts[0]?.laneLabel, design.label);

      const viewedRes = await post(`/api/artifacts/${spec.id}/viewed`, {});
      assert.equal(viewedRes.status, 200);
      assert.deepEqual(await viewedRes.json(), { ok: true });

      const moveRes = await post(`${cardPath}/move`, { laneId: plan.id });
      assert.equal(moveRes.status, 409);
      const conflict = (await moveRes.json()) as { error: string; consequence: { kind: string; confirm: boolean } };
      assert.equal(conflict.consequence.kind, "launch_stage");
      assert.equal(conflict.consequence.confirm, true);
      assert.equal(typeof conflict.error, "string");
      assert.equal(bridge.launchedThreads.length, 0);

      const confirmedRes = await post(`${cardPath}/move`, { laneId: plan.id, confirmed: true });
      assert.equal(confirmedRes.status, 200);
      const moved = (await confirmedRes.json()) as { consequence: { kind: string } };
      assert.equal(moved.consequence.kind, "launch_stage");
      assert.equal(bridge.launchedThreads.length, 1);

      const badApprove = await post(`/api/artifacts/${spec.id}/approve`, { expectedRevision: 7 });
      assert.equal(badApprove.status, 409);

      const unknownRevise = await post(`/api/artifacts/art_nope/revise`, { expectedRevision: 1, feedback: "f" });
      assert.equal(unknownRevise.status, 404);
      const badRevise = await post(`/api/artifacts/${spec.id}/revise`, { expectedRevision: 1 });
      assert.equal(badRevise.status, 400);
      const busyRevise = await post(`/api/artifacts/${spec.id}/revise`, { expectedRevision: 1, feedback: "f" });
      assert.equal(busyRevise.status, 409);
      await control.stop(issue.id);
      const reviseRes = await post(`/api/artifacts/${spec.id}/revise`, { expectedRevision: 1, feedback: "tighten" });
      assert.equal(reviseRes.status, 200);
      const revised = (await reviseRes.json()) as { card: { displayLane: string; execution: { stageFeedback: string } } };
      assert.equal(revised.card.displayLane, design.id);
      assert.equal(revised.card.execution.stageFeedback, "tighten");
    } finally {
      await server.close();
      runtime.close();
    }
  });
});
