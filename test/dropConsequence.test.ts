import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dropConsequence, type DropCard, type DropConsequence } from "../src/domain/dropConsequence.ts";
import type { AnyLaneId, BoardLaneView, CardArtifact, CustomLaneId, ExecutionStatus } from "../src/domain/types.ts";

const DESIGN = "custom:design" as CustomLaneId;
const PLAN = "custom:plan" as CustomLaneId;
const PARK = "custom:park" as CustomLaneId;
const PLAN_NS = "custom:plan-nostage" as CustomLaneId;
const BUILD = "custom:build" as CustomLaneId;
const BUILD_EARLY = "custom:build-early" as CustomLaneId;

const sys = (id: "queue" | "in_progress" | "in_review" | "done", label: string): BoardLaneView => ({
  id,
  label,
  kind: "system",
});
const LANES: readonly BoardLaneView[] = [
  sys("queue", "Queue"),
  { id: DESIGN, label: "Design", kind: "custom", anchor: "after_queue", onDrop: "plan", stageKind: "design" },
  { id: PLAN, label: "Plan", kind: "custom", anchor: "after_queue", onDrop: "plan", stageKind: "plan" },
  { id: PARK, label: "Park", kind: "custom", anchor: "after_queue", onDrop: "park", stageKind: null },
  { id: PLAN_NS, label: "Plan (legacy)", kind: "custom", anchor: "after_queue", onDrop: "plan", stageKind: null },
  { id: BUILD, label: "Build", kind: "custom", anchor: "after_queue", onDrop: "build", stageKind: null },
  sys("in_progress", "In Progress"),
  sys("in_review", "In Review"),
  sys("done", "Done"),
];
const LANES_EARLY: readonly BoardLaneView[] = [
  { id: BUILD_EARLY, label: "Early", kind: "custom", anchor: "before_queue", onDrop: "build", stageKind: null },
  ...LANES,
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
    markdown: "md",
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

function card(over: Partial<DropCard> = {}): DropCard {
  return {
    displayLane: "queue",
    lane: "queue",
    status: "idle",
    hasWorktree: false,
    hasOpenPr: false,
    blockedBy: [],
    hasLegacyPlan: false,
    artifacts: [],
    ...over,
  };
}

const D = (rev: number, o?: Parameters<typeof art>[2]) => art(DESIGN, rev, o);
const P = (rev: number, o?: Parameters<typeof art>[2]) => art(PLAN, rev, o);
const run = (c: DropCard, target: AnyLaneId, lanes = LANES) => dropConsequence(c, target, lanes);

function expectKind<K extends DropConsequence["kind"]>(
  r: DropConsequence,
  kind: K,
  rule: number,
  label?: string,
): Extract<DropConsequence, { kind: K }> {
  assert.equal(r.kind, kind);
  assert.equal(r.rule, rule);
  if (label !== undefined) assert.equal((r as { label?: string }).label, label);
  return r as Extract<DropConsequence, { kind: K }>;
}

describe("dropConsequence table", () => {
  it("a: same lane reorders", () => {
    expectKind(run(card({ displayLane: PLAN }), PLAN), "reorder", 0);
  });
  it("b: to queue is legacy with keeps label", () => {
    const c = card({ displayLane: PLAN, artifacts: [D(1, { approved: true }), D(2, { approved: true })] });
    expectKind(run(c, "queue"), "legacy", 1, "Return to Queue · keeps spec v2");
  });
  it("b2: to queue without artifacts has no label", () => {
    const r = expectKind(run(card({ displayLane: "in_progress", lane: "in_progress" }), "queue"), "legacy", 1);
    assert.equal(r.label, undefined);
  });
  it("b3: to queue keeps today's hints for orphaned and Done cards, and says Stop for a live agent (AG7)", () => {
    const arts = [D(2, { approved: true })];
    const orphaned = expectKind(run(card({ displayLane: DESIGN, status: "orphaned", artifacts: arts }), "queue"), "legacy", 1);
    assert.equal(orphaned.label, undefined);
    const done = expectKind(run(card({ lane: "done", displayLane: "done", artifacts: arts }), "queue"), "legacy", 1);
    assert.equal(done.label, undefined);
    for (const status of ["starting", "running", "stopping"] as const) {
      expectKind(run(card({ displayLane: DESIGN, status, artifacts: arts }), "queue"), "legacy", 1, "Stop agent · keeps spec v2");
    }
    expectKind(run(card({ displayLane: DESIGN, status: "plan_ready", artifacts: arts }), "queue"), "legacy", 1, "Return to Queue · keeps spec v2");
  });
  it("c: running in plan to in_review is legacy 3", () => {
    expectKind(run(card({ displayLane: PLAN, status: "running", artifacts: [P(1)] }), "in_review"), "legacy", 3);
  });
  it("d: queue no artifacts to in_progress is legacy 3", () => {
    expectKind(run(card(), "in_progress"), "legacy", 3);
  });
  it("e: queue no artifacts to plan column without stage is legacy 3", () => {
    expectKind(run(card(), PLAN_NS), "legacy", 3);
  });
  it("f: needs_you in design to plan is refused 2", () => {
    const c = card({ displayLane: DESIGN, status: "needs_you", artifacts: [D(1, { approved: true })] });
    expectKind(run(c, PLAN), "refused", 2, "Answer the agent first");
  });
  it("f2: busy statuses", () => {
    for (const status of ["starting", "running", "stopping"] as const) {
      expectKind(run(card({ displayLane: DESIGN, status }), PLAN), "refused", 2, "Busy");
    }
  });
  it("g: orphaned in plan to in_progress is refused 2", () => {
    const c = card({ displayLane: PLAN, status: "orphaned", artifacts: [P(1, { approved: true })] });
    expectKind(run(c, "in_progress"), "refused", 2, "Confirm stop first");
  });
  it("h: worktree card to stage is refused 4", () => {
    const c = card({ hasWorktree: true, artifacts: [D(1, { approved: true })] });
    expectKind(run(c, DESIGN), "refused", 4, "Already building · revise in its T3 thread");
  });
  it("h2: open PR or closed card to stage is refused 4", () => {
    expectKind(run(card({ hasOpenPr: true }), DESIGN), "refused", 4);
    expectKind(run(card({ lane: "done", displayLane: "done" }), DESIGN), "refused", 4);
  });
  it("i: move back shows latest", () => {
    const c = card({ displayLane: PLAN, artifacts: [D(1, { approved: true }), D(2, { approved: true })] });
    const r = expectKind(run(c, DESIGN), "move", 5, "Move back to Design · shows spec v2");
    assert.equal(r.offerStart, false);
  });
  it("j: move back to empty stage offers start", () => {
    const r = expectKind(run(card({ displayLane: PLAN }), DESIGN), "move", 5, "Move back to Design · no spec yet");
    assert.equal(r.offerStart, true);
  });
  it("k: unviewed source forward is review", () => {
    const c = card({ displayLane: DESIGN, artifacts: [D(1)] });
    const r = expectKind(run(c, PLAN), "review", 6, "Review spec v1 first");
    assert.equal(r.artifactId, D(1).id);
    assert.equal(r.target, PLAN);
  });
  it("l: viewed source approves and launches", () => {
    const c = card({ displayLane: DESIGN, artifacts: [D(1, { viewed: true })] });
    const r = expectKind(
      run(c, PLAN),
      "launch_stage",
      7,
      "Approve spec v1 & Start planning · uses spec v1 · agent, no worktree",
    );
    assert.equal(r.approves, D(1).id);
    assert.equal(r.confirm, true);
    assert.equal(r.laneId, PLAN);
  });
  it("m: approved source launches plain", () => {
    const c = card({ displayLane: DESIGN, artifacts: [D(2, { approved: true })] });
    const r = expectKind(run(c, PLAN), "launch_stage", 7, "Start planning · uses spec v2 · agent, no worktree");
    assert.equal(r.confirm, false);
    assert.equal(r.approves, null);
  });
  it("n: queue, nothing: no spec", () => {
    const r = expectKind(run(card(), PLAN), "launch_stage", 7, "Start planning · no spec · agent, no worktree");
    assert.equal(r.confirm, false);
  });
  it("n2: design target with nothing sent omits uses", () => {
    expectKind(run(card(), DESIGN), "launch_stage", 7, "Start designing · agent, no worktree");
  });
  it("o: draft in between is omitted and confirmed", () => {
    const c = card({ artifacts: [D(2, { viewed: true })] });
    const r = expectKind(
      run(c, PLAN),
      "launch_stage",
      7,
      "Start planning · spec v2 draft not sent · agent, no worktree",
    );
    assert.equal(r.confirm, true);
  });
  it("p: target with artifact moves", () => {
    const c = card({ artifacts: [P(3, { approved: true })] });
    const r = expectKind(run(c, PLAN), "move", 7, "Move to Plan · shows plan v3");
    assert.equal(r.confirm, false);
    assert.equal(r.approves, null);
    assert.equal(r.importLegacyPlan, false);
  });
  it("q: legacy plan imports into empty plan stage", () => {
    const r = expectKind(run(card({ hasLegacyPlan: true }), PLAN), "move", 7, "Move to Plan · imports plan as v1");
    assert.equal(r.importLegacyPlan, true);
  });
  it("r: full chain builds", () => {
    const d = D(2, { approved: true });
    const c = card({ displayLane: PLAN, artifacts: [d, P(3, { approved: true, up: d.id })] });
    const r = expectKind(run(c, "in_progress"), "build", 8, "Build with spec v2, plan v3 · creates worktree");
    assert.equal(r.confirm, false);
    assert.equal(r.approves, null);
  });
  it("s: skipped empty stage is named", () => {
    const c = card({ displayLane: DESIGN, artifacts: [D(2, { approved: true })] });
    const r = expectKind(run(c, "in_progress"), "build", 8, "Build with spec v2 · skips Plan");
    assert.equal(r.confirm, false);
  });
  it("t: draft downstream is omitted and confirmed", () => {
    const c = card({ displayLane: DESIGN, artifacts: [D(2, { approved: true }), P(4)] });
    const r = expectKind(run(c, "in_progress"), "build", 8, "Build with spec v2 · plan v4 draft not sent");
    assert.equal(r.confirm, true);
  });
  it("u: stale downstream is omitted and confirmed", () => {
    const d2 = D(2, { approved: true });
    const c = card({
      displayLane: DESIGN,
      artifacts: [d2, D(3, { approved: true }), P(3, { approved: true, up: d2.id })],
    });
    const r = expectKind(run(c, BUILD), "build", 8);
    assert.equal(r.label, "Build with spec v3 · plan v3 stale, not sent");
    assert.equal(r.confirm, true);
    assert.equal(r.target, BUILD);
  });
  it("v: stale source forward is review", () => {
    const d2 = D(2, { approved: true });
    const c = card({ displayLane: PLAN, artifacts: [d2, D(3, { approved: true }), P(3, { approved: true, up: d2.id })] });
    const r = expectKind(run(c, "in_progress"), "review", 6, "Review plan v3 first");
    assert.equal(r.artifactId, P(3).id);
  });
  it("w: blocked card is refused 8", () => {
    const c = card({ displayLane: PLAN, blockedBy: ["#12"], artifacts: [P(1, { approved: true })] });
    expectKind(run(c, "in_progress"), "refused", 8, "Blocked by #12");
  });
  it("x: stage card with no artifacts builds", () => {
    const c = card({ displayLane: PLAN, status: "stopped" });
    const r = expectKind(run(c, "in_progress"), "build", 8, "Build · creates worktree");
    assert.equal(r.confirm, false);
  });
  it("y: unlinked ancestor is reported without confirm", () => {
    const c = card({ displayLane: PLAN, artifacts: [D(2, { approved: true }), P(1, { approved: true })] });
    const r = expectKind(run(c, "in_progress"), "build", 8, "Build with plan v1 · spec v2 not used by plan v1");
    assert.equal(r.confirm, false);
  });
  it("z: viewed source approves into a stale target", () => {
    const d1 = D(1, { approved: true });
    const c = card({
      displayLane: DESIGN,
      artifacts: [d1, D(2, { viewed: true }), P(1, { approved: true, up: d1.id })],
    });
    const r = expectKind(run(c, PLAN), "move", 7, "Approve spec v2 & Move to Plan · plan v1 stale");
    assert.equal(r.approves, D(2).id);
    assert.equal(r.confirm, true);
  });
  it("aa: closed card to in_progress is legacy 8", () => {
    const c = card({ lane: "done", displayLane: "done", artifacts: [D(2, { approved: true })] });
    expectKind(run(c, "in_progress"), "legacy", 8);
  });
  it("ab: parked build card to in_progress is legacy 8", () => {
    const c = card({ lane: "in_progress", displayLane: PARK, status: "stopped", artifacts: [D(2, { approved: true })] });
    expectKind(run(c, "in_progress"), "legacy", 8);
  });
  it("ab2: parked stage card (C9) to a build target names the unsent draft and confirms (AG3)", () => {
    const c = card({
      lane: "in_progress",
      displayLane: PARK,
      status: "plan_ready",
      stageLaneId: PLAN,
      artifacts: [D(1, { approved: true }), P(1, { up: D(1).id })],
    });
    for (const target of ["in_progress", BUILD] as const) {
      const r = expectKind(run(c, target), "build", 8, "Build with spec v1 · plan v1 draft not sent");
      assert.equal(r.confirm, true);
      assert.equal(r.approves, null);
    }
    // A parked stage card with a worktree, an open PR, or a closed issue stays legacy (C2).
    expectKind(run({ ...c, hasWorktree: true }, BUILD), "legacy", 8);
    expectKind(run({ ...c, hasOpenPr: true }, BUILD), "legacy", 8);
  });
  it("ac: plan column without stage is refused for staged cards", () => {
    const c = card({ displayLane: DESIGN, artifacts: [D(1, { approved: true })] });
    expectKind(run(c, PLAN_NS), "refused", 3, "Use the Plan stage");
  });
  it("ad: before_queue build column still reviews first", () => {
    const c = card({ displayLane: DESIGN, artifacts: [D(1)] });
    expectKind(run(c, BUILD_EARLY, LANES_EARLY), "review", 6);
  });
  it("viewed source approves into a build", () => {
    const c = card({ displayLane: DESIGN, artifacts: [D(1, { viewed: true })] });
    const r = expectKind(run(c, "in_progress"), "build", 8, "Approve spec v1 & Build with spec v1 · skips Plan");
    assert.equal(r.approves, D(1).id);
    assert.equal(r.confirm, true);
  });
});

describe("dropConsequence totality", () => {
  const STATUSES: readonly ExecutionStatus[] = [
    "idle", "starting", "running", "stopping", "plan_ready", "needs_you", "failed", "stopped", "orphaned",
  ];
  const KINDS = new Set(["reorder", "legacy", "refused", "review", "move", "launch_stage", "build"]);
  const d1 = D(1, { approved: true });
  const sources: Record<string, readonly CardArtifact[]> = {
    none: [],
    unviewed: [D(1)],
    viewed: [D(1, { viewed: true })],
    approved: [d1],
    stale: [d1, D(2, { approved: true }), P(1, { approved: true, up: d1.id })],
  };

  it("returns exactly one well-formed consequence for every combination", () => {
    let count = 0;
    for (const status of STATUSES) {
      for (const [name, artifacts] of Object.entries(sources)) {
        for (const loc of ["queue", DESIGN, PLAN] as const) {
          for (const lane of LANES) {
            const c = card({ status, artifacts, displayLane: loc, hasLegacyPlan: name === "none" });
            const r = run(c, lane.id);
            count++;
            assert.ok(r !== undefined && typeof r === "object", `${status}/${name}/${loc}->${lane.id}`);
            assert.ok(KINDS.has(r.kind), `kind ${r.kind}`);
            if (r.kind === "refused") assert.ok(!("approves" in r), "refused never approves");
          }
        }
      }
    }
    assert.equal(count, 9 * 5 * 3 * LANES.length);
  });
});

describe("dropConsequence after stage columns are deleted (F4)", () => {
  const NO_STAGES: readonly BoardLaneView[] = LANES.filter((l) => l.id !== DESIGN && l.id !== PLAN);
  const DESIGN_ONLY: readonly BoardLaneView[] = LANES.filter((l) => l.id !== PLAN);
  const PLAN_ONLY: readonly BoardLaneView[] = LANES.filter((l) => l.id !== DESIGN);

  it("names an approved artifact of a deleted column in a build label", () => {
    const c = card({ artifacts: [D(1, { approved: true })] });
    const r = expectKind(run(c, "in_progress", NO_STAGES), "build", 8, "Build · spec v1 (column deleted) not sent");
    assert.deepEqual(r.send.send, []);
    const b = expectKind(run(c, BUILD, NO_STAGES), "build", 8);
    assert.equal(b.label, "Build · spec v1 (column deleted) not sent");
  });

  it("names a deleted Plan column's plan next to the live spec", () => {
    const d1 = D(1, { approved: true });
    const c = card({ displayLane: DESIGN, artifacts: [d1, P(1, { approved: true, up: d1.id })] });
    expectKind(run(c, "in_progress", DESIGN_ONLY), "build", 8, "Build with spec v1 · plan v1 (column deleted) not sent");
  });

  it("names a deleted Design column's spec when a plan stage launches", () => {
    const c = card({ artifacts: [D(1, { approved: true })] });
    expectKind(
      run(c, PLAN, PLAN_ONLY),
      "launch_stage",
      7,
      "Start planning · spec v1 (column deleted) not sent · agent, no worktree",
    );
  });

  it("does not name an unapproved artifact of a deleted column", () => {
    const c = card({ artifacts: [D(1, { viewed: true })] });
    expectKind(run(c, "in_progress", NO_STAGES), "build", 8, "Build · creates worktree");
  });

  it("rule 3 points at a Plan stage only when one exists", () => {
    const c = card({ artifacts: [D(1, { approved: true })] });
    expectKind(run(c, PLAN_NS, NO_STAGES), "refused", 3, "Add a Plan stage column");
    const inDesign = card({ displayLane: DESIGN, artifacts: [D(1, { approved: true })] });
    expectKind(run(inDesign, PLAN_NS, DESIGN_ONLY), "refused", 3, "Add a Plan stage column");
    expectKind(run(inDesign, PLAN_NS, LANES), "refused", 3, "Use the Plan stage");
  });

  it("K2: a board that never had stage columns keeps every drop legacy", () => {
    const statuses: readonly ExecutionStatus[] = [
      "idle", "starting", "running", "stopping", "plan_ready", "needs_you", "failed", "stopped", "orphaned",
    ];
    for (const status of statuses) {
      for (const [lane, displayLane] of [
        ["queue", "queue"],
        ["in_progress", "in_progress"],
        ["in_progress", PARK],
        ["in_review", "in_review"],
        ["done", "done"],
      ] as const) {
        const c = card({ status, lane, displayLane, hasLegacyPlan: true, hasWorktree: lane !== "queue" });
        for (const target of NO_STAGES) {
          const r = run(c, target.id, NO_STAGES);
          if (target.id === displayLane) {
            assert.equal(r.kind, "reorder");
            continue;
          }
          assert.equal(r.kind, "legacy", `${status}/${displayLane}->${target.id}`);
          assert.equal((r as { label?: string }).label, undefined, `${status}/${displayLane}->${target.id}`);
        }
      }
    }
  });
});
