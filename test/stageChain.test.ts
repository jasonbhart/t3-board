import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfirmRequiredError, MissionControl } from "../src/runtime/MissionControl.ts";
import { RuntimeStore } from "../src/runtime/RuntimeStore.ts";
import { MockWorktreeProvisioner } from "../src/runtime/WorktreeManager.ts";
import { MockT3Bridge } from "../src/t3/T3Bridge.ts";
import { MemoryTrackerAdapter } from "../src/tracker/MemoryTrackerAdapter.ts";

/** The step token the board put in a launched or sent prompt. */
function tokenOf(prompt: string): string {
  const m = /stepToken: "([^"]+)"/.exec(prompt);
  assert.ok(m, "prompt carries a stepToken");
  return m[1]!;
}

function setup(preset: "design_plan" | null) {
  const tracker = new MemoryTrackerAdapter({ seed: false });
  const runtime = new RuntimeStore(":memory:");
  const bridge = new MockT3Bridge();
  const worktrees = new MockWorktreeProvisioner();
  const control = new MissionControl({ tracker, runtime, bridge, worktrees, projectDir: process.cwd() });
  const created = preset ? control.createStagePreset(preset).created : [];
  const design = created.find((l) => l.stageKind === "design");
  const plan = created.find((l) => l.stageKind === "plan");
  return { tracker, runtime, bridge, worktrees, control, design, plan };
}

