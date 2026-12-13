import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MissionControl } from "../src/runtime/MissionControl.ts";
import { RuntimeStore } from "../src/runtime/RuntimeStore.ts";
import { MockWorktreeProvisioner } from "../src/runtime/WorktreeManager.ts";
import { MockT3Bridge, T3LaunchTimeoutError } from "../src/t3/T3Bridge.ts";
import { MemoryTrackerAdapter } from "../src/tracker/MemoryTrackerAdapter.ts";

function setup(opts?: { reconcileGraceMs?: number }) {
  const tracker = new MemoryTrackerAdapter({ seed: false });
  const runtime = new RuntimeStore(":memory:");
  const bridge = new MockT3Bridge();
  const worktrees = new MockWorktreeProvisioner();
  const control = new MissionControl({
    tracker,
    runtime,
    bridge,
    worktrees,
    projectDir: process.cwd(),
    ...(opts?.reconcileGraceMs !== undefined ? { reconcileGraceMs: opts.reconcileGraceMs } : {}),
  });
  return { tracker, runtime, bridge, worktrees, control };
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("execution ownership races", () => {
  it("Stop during launch holds the card in `stopping` so no second run can start until the late thread is dealt with", async () => {
    const { tracker, runtime, bridge, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Stop mid-launch", body: "x" });
      bridge.launchDelayMs = 60;
      const launch = control.dispatch(issue.id, "build");
      await tick(15);

      const stopped = await control.stop(issue.id);
      assert.equal(stopped.execution.status, "stopping");
      await assert.rejects(() => control.dispatch(issue.id, "build"), /already has an active step \(stopping\)/);

      await assert.rejects(() => launch, /cancelled before startup completed/);
      assert.equal(bridge.stoppedThreadIds.length, 1);
      const after = runtime.getExecution(issue.id);
      assert.equal(after.status, "stopped");
      assert.equal(after.activeThreadId, bridge.stoppedThreadIds[0]);
    } finally {
      runtime.close();
    }
  });

  it("Stop during worktree provisioning (before any thread exists) still settles to `stopped`", async () => {
    const { tracker, runtime, worktrees, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Stop mid-provision", body: "x" });
      worktrees.provisionDelayMs = 60;
      const launch = control.dispatch(issue.id, "build");
      await tick(15);
      await control.stop(issue.id);
      await assert.rejects(() => launch, /cancelled before thread startup/);
      assert.equal(runtime.getExecution(issue.id).status, "stopped");
    } finally {
      runtime.close();
    }
  });

  it("a card waiting for input refuses a new run (it would silently abandon the waiting thread)", async () => {
    const { tracker, runtime, bridge, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Waiting agent", body: "x" });
      const run = await control.dispatch(issue.id, "build");
      bridge.threadStatuses.set(run.card.execution.activeThreadId!, "waiting_input");
      await control.syncNow();
      assert.equal(runtime.getExecution(issue.id).status, "needs_you");

      await assert.rejects(() => control.dispatch(issue.id, "build"), /waiting for your input/);
      assert.equal(bridge.launchedThreads.length, 1);
    } finally {
      runtime.close();
    }
  });

  it("Return to Queue on a waiting card stops its thread first", async () => {
    const { tracker, runtime, bridge, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Waiting agent dismissed", body: "x" });
      const run = await control.dispatch(issue.id, "build");
      const threadId = run.card.execution.activeThreadId!;
      bridge.threadStatuses.set(threadId, "waiting_input");
      await control.syncNow();

      const dismissed = await control.dismissCard(issue.id);
      assert.deepEqual(bridge.stoppedThreadIds, [threadId]);
      assert.equal(dismissed.execution.status, "idle");
    } finally {
      runtime.close();
    }
  });

  it("does not mark a just-started run stopped when T3 briefly reports the thread idle", async () => {
    const { tracker, runtime, bridge, control } = setup({ reconcileGraceMs: 60_000 });
    try {
      const issue = await tracker.createIssue({ title: "Fresh run", body: "x" });
      const run = await control.dispatch(issue.id, "build");
      bridge.threadStatuses.set(run.card.execution.activeThreadId!, "idle");
      await control.syncNow();
      assert.equal(runtime.getExecution(issue.id).status, "running");
    } finally {
      runtime.close();
    }
  });

  it("still marks a run stopped once it has been idle past the grace window", async () => {
    const { tracker, runtime, bridge, control } = setup({ reconcileGraceMs: 0 });
    try {
      const issue = await tracker.createIssue({ title: "Finished run", body: "x" });
      const run = await control.dispatch(issue.id, "build");
      bridge.threadStatuses.set(run.card.execution.activeThreadId!, "idle");
      await control.syncNow();
      assert.equal(runtime.getExecution(issue.id).status, "stopped");
    } finally {
      runtime.close();
    }
  });

  it("a launch that times out is quarantined as orphaned (the thread may exist), not failed", async () => {
    const { tracker, runtime, bridge, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Slow T3", body: "x" });
      bridge.failNextLaunchWithError = new T3LaunchTimeoutError("T3 WS RPC orchestration.launchThread timed out.");
      await assert.rejects(() => control.dispatch(issue.id, "build"), /timed out/);
      const exec = runtime.getExecution(issue.id);
      assert.equal(exec.status, "orphaned");
      assert.match(exec.summary ?? "", /may still have started/);
      await assert.rejects(() => control.dispatch(issue.id, "build"), /orphaned thread/);

      // Confirming Stop with no known thread id releases the card.
      const stopped = await control.stop(issue.id);
      assert.equal(stopped.execution.status, "stopped");
    } finally {
      runtime.close();
    }
  });
});

describe("stop racing a launch that times out", () => {
  it("stays orphaned (the thread may exist) instead of settling to stopped", async () => {
    const { tracker, runtime, bridge, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Stop + timeout", body: "x" });
      bridge.launchDelayMs = 60;
      bridge.failNextLaunchWithError = new T3LaunchTimeoutError("T3 WS RPC orchestration.launchThread timed out.");
      const launch = control.dispatch(issue.id, "build");
      await tick(15);
      await control.stop(issue.id);
      await assert.rejects(() => launch, /timed out/);
      assert.equal(runtime.getExecution(issue.id).status, "orphaned");
    } finally {
      runtime.close();
    }
  });
});

describe("Fix PR on pull requests from forks", () => {
  it("refuses with a clear message instead of failing to fetch a branch that is not on origin", async () => {
    const { tracker, runtime, worktrees, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Fork PR", body: "x" });
      tracker.attachPullRequest(issue.id, {
        id: "PR_fork",
        number: 77,
        repository: tracker.scope,
        url: "https://github.com/demo/t3-board/pull/77",
        title: "fix from a fork",
        state: "open",
        isDraft: false,
        isClosingPr: true,
        isFork: true,
        headRef: "patch-1",
        headSha: "abcdef0123456789",
        checksState: "failing",
        reviewState: "pending",
        mergeable: "mergeable",
      });
      await assert.rejects(() => control.dispatch(issue.id, "fix", { targetPrId: "PR_fork" }), /from a fork/);
      assert.equal(worktrees.provisioned.length, 0);
      assert.equal(runtime.getExecution(issue.id).status, "idle");
    } finally {
      runtime.close();
    }
  });
});

describe("pressing Stop twice during a launch", () => {
  it("keeps the card in `stopping` so no second run can start while the first thread is coming up", async () => {
    const { tracker, runtime, bridge, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Double stop", body: "x" });
      bridge.launchDelayMs = 60;
      const launch = control.dispatch(issue.id, "build");
      await tick(15);
      await control.stop(issue.id);
      const second = await control.stop(issue.id);
      assert.equal(second.execution.status, "stopping");
      await assert.rejects(() => control.dispatch(issue.id, "build"), /already has an active step \(stopping\)/);
      await assert.rejects(() => launch, /cancelled before startup completed/);
      assert.equal(runtime.getExecution(issue.id).status, "stopped");
      assert.equal(bridge.launchedThreads.length, 1);
    } finally {
      runtime.close();
    }
  });

  it("a launch timeout after a double Stop still ends orphaned", async () => {
    const { tracker, runtime, bridge, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Double stop + timeout", body: "x" });
      bridge.launchDelayMs = 60;
      bridge.failNextLaunchWithError = new T3LaunchTimeoutError("T3 WS RPC orchestration.launchThread timed out.");
      const launch = control.dispatch(issue.id, "build");
      await tick(15);
      await control.stop(issue.id);
      await control.stop(issue.id);
      await assert.rejects(() => launch, /timed out/);
      assert.equal(runtime.getExecution(issue.id).status, "orphaned");
    } finally {
      runtime.close();
    }
  });

  it("a card left `stopping` with no launch in flight (e.g. after a restart) can still be stopped", async () => {
    const { tracker, runtime, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Stuck stopping", body: "x" });
      runtime.claimStep({ scope: tracker.scope, cardId: issue.id, mode: "build" });
      runtime.beginStop(tracker.scope, issue.id);
      const res = await control.stop(issue.id);
      assert.equal(res.execution.status, "stopped");
    } finally {
      runtime.close();
    }
  });
});

describe("reopening an issue whose closing PR is merged", () => {
  it("refuses before touching GitHub, because the card would stay in Done", async () => {
    const { tracker, runtime, control } = setup();
    try {
      const issue = await tracker.createIssue({ title: "Shipped", body: "x" });
      tracker.attachPullRequest(issue.id, {
        id: "PR_merged",
        number: 12,
        repository: tracker.scope,
        url: "https://github.com/demo/t3-board/pull/12",
        title: "the fix",
        state: "merged",
        isDraft: false,
        isClosingPr: true,
        headRef: "fix",
        headSha: "abcdef0123456789",
        checksState: "passing",
        reviewState: "approved",
        mergeable: "unknown",
      });
      tracker.closeIssue(issue.id);
      await assert.rejects(() => control.setIssueState(issue.id, "open"), /#12 is merged/);
      assert.equal((await tracker.getIssue(issue.id))?.state, "closed");
    } finally {
      runtime.close();
    }
  });
});
