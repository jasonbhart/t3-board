import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  artifactLabel,
  deriveStageState,
  isArtifactStale,
  planSend,
  stageLaneRefs,
  stageSnapshots,
  type StageLaneRef,
} from "../src/domain/artifacts.ts";
import type { BoardLaneView, CardArtifact, CustomLaneId } from "../src/domain/types.ts";

const DESIGN = "custom:design" as CustomLaneId;
const PLAN = "custom:plan" as CustomLaneId;
const LANES: readonly StageLaneRef[] = [
  { id: DESIGN, stageKind: "design", label: "Design" },
  { id: PLAN, stageKind: "plan", label: "Plan" },
];

function art(
  lane: CustomLaneId,
  rev: number,
  opts: { approved?: boolean; viewed?: boolean; up?: string | null } = {},
): CardArtifact {
  return {
    id: `${lane}#${rev}`,
    scope: "acme/app",
    cardId: "I_1",
    laneId: lane,
    stageKind: lane === DESIGN ? "design" : "plan",
    revision: rev,
    markdown: `md ${lane} ${rev}`,
    source: "agent",
    feedback: null,
    threadId: null,
    threadUrl: null,
    upstreamArtifactId: opts.up ?? null,
    viewedAt: opts.viewed || opts.approved ? "2026-01-01T00:00:00.000Z" : null,
    approvedAt: opts.approved ? "2026-01-01T00:00:00.000Z" : null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

const ids = (xs: readonly CardArtifact[]) => xs.map((x) => x.id);

describe("deriveStageState", () => {
  it("returns none, unviewed, viewed, approved", () => {
    assert.equal(deriveStageState(DESIGN, []), "none");
    assert.equal(deriveStageState(DESIGN, [art(DESIGN, 1)]), "unviewed");
    assert.equal(deriveStageState(DESIGN, [art(DESIGN, 1, { viewed: true })]), "viewed");
    assert.equal(deriveStageState(DESIGN, [art(DESIGN, 1, { approved: true })]), "approved");
  });

  it("uses the latest revision", () => {
    const rows = [art(DESIGN, 1, { approved: true }), art(DESIGN, 2)];
    assert.equal(deriveStageState(DESIGN, rows), "unviewed");
  });

  it("stale takes precedence even when approved", () => {
    const rows = [
      art(DESIGN, 1, { approved: true }),
      art(DESIGN, 2, { approved: true }),
      art(PLAN, 1, { approved: true, up: `${DESIGN}#1` }),
    ];
    assert.equal(deriveStageState(PLAN, rows), "stale");
  });

  it("is not stale while the upstream is still the latest approved", () => {
    const rows = [
      art(DESIGN, 1, { approved: true }),
      art(DESIGN, 2, { viewed: true }),
      art(PLAN, 1, { approved: true, up: `${DESIGN}#1` }),
    ];
    assert.equal(deriveStageState(PLAN, rows), "approved");
  });
});

describe("isArtifactStale", () => {
  it("never flags a null upstream", () => {
    assert.equal(isArtifactStale(art(PLAN, 1, { approved: true }), []), false);
  });

  it("is independent of lane input order", () => {
    const rows = [
      art(DESIGN, 1, { approved: true }),
      art(DESIGN, 2, { approved: true }),
      art(PLAN, 1, { approved: true, up: `${DESIGN}#1` }),
    ];
    const before = rows.map((r) => isArtifactStale(r, rows));
    const reversed = [...rows].reverse();
    assert.deepEqual(
      rows.map((r) => isArtifactStale(r, reversed)),
      before,
    );
    assert.deepEqual(before, [false, false, true]);
  });
});

describe("stageSnapshots", () => {
  it("reports latest and latestApproved per lane", () => {
    const rows = [art(DESIGN, 1, { approved: true }), art(DESIGN, 2)];
    const snap = stageSnapshots(LANES, rows);
    assert.equal(snap.get(DESIGN)?.latest?.revision, 2);
    assert.equal(snap.get(DESIGN)?.latestApproved?.revision, 1);
    assert.equal(snap.get(DESIGN)?.state, "unviewed");
    assert.equal(snap.get(PLAN)?.state, "none");
    assert.equal(snap.get(PLAN)?.latest, null);
  });
});

describe("planSend", () => {
  it("reports a draft, then sends the latest approved head and its lineage", () => {
    const rows = [
      art(DESIGN, 2, { approved: true }),
      art(PLAN, 3, { approved: true, up: `${DESIGN}#2` }),
      art(PLAN, 4),
    ];
    const plan = planSend(LANES, rows);
    assert.deepEqual(ids(plan.send), [`${DESIGN}#2`, `${PLAN}#3`]);
    assert.deepEqual(
      plan.notSent.map((n) => [n.artifact.id, n.why]),
      [[`${PLAN}#4`, "draft"]],
    );
    assert.equal(plan.headId, `${PLAN}#3`);
    assert.equal(plan.headId, plan.send.at(-1)?.id);
  });

  it("walks past a stale head", () => {
    const rows = [
      art(DESIGN, 1, { approved: true }),
      art(DESIGN, 2, { approved: true }),
      art(PLAN, 3, { approved: true, up: `${DESIGN}#1` }),
    ];
    const plan = planSend(LANES, rows);
    assert.deepEqual(plan.notSent.map((n) => [n.artifact.id, n.why]), [[`${PLAN}#3`, "stale"]]);
    assert.deepEqual(ids(plan.send), [`${DESIGN}#2`]);
    assert.equal(plan.headId, `${DESIGN}#2`);
  });

  it("skips empty stage lanes", () => {
    const plan = planSend(LANES, [art(DESIGN, 2, { approved: true })]);
    assert.deepEqual(plan.skipped, [PLAN]);
    assert.deepEqual(ids(plan.send), [`${DESIGN}#2`]);
  });

  it("reports an approved artifact outside the lineage as unlinked", () => {
    const rows = [art(DESIGN, 2, { approved: true }), art(PLAN, 1, { approved: true })];
    const plan = planSend(LANES, rows);
    assert.deepEqual(ids(plan.send), [`${PLAN}#1`]);
    assert.deepEqual(plan.notSent.map((n) => [n.artifact.id, n.why]), [[`${DESIGN}#2`, "unlinked"]]);
  });

  it("reaches an ancestor in a deleted lane through lineage", () => {
    const rows = [art(DESIGN, 1, { approved: true }), art(PLAN, 2, { approved: true, up: `${DESIGN}#1` })];
    const plan = planSend([LANES[1]!], rows);
    assert.deepEqual(ids(plan.send), [`${DESIGN}#1`, `${PLAN}#2`]);
    assert.deepEqual(plan.notSent, []);
  });

  it("returns an empty plan with a null head when nothing is approved", () => {
    const plan = planSend(LANES, [art(DESIGN, 1)]);
    assert.deepEqual(plan.send, []);
    assert.equal(plan.headId, null);
    assert.deepEqual(plan.notSent.map((n) => n.why), ["draft"]);
  });
});

describe("artifactLabel and stageLaneRefs", () => {
  it("labels spec and plan revisions", () => {
    assert.equal(artifactLabel("design", 2), "spec v2");
    assert.equal(artifactLabel("plan", 3), "plan v3");
  });

  it("keeps only custom lanes with a stage kind, in order", () => {
    const lanes: BoardLaneView[] = [
      { id: "queue", label: "Queue", kind: "system" },
      { id: DESIGN, label: "Design", kind: "custom", stageKind: "design" },
      { id: "custom:x" as CustomLaneId, label: "X", kind: "custom", stageKind: null },
      { id: PLAN, label: "Plan", kind: "custom", stageKind: "plan" },
    ];
    assert.deepEqual(stageLaneRefs(lanes), LANES);
  });
});