describe("K1: artifacts chain Design → Plan → Build", () => {
  it("chains spec vN into the plan prompt and spec vN + plan vM into the build prompt", async () => {
    const ctx = setup("design_plan");
    const { control, bridge, runtime } = ctx;
    const design = ctx.design!;
    const plan = ctx.plan!;
    try {
      const issue = await ctx.tracker.createIssue({ title: "Chain", body: "Chain brief" });

      // 1. Queue → Design launches the design stage.
      const toDesign = await control.moveCard(issue.id, design.id, {});
      assert.equal(toDesign.consequence.kind, "launch_stage");
      assert.equal(toDesign.card.displayLane, design.id);
      assert.equal(bridge.launchedThreads.length, 1);
      const designToken = tokenOf(bridge.launchedThreads[0]!.prompt);

      // 2. Three Design questions, each answered in the same thread.
      for (let i = 1; i <= 3; i++) {
        await control.reportStatusFromAgent({
          stepToken: designToken,
          status: "needs_you",
          summary: `Question ${i}?`,
          idempotencyKey: `design-q-${i}`,
        });
        assert.equal((await control.getCard(issue.id))!.execution.status, "needs_you");
        await control.replyToCard(issue.id, `Answer ${i}`);
      }
      assert.equal(bridge.launchedThreads.length, 1);
      assert.deepEqual(
        bridge.sentMessages.map((m) => m.message),
        ["Answer 1", "Answer 2", "Answer 3"],
      );

      // 3. The design agent delivers the spec.
      await control.reportStatusFromAgent({
        stepToken: designToken,
        status: "plan_ready",
        summary: "spec",
        idempotencyKey: "design-spec",
        planMarkdown: "SPEC-N-BODY",
      });
      const [spec] = await control.listCardArtifacts(issue.id);
      assert.ok(spec);
      assert.equal(spec.laneId, design.id);
      assert.equal(spec.markdown, "SPEC-N-BODY");

      // 4. Viewed spec + confirmed drop on Plan: approves the spec (rule 6) and launches planning.
      assert.equal(control.markArtifactViewed(spec.id), true);
      const toPlan = await control.moveCard(issue.id, plan.id, { confirmed: true });
      assert.equal(toPlan.consequence.kind, "launch_stage");
      assert.equal(toPlan.consequence.kind === "launch_stage" && toPlan.consequence.approves, spec.id);
      assert.ok(runtime.getArtifact(spec.id)!.approvedAt, "the drop approved the viewed spec");
      assert.equal(toPlan.card.displayLane, plan.id);
      assert.equal(bridge.launchedThreads.length, 2);
      const planPrompt = bridge.launchedThreads[1]!.prompt;
      assert.ok(planPrompt.includes("SPEC-N-BODY"), "plan prompt carries spec vN verbatim");

      // 5. Plan vM arrives, is approved, and the card goes to In Progress.
      await control.reportStatusFromAgent({
        stepToken: tokenOf(planPrompt),
        status: "plan_ready",
        summary: "plan",
        idempotencyKey: "plan-1",
        planMarkdown: "PLAN-M-BODY",
      });
      const planArt = (await control.listCardArtifacts(issue.id)).find((a) => a.laneId === plan.id)!;
      assert.equal(planArt.markdown, "PLAN-M-BODY");
      assert.equal(planArt.upstreamArtifactId, spec.id);
      await control.approveArtifact(issue.id, planArt.id, planArt.revision);
      const toBuild = await control.moveCard(issue.id, "in_progress", {});
      assert.equal(toBuild.consequence.kind, "build");
      assert.equal(bridge.launchedThreads.length, 3);
      const buildPrompt = bridge.launchedThreads[2]!.prompt;
      assert.equal(bridge.launchedThreads[2]!.mode, "build");
      assert.ok(buildPrompt.includes("SPEC-N-BODY"), "build prompt carries spec vN");
      assert.ok(buildPrompt.includes("PLAN-M-BODY"), "build prompt carries plan vM");
      assert.equal(ctx.worktrees.provisioned.length, 1);
    } finally {
      runtime.close();
    }
  });

  it("a re-approved spec makes the plan stale: Plan → Build opens review; Design → Build leaves the plan out", async () => {
    const ctx = setup("design_plan");
    const { control, bridge, runtime } = ctx;
    const design = ctx.design!;
    const plan = ctx.plan!;
    try {
      const issue = await ctx.tracker.createIssue({ title: "Stale", body: "Stale brief" });

      // Spec v1 approved, then plan v1 arrives (built on spec v1).
      await control.moveCard(issue.id, design.id, {});
      await control.reportStatusFromAgent({
        stepToken: tokenOf(bridge.launchedThreads.at(-1)!.prompt),
        status: "plan_ready",
        summary: "spec v1",
        idempotencyKey: "spec-1",
        planMarkdown: "SPEC-V1-BODY",
      });
      const spec1 = (await control.listCardArtifacts(issue.id))[0]!;
      await control.approveArtifact(issue.id, spec1.id, 1);
      await control.moveCard(issue.id, plan.id, {});
      await control.reportStatusFromAgent({
        stepToken: tokenOf(bridge.launchedThreads.at(-1)!.prompt),
        status: "plan_ready",
        summary: "plan v1",
        idempotencyKey: "plan-1",
        planMarkdown: "PLAN-V1-BODY",
      });
      const plan1 = (await control.listCardArtifacts(issue.id)).find((a) => a.laneId === plan.id)!;
      assert.equal(plan1.upstreamArtifactId, spec1.id);
      // Spec §9 K1.3: plan vM is approved before the spec is re-approved. An unapproved plan would be a draft.
      await control.approveArtifact(issue.id, plan1.id, 1);

      // Revise the spec to v2 in its own thread, then approve v2.
      const sentBefore = bridge.sentMessages.length;
      await control.reviseArtifact(issue.id, spec1.id, 1, "Tighten scope");
      assert.equal(bridge.sentMessages.length, sentBefore + 1);
      await control.reportStatusFromAgent({
        stepToken: tokenOf(bridge.sentMessages.at(-1)!.message),
        status: "plan_ready",
        summary: "spec v2",
        idempotencyKey: "spec-2",
        planMarkdown: "SPEC-V2-BODY",
      });
      const spec2 = (await control.listCardArtifacts(issue.id)).find(
        (a) => a.laneId === design.id && a.revision === 2,
      )!;
      assert.equal(spec2.markdown, "SPEC-V2-BODY");
      await control.approveArtifact(issue.id, spec2.id, 2);
      const listed = await control.listCardArtifacts(issue.id);
      assert.equal(listed.find((a) => a.id === plan1.id)!.stale, true, "plan v1 is stale");

      // Revising put the card back in Design (spec §3.5 step 2). Forward to Plan shows the stale plan.
      assert.equal((await control.getCard(issue.id))!.displayLane, design.id);
      const forward = await control.moveCard(issue.id, plan.id, {});
      assert.equal(forward.consequence.kind, "move");
      assert.ok(forward.consequence.kind === "move" && forward.consequence.label.includes("plan v1 stale"));
      assert.equal(bridge.launchedThreads.length, 2, "moving onto an existing plan launches nothing");

      // From Plan: a Build drop opens plan review.
      const inPlan = (await control.listCards()).find((c) => c.id === issue.id)!;
      assert.equal(inPlan.displayLane, plan.id);
      const fromPlan = inPlan.drops["in_progress"];
      assert.ok(fromPlan);
      assert.equal(fromPlan.kind, "review");
      assert.equal(fromPlan.kind === "review" && fromPlan.artifactId, plan1.id);

      // Back to Design (rule 5, no confirm), then a Build drop that skips Plan.
      const back = await control.moveCard(issue.id, design.id, {});
      assert.equal(back.consequence.kind, "move");
      assert.equal(back.card.displayLane, design.id);

      const launchesBefore = bridge.launchedThreads.length;
      await assert.rejects(
        () => control.moveCard(issue.id, "in_progress", {}),
        (err: unknown) => {
          assert.ok(err instanceof ConfirmRequiredError);
          assert.equal(err.consequence.kind, "build");
          return true;
        },
      );
      assert.equal(bridge.launchedThreads.length, launchesBefore);

      const built = await control.moveCard(issue.id, "in_progress", { confirmed: true });
      const c = built.consequence;
      assert.equal(c.kind, "build");
      if (c.kind !== "build") return;
      assert.deepEqual(
        c.send.send.map((a) => a.id),
        [spec2.id],
      );
      assert.ok(!c.send.send.some((a) => a.id === plan1.id), "plan v1 is not sent");
      assert.equal(c.label, "Build with spec v2 · plan v1 stale, not sent");
      assert.equal(bridge.launchedThreads.length, launchesBefore + 1);
      const buildPrompt = bridge.launchedThreads.at(-1)!.prompt;
      assert.ok(buildPrompt.includes("SPEC-V2-BODY"));
      assert.ok(!buildPrompt.includes("PLAN-V1-BODY"), "build prompt leaves the stale plan out");
    } finally {
      runtime.close();
    }
  });
});

