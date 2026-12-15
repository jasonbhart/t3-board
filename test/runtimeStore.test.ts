import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildOrderedBoardLanes } from "../src/domain/stages.ts";
import type { TrackerIssue } from "../src/domain/types.ts";
import { RuntimeStore } from "../src/runtime/RuntimeStore.ts";

const SCOPE = "acme/app";

function issue(number: number): TrackerIssue {
  return {
    id: `I_${number}`,
    repoNodeId: "R_1",
    number,
    key: `#${number}`,
    tracker: "github",
    scope: SCOPE,
    url: null,
    title: `Issue ${number}`,
    body: "",
    state: "open",
    labels: [],
    assignees: [],
    projectStatus: null,
    parentKey: null,
    subIssueProgress: null,
    dependencyStatus: "verified",
    dependenciesCheckedAt: null,
    dependencies: [],
    pullRequests: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

describe("RuntimeStore snapshot pinning", () => {
  it("keeps an idle card parked in a custom column when it falls out of the fetched sync window", () => {
    const store = new RuntimeStore(":memory:");
    try {
      store.saveSnapshot(SCOPE, [issue(1), issue(2)], {});
      const lane = store.createCustomLane(SCOPE, { label: "Waiting on Client", onDrop: "park" });
      store.setCardPlacement(SCOPE, "I_1", lane.id);

      // Next sync's top-N window no longer contains #1 (older, not recently updated).
      store.saveSnapshot(SCOPE, [issue(2)], { preserveIds: new Set(store.listActiveCardIds(SCOPE)) });

      assert.deepEqual(store.loadSnapshot(SCOPE).map((i) => i.key).sort(), ["#1", "#2"]);
    } finally {
      store.close();
    }
  });
});

describe("stage columns schema", () => {
  it("createStagePreset(design_plan) creates ordered Design and Plan stage lanes", () => {
    const store = new RuntimeStore(":memory:");
    try {
      const lanes = store.createStagePreset(SCOPE, "design_plan");
      assert.equal(lanes.length, 2);
      assert.deepEqual(lanes.map((l) => l.stageKind), ["design", "plan"]);
      assert.deepEqual(lanes.map((l) => l.label), ["Design", "Plan"]);
      for (const l of lanes) {
        assert.equal(l.anchor, "after_queue");
        assert.equal(l.onDrop, "plan");
      }
      assert.ok(lanes[0]!.position < lanes[1]!.position);
      assert.equal(store.listCustomLanes(SCOPE).length, 2);
    } finally {
      store.close();
    }
  });

  it("design_plan needs 2 free slots and creates nothing otherwise; plan still fits", () => {
    const store = new RuntimeStore(":memory:");
    try {
      for (let i = 0; i < 5; i++) store.createCustomLane(SCOPE, { label: `Lane ${i}` });
      assert.throws(() => store.createStagePreset(SCOPE, "design_plan"), /Needs 2 free columns/);
      assert.equal(store.listCustomLanes(SCOPE).length, 5);
      const plan = store.createStagePreset(SCOPE, "plan");
      assert.equal(plan.length, 1);
      assert.equal(plan[0]!.stageKind, "plan");
    } finally {
      store.close();
    }
  });

  it("restricts stage lanes to after Queue and forbids moving or changing onDrop", () => {
    const store = new RuntimeStore(":memory:");
    try {
      assert.throws(
        () => store.createCustomLane(SCOPE, { label: "P", stageKind: "plan", anchor: "before_done" }),
        /after Queue/,
      );
      const lane = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan", onDrop: "build" });
      assert.equal(lane.onDrop, "plan");
      assert.throws(() => store.updateCustomLane(SCOPE, lane.id, { anchor: "before_queue" }));
      assert.throws(() => store.updateCustomLane(SCOPE, lane.id, { onDrop: "park" }));
      const updated = store.updateCustomLane(SCOPE, lane.id, { artifactPath: "docs/{{issue.key}}.md" });
      assert.equal(updated.artifactPath, "docs/{{issue.key}}.md");
    } finally {
      store.close();
    }
  });

  it("validates artifact paths", () => {
    const store = new RuntimeStore(":memory:");
    try {
      assert.throws(
        () => store.createCustomLane(SCOPE, { label: "A", stageKind: "plan", artifactPath: "../x.md" }),
        /artifact path/,
      );
      assert.throws(
        () => store.createCustomLane(SCOPE, { label: "A", stageKind: "plan", artifactPath: "/abs/x.md" }),
        /artifact path/,
      );
      store.createCustomLane(SCOPE, { label: "A", stageKind: "design", artifactPath: "docs/a.md" });
      assert.throws(
        () => store.createCustomLane(SCOPE, { label: "B", stageKind: "plan", artifactPath: "docs/a.md" }),
        /artifact path/,
      );
      const b = store.createCustomLane(SCOPE, { label: "B", stageKind: "plan", artifactPath: "docs/b.md" });
      assert.throws(() => store.updateCustomLane(SCOPE, b.id, { artifactPath: "docs/a.md" }), /artifact path/);
      assert.throws(
        () => store.updateCustomLane(SCOPE, b.id, { artifactPath: "docs/./a.md" }),
        /another stage column already uses this path/,
      );
      assert.throws(
        () => store.updateCustomLane(SCOPE, b.id, { artifactPath: "docs/.Git/x.md" }),
        /\.git/,
      );
    } finally {
      store.close();
    }
  });

  it("carries stageKind through buildOrderedBoardLanes and defaults to null", () => {
    const store = new RuntimeStore(":memory:");
    try {
      const plain = store.createCustomLane(SCOPE, { label: "Plain" });
      assert.equal(plain.stageKind, null);
      assert.equal(plain.artifactPath, null);
      const stage = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan" });
      const view = buildOrderedBoardLanes(store.listCustomLanes(SCOPE));
      assert.equal(view.find((l) => l.id === stage.id)?.stageKind, "plan");
      assert.equal(view.find((l) => l.id === plain.id)?.stageKind, null);
      const read = store.getCustomLane(SCOPE, plain.id);
      assert.equal(read?.stageKind, null);
      assert.equal(read?.artifactPath, null);
    } finally {
      store.close();
    }
  });

  it("new cards have null stage execution fields", () => {
    const store = new RuntimeStore(":memory:");
    try {
      const exec = store.getExecution("I_new");
      assert.equal(exec.stageLaneId, null);
      assert.equal(exec.stageKind, null);
      assert.equal(exec.stageUpstreamArtifactId, null);
      assert.equal(exec.stageFeedback, null);
    } finally {
      store.close();
    }
  });

  it("backfills legacy PR report times once, without reviving them after a later update", () => {
    const dir = mkdtempSync(join(tmpdir(), "t3board-"));
    try {
      const file = join(dir, "rt.db");
      new RuntimeStore(file).close();
      const legacy = new DatabaseSync(file);
      legacy.exec("ALTER TABLE card_execution DROP COLUMN reported_pr_at");
      const reported = "2025-01-01T00:00:00Z";
      legacy.prepare("INSERT INTO card_execution (card_id, reported_pr_url, updated_at) VALUES (?, ?, ?)")
        .run("I_1", "https://github.com/acme/app/pull/7", reported);
      legacy.close();
      const migrated = new RuntimeStore(file);
      assert.equal(migrated.clearWorktreeMetadata("I_1").reportedPrAt, reported);
      migrated.close();
      const reopened = new RuntimeStore(file);
      assert.equal(reopened.getExecution("I_1").reportedPrAt, reported);
      assert.equal(reopened.dismissToQueue("I_1").reportedPrAt, null);
      reopened.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrating a database file twice is idempotent", () => {
    const dir = mkdtempSync(join(tmpdir(), "t3board-"));
    try {
      const file = join(dir, "rt.db");
      new RuntimeStore(file).close();
      assert.doesNotThrow(() => new RuntimeStore(file).close());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("RuntimeStore artifacts", () => {
  const base = {
    scope: SCOPE,
    cardId: "I_1",
    laneId: "custom:plan" as const,
    stageKind: "plan" as const,
    markdown: "# plan",
    source: "agent" as const,
    feedback: null,
    threadId: null,
    threadUrl: null,
    upstreamArtifactId: null,
  };

  it("increments revisions per card and lane", () => {
    const store = new RuntimeStore(":memory:");
    const a = store.insertArtifact(base);
    const b = store.insertArtifact(base);
    const other = store.insertArtifact({ ...base, laneId: "custom:design", stageKind: "design" });
    assert.deepEqual([a.revision, b.revision, other.revision], [1, 2, 1]);
    assert.equal(store.listArtifacts("I_1").length, 3);
    assert.equal(store.listArtifactsForScope(SCOPE).get("I_1")?.length, 3);
    assert.equal(store.getArtifact(b.id)?.revision, 2);
    store.close();
  });

  it("only approves the latest revision with a matching expected revision", () => {
    const store = new RuntimeStore(":memory:");
    const a = store.insertArtifact(base);
    const b = store.insertArtifact(base);
    assert.throws(() => store.setArtifactApproved(a.id, 1), /latest/);
    assert.throws(() => store.setArtifactApproved(b.id, 1), /expected v1/);
    const approved = store.setArtifactApproved(b.id, 2);
    assert.notEqual(approved.approvedAt, null);
    store.close();
  });

  it("keeps the first viewed_at on repeated views", async () => {
    const store = new RuntimeStore(":memory:");
    const a = store.insertArtifact(base);
    assert.equal(store.markArtifactViewed(a.id), true);
    const first = store.getArtifact(a.id)?.viewedAt;
    assert.notEqual(first, null);
    await new Promise((r) => setTimeout(r, 5));
    store.markArtifactViewed(a.id);
    assert.equal(store.getArtifact(a.id)?.viewedAt, first);
    assert.equal(store.markArtifactViewed("missing"), false);
    store.close();
  });
});

describe("RuntimeStore stage claims and reports", () => {
  function report(store: RuntimeStore, cardId: string, stepId: string, token: string, md = "# out") {
    return store.recordStepReport({
      cardId,
      stepId,
      rawToken: token,
      idempotencyKey: `k_${stepId}`,
      payloadHash: "h",
      responseJson: "{}",
      nextStatus: "plan_ready",
      summary: "done",
      planMarkdown: md,
    });
  }
  function stop(store: RuntimeStore, cardId: string, stepId: string): void {
    store.beginStop(SCOPE, cardId);
    store.finishStop(cardId, stepId, "stopped", "Stopped");
  }

  it("places on a stage claim and clears on a non-stage claim", () => {
    const store = new RuntimeStore(":memory:");
    const lane = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan" });
    const claim = store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan", stageLaneId: lane.id });
    assert.equal(store.getCardPlacement(SCOPE, "I_1"), lane.id);
    const ex = store.getExecution("I_1");
    assert.equal(ex.stageLaneId, lane.id);
    assert.equal(ex.stageKind, "plan");
    store.attachLaunchedThread("I_1", claim.stepId, "thr_1", null);
    report(store, "I_1", claim.stepId, claim.stepToken);
    store.resetAfterMove("I_1");
    store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "build" });
    assert.equal(store.getCardPlacement(SCOPE, "I_1"), null);
    assert.equal(store.getExecution("I_1").stageLaneId, null);
    store.close();
  });

  it("rejects stage claims for non-plan mode or unknown stage lanes", () => {
    const store = new RuntimeStore(":memory:");
    const stage = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan" });
    const plain = store.createCustomLane(SCOPE, { label: "Plain" });
    assert.throws(() => store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "build", stageLaneId: stage.id }));
    assert.throws(() => store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan", stageLaneId: plain.id }));
    assert.throws(() => store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan", stageLaneId: "custom:nope" }));
    assert.equal(store.getExecution("I_1").status, "idle");
    store.close();
  });

  it("stage plan_ready inserts an artifact and leaves plan fields alone", () => {
    const store = new RuntimeStore(":memory:");
    const lane = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan" });
    const claim = store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan", stageLaneId: lane.id, stageFeedback: "more" });
    store.attachLaunchedThread("I_1", claim.stepId, "thr_1", "http://t/thr_1");
    report(store, "I_1", claim.stepId, claim.stepToken);
    const arts = store.listArtifacts("I_1");
    assert.equal(arts.length, 1);
    assert.equal(arts[0]!.revision, 1);
    assert.equal(arts[0]!.threadId, "thr_1");
    assert.equal(arts[0]!.threadUrl, "http://t/thr_1");
    assert.equal(arts[0]!.feedback, "more");
    assert.equal(arts[0]!.stageKind, "plan");
    const ex = store.getExecution("I_1");
    assert.equal(ex.planRevision, 0);
    assert.equal(ex.planMarkdown, null);
    assert.equal(ex.status, "plan_ready");
    store.close();
  });

  it("stage plan_ready without planMarkdown throws and changes nothing", () => {
    const store = new RuntimeStore(":memory:");
    const lane = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan" });
    const claim = store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan", stageLaneId: lane.id });
    store.attachLaunchedThread("I_1", claim.stepId, "thr_1", null);
    for (const md of ["", "   \n", undefined]) {
      assert.throws(
        () =>
          store.recordStepReport({
            cardId: "I_1", stepId: claim.stepId, rawToken: claim.stepToken, idempotencyKey: "k_empty",
            payloadHash: "h", responseJson: "{}", nextStatus: "plan_ready", summary: "done",
            planMarkdown: md,
          }),
        /plan_ready for a stage step requires planMarkdown/,
      );
    }
    assert.equal(store.listArtifacts("I_1").length, 0);
    assert.equal(store.getExecution("I_1").status, "running");
    assert.notEqual(store.verifyStepToken(claim.stepToken), null);
    report(store, "I_1", claim.stepId, claim.stepToken);
    assert.equal(store.listArtifacts("I_1").length, 1);
    store.close();
  });

  it("non-stage plan reports still set planMarkdown", () => {
    const store = new RuntimeStore(":memory:");
    const claim = store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan" });
    report(store, "I_1", claim.stepId, claim.stepToken, "# plan");
    const ex = store.getExecution("I_1");
    assert.equal(ex.planMarkdown, "# plan");
    assert.equal(ex.planRevision, 1);
    assert.equal(store.listArtifacts("I_1").length, 0);
    store.close();
  });

  it("resetAfterMove only resets finished executions", () => {
    const store = new RuntimeStore(":memory:");
    const claim = store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan" });
    store.attachLaunchedThread("I_1", claim.stepId, "thr_1", null);
    store.resetAfterMove("I_1");
    assert.equal(store.getExecution("I_1").status, "running");
    report(store, "I_1", claim.stepId, claim.stepToken);
    store.resetAfterMove("I_1");
    assert.equal(store.getExecution("I_1").status, "idle");

    const c2 = store.claimStep({ scope: SCOPE, cardId: "I_2", mode: "build" });
    store.attachLaunchedThread("I_2", c2.stepId, "thr_2", null);
    store.beginStop(SCOPE, "I_2");
    store.finishStop("I_2", c2.stepId, "orphaned", "orphan");
    store.resetAfterMove("I_2");
    assert.equal(store.getExecution("I_2").status, "orphaned");
    store.close();
  });

  it("resume of a stopped stage step keeps the placement", () => {
    const store = new RuntimeStore(":memory:");
    const lane = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan" });
    const claim = store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan", stageLaneId: lane.id });
    store.attachLaunchedThread("I_1", claim.stepId, "thr_1", null);
    stop(store, "I_1", claim.stepId);
    store.claimResumeStep({ scope: SCOPE, cardId: "I_1" });
    assert.equal(store.getCardPlacement(SCOPE, "I_1"), lane.id);
    assert.equal(store.getExecution("I_1").stageLaneId, lane.id);
    store.close();
  });

  it("dismissToQueue clears stage columns but keeps artifacts", () => {
    const store = new RuntimeStore(":memory:");
    const lane = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan" });
    const claim = store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan", stageLaneId: lane.id });
    store.attachLaunchedThread("I_1", claim.stepId, "thr_1", null);
    report(store, "I_1", claim.stepId, claim.stepToken);
    store.dismissToQueue("I_1");
    const ex = store.getExecution("I_1");
    assert.equal(ex.stageLaneId, null);
    assert.equal(ex.stageKind, null);
    assert.equal(store.getCardPlacement(SCOPE, "I_1"), null);
    assert.equal(store.listArtifacts("I_1").length, 1);
    store.close();
  });

  it("claim with approveArtifactId approves atomically and rolls back on failure", () => {
    const store = new RuntimeStore(":memory:");
    const lane = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan" });
    const base = {
      scope: SCOPE, cardId: "I_1", laneId: lane.id, stageKind: "plan" as const, markdown: "m",
      source: "agent" as const, feedback: null, threadId: null, threadUrl: null, upstreamArtifactId: null,
    };
    const a = store.insertArtifact(base);
    const b = store.insertArtifact(base);
    assert.throws(
      () => store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "build", approveArtifactId: a.id, approveExpectedRevision: 1 }),
      /latest/,
    );
    assert.equal(store.getArtifact(a.id)?.approvedAt, null);
    assert.equal(store.getExecution("I_1").status, "idle");
    store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "build", approveArtifactId: b.id, approveExpectedRevision: 2 });
    assert.notEqual(store.getArtifact(b.id)?.approvedAt, null);
    assert.equal(store.getExecution("I_1").status, "starting");
    store.close();
  });

  it("stage report survives lane deletion", () => {
    const store = new RuntimeStore(":memory:");
    const lane = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan" });
    const claim = store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan", stageLaneId: lane.id });
    store.attachLaunchedThread("I_1", claim.stepId, "thr_1", null);
    assert.throws(() => store.deleteCustomLane(SCOPE, lane.id), /Stop the agent in this column first/);
    // An orphaned step keeps its stage lane through the deletion (F3 resets only ready, stopped and failed).
    store.beginStop(SCOPE, "I_1");
    store.finishStop("I_1", claim.stepId, "orphaned", "orphan");
    assert.equal(store.deleteCustomLane(SCOPE, lane.id).deleted, true);
    assert.equal(store.getExecution("I_1").stageLaneId, lane.id);
    stop(store, "I_1", claim.stepId);
    const resumed = store.claimResumeStep({ scope: SCOPE, cardId: "I_1" });
    report(store, "I_1", resumed.stepId, resumed.stepToken);
    const arts = store.listArtifacts("I_1");
    assert.equal(arts.length, 1);
    assert.equal(arts[0]!.stageKind, "plan");
    store.close();
  });

  it("deleting a stage lane returns its stopped card to idle with no stage (F3)", () => {
    const store = new RuntimeStore(":memory:");
    const lane = store.createCustomLane(SCOPE, { label: "P", stageKind: "plan" });
    const claim = store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan", stageLaneId: lane.id });
    store.attachLaunchedThread("I_1", claim.stepId, "thr_1", null);
    stop(store, "I_1", claim.stepId);
    assert.equal(store.deleteCustomLane(SCOPE, lane.id).deleted, true);
    const ex = store.getExecution("I_1");
    assert.equal(ex.status, "idle");
    assert.equal(ex.stageLaneId, null);
    assert.equal(ex.stageKind, null);
    assert.equal(ex.summary, null);
    assert.equal(store.getCardPlacement(SCOPE, "I_1"), null);
    store.close();
  });
});

describe("RuntimeStore claimReviseStep", () => {
  function setup() {
    const store = new RuntimeStore(":memory:");
    const design = store.createCustomLane(SCOPE, { label: "Design", stageKind: "design" });
    const plan = store.createCustomLane(SCOPE, { label: "Plan", stageKind: "plan" });
    const claim = store.claimStep({ scope: SCOPE, cardId: "I_1", mode: "plan", stageLaneId: design.id });
    store.attachLaunchedThread("I_1", claim.stepId, "thr_design", "http://t/thr_design");
    store.recordStepReport({
      cardId: "I_1", stepId: claim.stepId, rawToken: claim.stepToken, idempotencyKey: "k1",
      payloadHash: "h", responseJson: "{}", nextStatus: "plan_ready", summary: "spec", planMarkdown: "# spec",
    });
    const spec = store.listArtifacts("I_1")[0]!;
    return { store, design, plan, spec };
  }
  const revise = (spec: { id: string }, over: Partial<Parameters<RuntimeStore["claimReviseStep"]>[0]> = {}) => ({
    scope: SCOPE,
    cardId: "I_1",
    artifactId: spec.id,
    expectedRevision: 1,
    upstreamArtifactId: null,
    feedback: "tighten scope",
    hasWorktreeOrPrOrClosed: false,
    ...over,
  });

  it("claims a plan step on the artifact's thread and lane with the revise context", () => {
    const { store, design, plan, spec } = setup();
    store.setCardPlacement(SCOPE, "I_1", plan.id);
    const claimed = store.claimReviseStep(revise(spec, { upstreamArtifactId: "art_up" }));
    assert.equal(claimed.threadId, "thr_design");
    assert.equal(claimed.attempt, 2);
    const ex = store.getExecution("I_1");
    assert.equal(ex.status, "starting");
    assert.equal(ex.mode, "plan");
    assert.equal(ex.activeThreadId, "thr_design");
    assert.equal(ex.activeThreadUrl, "http://t/thr_design");
    assert.equal(ex.stageLaneId, design.id);
    assert.equal(ex.stageKind, "design");
    assert.equal(ex.stageUpstreamArtifactId, "art_up");
    assert.equal(ex.stageFeedback, "tighten scope");
    assert.equal(store.getCardPlacement(SCOPE, "I_1"), design.id);
    assert.equal(store.verifyStepToken(claimed.stepToken)?.stepId, claimed.stepId);

    store.attachLaunchedThread("I_1", claimed.stepId, claimed.threadId!, null);
    store.recordStepReport({
      cardId: "I_1", stepId: claimed.stepId, rawToken: claimed.stepToken, idempotencyKey: "k2",
      payloadHash: "h", responseJson: "{}", nextStatus: "plan_ready", summary: "v2", planMarkdown: "# spec v2",
    });
    const v2 = store.listArtifacts("I_1").find((a) => a.revision === 2)!;
    assert.equal(v2.feedback, "tighten scope");
    assert.equal(v2.laneId, design.id);
    assert.equal(v2.upstreamArtifactId, "art_up");
    store.close();
  });

  it("accepts idle, stopped and failed, and returns a null thread for an artifact without one", () => {
    const { store, design } = setup();
    const imported = store.insertArtifact({
      scope: SCOPE, cardId: "I_1", laneId: design.id, stageKind: "design", markdown: "# imp",
      source: "agent", feedback: null, threadId: null, threadUrl: null, upstreamArtifactId: null,
    });
    store.resetAfterMove("I_1");
    assert.equal(store.getExecution("I_1").status, "idle");
    const c1 = store.claimReviseStep(revise(imported, { expectedRevision: 2 }));
    assert.equal(c1.threadId, null);
    assert.equal(store.getExecution("I_1").activeThreadId, null);
    store.markLaunchFailed("I_1", c1.stepId, "boom");
    const c2 = store.claimReviseStep(revise(imported, { expectedRevision: 2 }));
    store.attachLaunchedThread("I_1", c2.stepId, "thr_x", null);
    store.beginStop(SCOPE, "I_1");
    store.finishStop("I_1", c2.stepId, "stopped", "Stopped");
    store.claimReviseStep(revise(imported, { expectedRevision: 2 }));
    assert.equal(store.getExecution("I_1").status, "starting");
    store.close();
  });

  it("refuses active, needs_you and orphaned steps, worktree/PR/closed cards, and changed revisions", () => {
    const { store, design, spec } = setup();
    const before = store.getExecution("I_1");
    assert.throws(() => store.claimReviseStep(revise(spec, { hasWorktreeOrPrOrClosed: true })));
    assert.throws(() => store.claimReviseStep(revise(spec, { expectedRevision: 2 })), /revision changed/);
    store.insertArtifact({
      scope: SCOPE, cardId: "I_1", laneId: design.id, stageKind: "design", markdown: "# v2",
      source: "agent", feedback: null, threadId: null, threadUrl: null, upstreamArtifactId: null,
    });
    assert.throws(() => store.claimReviseStep(revise(spec)), /revision changed/);
    const after = store.getExecution("I_1");
    assert.equal(after.status, before.status);
    assert.equal(after.attempt, before.attempt);
    assert.equal(after.stageFeedback, null);

    const v2 = store.listArtifacts("I_1").find((a) => a.revision === 2)!;
    const running = store.claimReviseStep(revise(v2, { expectedRevision: 2 }));
    assert.throws(() => store.claimReviseStep(revise(v2, { expectedRevision: 2 })), /active step/);
    store.attachLaunchedThread("I_1", running.stepId, "thr_design", null);
    store.recordStepReport({
      cardId: "I_1", stepId: running.stepId, rawToken: running.stepToken, idempotencyKey: "q",
      payloadHash: "h", responseJson: "{}", nextStatus: "needs_you", summary: "question?",
    });
    assert.throws(() => store.claimReviseStep(revise(v2, { expectedRevision: 2 })));
    store.beginStop(SCOPE, "I_1");
    store.finishStop("I_1", running.stepId, "orphaned", "orphan");
    assert.throws(() => store.claimReviseStep(revise(v2, { expectedRevision: 2 })), /orphaned/);
    assert.equal(store.getExecution("I_1").status, "orphaned");
    store.close();
  });
});
