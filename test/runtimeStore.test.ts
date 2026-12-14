import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
