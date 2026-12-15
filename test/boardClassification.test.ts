import assert from "node:assert/strict";
import { it } from "node:test";
import { deriveAttentionBucket, deriveCardLane, resolveDisplayLane } from "../src/domain/stages.ts";
import type { IssuePullRequest } from "../src/domain/types.ts";
import { RuntimeStore } from "../src/runtime/RuntimeStore.ts";
import { MissionControl } from "../src/runtime/MissionControl.ts";
import { MockWorktreeProvisioner } from "../src/runtime/WorktreeManager.ts";
import { MockT3Bridge } from "../src/t3/T3Bridge.ts";
import { MemoryTrackerAdapter } from "../src/tracker/MemoryTrackerAdapter.ts";

const pr: IssuePullRequest = {
  id: "PR_1222",
  number: 1222,
  repository: "demo/repo",
  url: "https://github.com/demo/repo/pull/1222",
  title: "Related work",
  state: "open",
  isDraft: false,
  isClosingPr: false,
  headRef: "topic",
  headSha: null,
  checksState: "failing",
  reviewState: "pending",
  mergeable: "mergeable",
};

it("only closing and explicitly associated PRs drive workflow and attention", async (t) => {
  const tracker = new MemoryTrackerAdapter({ seed: false });
  const runtime = new RuntimeStore(":memory:");
  t.after(() => runtime.close());
  const control = new MissionControl({
    tracker,
    runtime,
    bridge: new MockT3Bridge(),
    worktrees: new MockWorktreeProvisioner(),
    projectDir: process.cwd(),
  });
  const a = await tracker.createIssue({ title: "Closing", body: "" });
  const b = await tracker.createIssue({ title: "Mention", body: "" });
  tracker.attachPullRequest(a.id, { ...pr, isClosingPr: true });
  const issue = tracker.attachPullRequest(b.id, pr);
  const idle = runtime.getExecution(b.id);
  assert.equal((await control.getCard(a.id))?.attention, "needs_you");
  const card = await control.getCard(b.id);
  assert.equal(card?.lane, "queue");
  assert.equal(card?.attention, "queue");
  assert.equal(card?.canPark, true);
  assert.equal(card?.primaryOpenPrId, null);
  assert.equal(card?.pullRequests[0]?.relationship, "reference");
  await assert.rejects(control.dispatch(b.id, "fix"), /no matching open/);
  const draft = tracker.attachPullRequest(b.id, { ...pr, isDraft: true });
  assert.equal(deriveCardLane(draft, idle), "queue");
  assert.equal(deriveAttentionBucket(draft, idle), "queue");
  await assert.rejects(control.markPrReady(b.id), /No open draft/);
  const target = { ...idle, targetPrId: pr.id };
  assert.equal(deriveCardLane(draft, target), "in_progress");
  assert.equal(deriveAttentionBucket(issue, target), "needs_you");
  assert.equal(deriveCardLane(issue, { ...idle, reportedPrUrl: pr.url + "/" }), "in_review");
  const stage = "custom:plan";
  assert.equal(resolveDisplayLane("queue", draft, idle, stage, new Set([stage]), new Set([stage])), stage);
  const selected = await control.dispatch(b.id, "fix", { targetPrId: pr.id });
  assert.equal(selected.card.pullRequests[0]?.relationship, "associated");
});

it("expires unmatched reports and immediately honors actual PR state and completion", async (t) => {
  const tracker = new MemoryTrackerAdapter({ seed: false });
  const runtime = new RuntimeStore(":memory:");
  t.after(() => runtime.close());
  const issue = await tracker.createIssue({ title: "Follow-up", body: "" });
  const exec = { ...runtime.getExecution(issue.id), reportedPrUrl: pr.url, reportedPrAt: new Date().toISOString() };
  assert.equal(deriveCardLane(issue, exec), "in_review");
  assert.equal(
    deriveCardLane(issue, { ...exec, reportedPrAt: new Date(0).toISOString(), updatedAt: new Date().toISOString() }),
    "queue",
  );
  for (const state of ["closed", "merged"] as const) {
    assert.equal(deriveCardLane(tracker.attachPullRequest(issue.id, { ...pr, state }), exec), "queue");
  }
  const stopped = { ...exec, status: "stopped" as const };
  const done = tracker.attachPullRequest(issue.id, { ...pr, isClosingPr: true, state: "merged" });
  assert.equal(deriveCardLane(done, stopped), "done");
  assert.equal(deriveAttentionBucket(done, stopped), "done");
  assert.equal(resolveDisplayLane("done", done, stopped, "custom:park", new Set(["custom:park"])), "done");
});