describe("K2: a board with no stage columns behaves as before", () => {
  it("keeps every existing drop's server calls, placements and lanes", async () => {
    const ctx = setup(null);
    const { control, bridge, runtime, tracker } = ctx;
    try {
      const park = control.createCustomLane({ label: "Later", anchor: "after_queue", onDrop: "park" });
      const planCol = control.createCustomLane({
        label: "Think",
        anchor: "after_queue",
        onDrop: "plan",
        instruction: "THINK-INSTR",
      });
      const buildCol = control.createCustomLane({
        label: "Ship",
        anchor: "before_done",
        onDrop: "build",
        instruction: "SHIP-INSTR",
      });
      assert.equal(planCol.stageKind, null);

      const queued = await tracker.createIssue({ title: "Queue drop", body: "" });
      const parked = await tracker.createIssue({ title: "Park drop", body: "" });
      const planned = await tracker.createIssue({ title: "Plan column drop", body: "" });
      const shipped = await tracker.createIssue({ title: "Build column drop", body: "" });
      const reviewed = await tracker.createIssue({ title: "Fix drop", body: "" });
      tracker.attachPullRequest(reviewed.id, {
        id: "PR_9",
        number: 9,
        repository: tracker.scope,
        url: "https://github.com/demo/t3-board/pull/9",
        title: "feat: thing",
        state: "open",
        isDraft: false,
        isClosingPr: true,
        headRef: "feat/thing",
        headSha: "abcdef1234567890",
        checksState: "failing",
        reviewState: "changes_requested",
        mergeable: "mergeable",
      });

      const assertOnlyLegacyDrops = async () => {
        for (const card of await control.listCards()) {
          for (const [laneId, drop] of Object.entries(card.drops)) {
            assert.ok(drop.kind === "legacy" || drop.kind === "reorder", `${card.key} → ${laneId} is ${drop.kind}`);
          }
        }
      };
      await assertOnlyLegacyDrops();
      const reviewCard = (await control.getCard(reviewed.id))!;
      assert.equal(reviewCard.lane, "in_review");
      const queueCard = (await control.getCard(queued.id))!;
      assert.equal(queueCard.drops["in_progress"], undefined, "Queue → In Progress needs no confirm");

      const record: Record<string, unknown> = {};
      const snapshot = async (id: string, extra: Record<string, unknown>) => {
        const card = (await control.getCard(id))!;
        return {
          ...extra,
          lane: card.lane,
          displayLane: card.displayLane,
          placement: runtime.getCardPlacement(tracker.scope, id),
          mode: card.execution.mode,
          status: card.execution.status,
        };
      };

      // Queue → In Progress: one build dispatch, no confirm.
      let launches = bridge.launchedThreads.length;
      await control.dispatch(queued.id, "build");
      record.queue = await snapshot(queued.id, { launches: bridge.launchedThreads.length - launches });

      // Park column: placement only, no launch.
      launches = bridge.launchedThreads.length;
      const parkRes = await control.placeCardInCustomLane(parked.id, park.id);
      record.park = await snapshot(parked.id, {
        launches: bridge.launchedThreads.length - launches,
        dispatchedMode: parkRes.dispatchedMode ?? null,
      });

      // Plan-on-drop column (no stage kind): a legacy plan dispatch.
      launches = bridge.launchedThreads.length;
      const planRes = await control.placeCardInCustomLane(planned.id, planCol.id);
      record.planColumn = await snapshot(planned.id, {
        launches: bridge.launchedThreads.length - launches,
        dispatchedMode: planRes.dispatchedMode ?? null,
      });

      // Build-on-drop column.
      launches = bridge.launchedThreads.length;
      const buildRes = await control.placeCardInCustomLane(shipped.id, buildCol.id);
      record.buildColumn = await snapshot(shipped.id, {
        launches: bridge.launchedThreads.length - launches,
        dispatchedMode: buildRes.dispatchedMode ?? null,
      });

      // In Review → In Progress: a Fix dispatch on the open PR.
      launches = bridge.launchedThreads.length;
      await control.dispatch(reviewed.id, "fix", { targetPrId: "PR_9", targetPrNumber: 9 });
      record.fix = await snapshot(reviewed.id, { launches: bridge.launchedThreads.length - launches });

      assert.deepEqual(record, {
        queue: {
          launches: 1,
          lane: "in_progress",
          displayLane: "in_progress",
          placement: null,
          mode: "build",
          status: "running",
        },
        park: {
          launches: 0,
          dispatchedMode: null,
          lane: "queue",
          displayLane: park.id,
          placement: park.id,
          mode: null,
          status: "idle",
        },
        planColumn: {
          launches: 1,
          dispatchedMode: "plan",
          lane: "in_progress",
          displayLane: "in_progress",
          placement: null,
          mode: "plan",
          status: "running",
        },
        buildColumn: {
          launches: 1,
          dispatchedMode: "build",
          lane: "in_progress",
          displayLane: "in_progress",
          placement: null,
          mode: "build",
          status: "running",
        },
        fix: {
          launches: 1,
          lane: "in_progress",
          displayLane: "in_progress",
          placement: null,
          mode: "fix",
          status: "running",
        },
      });
      assert.deepEqual(
        bridge.launchedThreads.map((t) => t.mode),
        ["build", "plan", "build", "fix"],
      );
      assert.ok(bridge.launchedThreads[1]!.prompt.includes("THINK-INSTR"), "plan column instruction is sent");
      assert.ok(bridge.launchedThreads[2]!.prompt.includes("SHIP-INSTR"), "build column instruction is sent");

      // The legacy plan flow still writes planMarkdown, and nothing writes card_artifacts.
      await control.reportStatusFromAgent({
        stepToken: tokenOf(bridge.launchedThreads[1]!.prompt),
        status: "plan_ready",
        summary: "plan",
        idempotencyKey: "legacy-plan",
        planMarkdown: "LEGACY-PLAN-BODY",
      });
      const planCard = (await control.getCard(planned.id))!;
      assert.equal(planCard.execution.planMarkdown, "LEGACY-PLAN-BODY");
      assert.equal(planCard.execution.status, "plan_ready");
      assert.equal(planCard.lane, "in_progress");
      assert.equal(planCard.displayLane, "in_progress");
      assert.equal(planCard.artifactCount, 0);
      assert.equal(runtime.listArtifactsForScope(tracker.scope).size, 0, "no card_artifacts rows");

      await assertOnlyLegacyDrops();
    } finally {
      runtime.close();
    }
  });
});
