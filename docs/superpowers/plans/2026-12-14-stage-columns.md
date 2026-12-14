# Stage Columns Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add optional, sticky Design and Plan stage columns. Each stage produces versioned, reviewable artifacts (spec and plan). Approved artifacts chain into the next stage and into Build. A board without stage columns behaves exactly as it does today.

**Architecture:**
- A pure `dropConsequence()` in `src/domain/dropConsequence.ts` decides every drop. The server computes it for each card and lane and ships the results in the board view, so the no-bundler UI only renders labels and confirms.
- On drop, the server recomputes the consequence and executes it through one resolver, `MissionControl.moveCard`. Every launch path (drag, `m` menu, drawer, legacy Approve & Build, build-on-drop columns) goes through it or through `dispatch`, which injects artifacts.
- Artifacts live in a new SQLite table, `card_artifacts`. Stage state and staleness are derived when read, by pure functions in `src/domain/artifacts.ts`.

**Tech Stack:**
- TypeScript (ESM), Node ≥ 22.13, `node:sqlite` `DatabaseSync`, `node:test`.
- Single-file UI: `src/server/ui/index.html`, inline JS, no bundler.

**Spec:** `docs/superpowers/specs/2026-12-14-stage-columns-design.md` (v5, approved). Section references below (§3.3 and so on) point into it.

## Global Constraints

- **Zero change (K2):** with no stage columns, every drop makes the same server calls and lands in the same lane as before. Queue → In Progress is one drop with no confirm. Existing launch-on-drop columns are unchanged.
- **Schema:** new columns are added only with `ensureColumn(table, col, def)` in `RuntimeStore.migrate()`. New tables use `CREATE TABLE IF NOT EXISTS`. No destructive migration.
- **Stage columns:**
  - `on_drop = 'plan'` with `stage_kind IN ('design','plan')`.
  - Only `anchor = 'after_queue'`.
  - They count toward the existing 6-custom-column cap.
- **Execution mode:** both stages dispatch `mode: "plan"`. No new `ExecutionMode`.
- **Status:** `orphaned` is never reset by a move.
- **What prompts receive:** only approved, non-stale artifacts. Thread prose is never captured as an artifact; only a `plan_ready` report creates one.
- **Copy:**
  - Drop labels say "agent, no worktree", never "read-only".
  - Glyphs: ✎ Design, ☰ Plan.
  - Refused drops are dimmed and show the reason.
- **Writes:** nothing is written to GitHub. Repo files are written only on the opt-in `artifact_path` path, as the first commit on the Build branch.
- **Main-checkout safety** is prompt-only. There is no git-status guard.
- **Checks:** `npm run typecheck` and `npm test` must pass after every task. Rebuild `dist/` (`npm run build`) in the final task only.
- **Commits:** local only. Never push. Each commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Temporary code** goes into a file in the scratchpad and is executed from there, never as inline code (user CLAUDE.md).

## Clarifications this plan fixes (spec silent or ambiguous)

**C1. Rule order vs K2.**
- Rules 1 and 3 (Queue and non-stage targets) are evaluated **before** rule 2 (busy).
- Reason: today a running card may drop on In Review ("stop Fix PR & return"). Evaluating rule 2 first would refuse that drop and break K2.
- Outcomes for stage, In Progress and build targets are unchanged.
- Effective order: **0, 1, 3, 2, 4, 5, 6, 7, 8**.

**C2. Legacy delegation.**
- Rules 1 and 3 return `{ kind: "legacy" }`. The UI keeps its existing `laneDropHint`/`canDropOnLane`/`handleLaneDrop` code for them.
- Rule 8 also returns `legacy` when the card has **no artifacts at all and is not displayed in a stage lane**. That is the K2 build path, and today's dispatch already refuses blocked cards.
  - The stage-lane exception matters. A card launched into Plan that stopped before reporting has no artifacts, but sits in Plan with `lane === "in_progress"`. Today's `canDropOnLane` would refuse it on In Progress, so it takes rule 8 instead.
- Rule 1 adds a `label` override ("Return to Queue · keeps spec v2") only when the card has artifacts.

**C3. Which artifacts are sent: head by column order, the rest by lineage.**
- Spec §3.1 defines the predecessor by column order, but says prompts follow lineage. Both are honored here.
- **Find the head.** Walk the stage lanes still on the board right-to-left, starting just left of the target (for Build, from the rightmost stage lane). For each lane:
  - Empty: it is **skipped**.
  - Latest revision unapproved: report **"vN draft not sent"**, then still check the lane's latest approved revision below.
  - Latest approved revision stale: report **"vN stale, not sent"** and keep walking.
  - The first lane whose latest approved revision exists and is not stale is the **head**. Stop walking.
- **Send.** Send the head, then each ancestor reached through `upstream_artifact_id`, oldest first. Stop at the first stale or missing ancestor.
- **Unlinked.** Any lane left of the head whose latest approved artifact is not in that lineage is reported as `why: "unlinked"` (label "spec v2 not used by plan v1"). It is not sent and never triggers a confirm, because it is neither a draft nor stale.
- **Deleted lanes.** Their artifacts are shown in the drawer under "Earlier stages". They are never sent, and never chosen as head, though they may still appear as an ancestor in the lineage.

**C4. `upstream_artifact_id`.**
- When a stage is launched, this is the id of the **head** from C3, or null.
- It is stored on `card_execution.stage_upstream_artifact_id` at claim time and copied to the new revision.

**C5. Stale.**
- An artifact A with `upstream_artifact_id = U` is stale when U is not the highest-revision approved row in U's own `lane_id` for that card.
- A null upstream is never stale.

**C6. Where `dropConsequence` lives.**
- Spec §3.3 says `laneDropHint` and `canDropOnLane` are refactored into one pure function.
- The UI has no bundler and cannot import TypeScript, so the pure function runs on the server and ships per card in the board view.
- The UI keeps its existing functions only for `legacy` outcomes, which is what guarantees K2.

**C7. Phases.**
- The tasks group work slightly differently from spec §9: the full ordered rule table and the Design preset land in Phase 1's server tasks.
- Behavior is unchanged, and everything ships in one release (owner O2).

## Review Focus

1. **A stage card that is stopped or failed after the card was moved backward.**
   - Expected: Resume and Revise target the thread of the stage being shown, never a later stage's thread.
   - Pinned by Task 8: `revise of spec after plan ran messages design thread`.
2. **A spec is re-approved while Plan is running.**
   - Expected: the arriving plan is stale and is not counted as Needs-you. Dropping it on Build opens the review instead of building.
   - Pinned by Task 9: K1 step 6, which implements spec K1 item 3.
3. **A board with a plan-on-drop column (no stage kind) and an idle Queue card.**
   - Expected: the drop launches Plan exactly as today. The card jumps to In Progress and no artifact row is written.
   - Pinned by Task 9: K2.
4. **The browser's cached consequence is out of date at drop time.** For example, the agent reported in the meantime.
   - Expected: the server recomputes, and refuses or asks for a confirm instead of acting on the stale label.
   - Pinned by Task 7: `moveCard recomputes and demands confirm`.
5. **An artifact path template that resolves outside the worktree** (`../`, absolute paths, or an empty slug from a title with no ASCII characters).
   - Expected: escapes are rejected, an empty slug becomes `untitled`, and nothing is written outside the worktree.
   - Pinned by Task 15: `resolveArtifactPath rejects escapes`.

---

## Phase 1: sticky Plan column core

### Task 1: Schema, types and stage presets

**Files:**
- Modify: `src/domain/types.ts`, `src/runtime/RuntimeStore.ts`, `src/runtime/MissionControl.ts`, `src/server/BoardServer.ts`
- Test: `test/runtimeStore.test.ts`

**Interfaces:**
- Produces in `types.ts`:
  - `export type StageKind = "design" | "plan";`
  - `CustomLaneRecord` gains `readonly stageKind: StageKind | null; readonly artifactPath: string | null;`.
  - `BoardLaneView` for custom lanes carries the same two fields.
  - `CardExecution` gains `readonly stageLaneId: CustomLaneId | null; readonly stageUpstreamArtifactId: string | null; readonly stageFeedback: string | null;`.
  - The artifact types:

    ```ts
    export type ArtifactSource = "agent" | "legacy";
    export interface CardArtifact {
      readonly id: string; readonly scope: string; readonly cardId: string;
      readonly laneId: CustomLaneId; readonly stageKind: StageKind; readonly revision: number;
      readonly markdown: string; readonly source: ArtifactSource; readonly feedback: string | null;
      readonly threadId: string | null; readonly upstreamArtifactId: string | null;
      readonly viewedAt: string | null; readonly approvedAt: string | null; readonly createdAt: string;
    }
    ```
- Produces in `RuntimeStore`:
  - `createCustomLane(scope, input & { stageKind?: StageKind | null; artifactPath?: string | null })`. It throws `Stage columns must be placed after Queue` when `stageKind` is set and `anchor !== "after_queue"`. A stage lane forces `onDrop = "plan"`.
  - `updateCustomLane`:
    - Refuses an anchor change or an `onDrop` change on a stage lane.
    - Accepts an `artifactPath` change.
  - `createStagePreset(scope, preset: "plan" | "design_plan"): readonly CustomLaneRecord[]`.
    - Runs in one `BEGIN IMMEDIATE` transaction.
    - `design_plan` needs two free slots and throws `Needs 2 free columns (have N)` otherwise.
    - Labels are "Plan", or "Design" then "Plan", in that position order.
- Produces in `MissionControl`: `createStagePreset(preset)`, which returns `{ lanes, created }` and emits.
- Produces a route: `POST /api/lanes/preset {preset}` returns 201 with `{ created, lanes }` and 409 on error.
  - It must be matched before `laneMatch`, because the regex would otherwise treat "preset" as a lane id.
  - `POST /api/lanes` and `PATCH` also accept `artifactPath`.
- Produces DDL:
  - The table:

    ```sql
    CREATE TABLE IF NOT EXISTS card_artifacts(
      id TEXT PRIMARY KEY, scope TEXT NOT NULL, card_id TEXT NOT NULL, lane_id TEXT NOT NULL,
      stage_kind TEXT NOT NULL, revision INTEGER NOT NULL, markdown TEXT NOT NULL,
      source TEXT NOT NULL, feedback TEXT, thread_id TEXT, upstream_artifact_id TEXT,
      viewed_at TEXT, approved_at TEXT, created_at TEXT NOT NULL,
      UNIQUE(card_id, lane_id, revision));
    ```
  - `ensureColumn` calls:
    - `custom_lanes.stage_kind TEXT`
    - `custom_lanes.artifact_path TEXT`
    - `card_execution.stage_lane_id TEXT`
    - `card_execution.stage_upstream_artifact_id TEXT`
    - `card_execution.stage_feedback TEXT`

- [ ] **Step 1: Write failing tests** in `test/runtimeStore.test.ts`, in a new `describe("stage columns schema")`:
  - `createStagePreset("design_plan")` returns 2 lanes `[design, plan]`, both `anchor "after_queue"`, `onDrop "plan"`, positions ascending.
  - With 5 custom lanes, `design_plan` throws `/Needs 2 free columns/` and no lane is created. `plan` succeeds.
  - `createCustomLane({ stageKind: "plan", anchor: "before_done" })` throws `/after Queue/`.
  - `updateCustomLane(stageLane, { anchor: "before_queue" })` throws.
  - A lane created without `stageKind` reads back `stageKind === null`, `artifactPath === null`.
  - `getExecution(newCard).stageLaneId === null`.
  - Migrating a DB file twice is idempotent: open a temp-file `RuntimeStore`, close it, reopen it, and see no throw.
- [ ] **Step 2:** Run `node --test test/runtimeStore.test.ts`. Expected: the new tests FAIL.
- [ ] **Step 3:** Implement the DDL, the row mappers (`listCustomLanes`/`getCustomLane` SELECT the new columns) and the store and MissionControl methods above.
- [ ] **Step 4:** Add the `/api/lanes/preset` route and `artifactPath` passthrough. Add a `test/mcpAndServer.test.ts` case: `POST /api/lanes/preset {preset:"plan"}` returns 201 and `lanes` contains a lane with `stageKind: "plan"`.
- [ ] **Step 5:** Run `npm run typecheck && npm test`. Expected: all PASS.
- [ ] **Step 6:** Commit: `git commit -am "Stage columns: schema, types, stage presets"`. Add any new test files with `git add` first.

### Task 2: Artifact store and pure stage-state functions

**Files:**
- Create: `src/domain/artifacts.ts`, `test/artifacts.test.ts`
- Modify: `src/runtime/RuntimeStore.ts`
- Test: `test/runtimeStore.test.ts`

**Interfaces:**
- Produces in `src/domain/artifacts.ts` (pure, no I/O):
  - The types:

    ```ts
    export type StageState = "none" | "unviewed" | "viewed" | "approved" | "stale";
    export interface StageSnapshot {
      readonly laneId: CustomLaneId; readonly kind: StageKind; readonly state: StageState;
      readonly latest: CardArtifact | null;          // highest revision in the lane
      readonly latestApproved: CardArtifact | null;  // highest approved revision in the lane
    }
    export interface SendPlan {
      readonly send: readonly CardArtifact[];        // in lane order
      readonly notSent: readonly { readonly artifact: CardArtifact; readonly why: "draft" | "stale" | "unlinked" }[];
      readonly skipped: readonly CustomLaneId[];     // empty stage lanes walked past (C3)
      readonly headId: string | null;                // C4
    }
    ```
  - The functions:
    - `isArtifactStale(a: CardArtifact, all: readonly CardArtifact[]): boolean` implements C5.
    - `deriveStageState(laneId, all): StageState`. Stale takes precedence. Otherwise the state comes from `latest`: approved, then viewed, then unviewed. `none` when the lane has no rows.
    - `stageSnapshots(stageLanes: readonly CustomLaneRecord[], all): ReadonlyMap<CustomLaneId, StageSnapshot>`
    - `planSend(stageLanesLeftOfTarget: readonly CustomLaneRecord[], all): SendPlan` implements C3. Lanes are given in board order. `all` includes rows from deleted lanes, so ancestors can still be reached.
    - `artifactLabel(kind: StageKind, revision: number): string` returns `"spec v2"` or `"plan v3"`.
- Produces in `RuntimeStore`:
  - `insertArtifact(input: Omit<CardArtifact, "id" | "revision" | "createdAt" | "viewedAt" | "approvedAt">): CardArtifact`. Revision is `MAX(revision)+1` per `(card_id, lane_id)`, computed in the same transaction.
  - `listArtifacts(cardId): readonly CardArtifact[]`, ordered by `lane_id, revision`.
  - `listArtifactsForScope(scope): ReadonlyMap<string, readonly CardArtifact[]>`, one query, for the board view.
  - `getArtifact(id): CardArtifact | null`
  - `markArtifactViewed(id): boolean`. Idempotent; keeps the first `viewed_at`.
  - `setArtifactApproved(id, expectedRevision): CardArtifact`. Throws when the row isn't the lane's latest revision or when `expectedRevision` differs.

- [ ] **Step 1: Write failing tests** in `test/artifacts.test.ts`. Build fixture rows with a helper `art(lane, rev, {approved?, viewed?, up?})`:
  - `deriveStageState`:
    - no rows → `"none"`
    - an unviewed row → `"unviewed"`
    - viewed → `"viewed"`
    - approved → `"approved"`
  - Stale precedence:
    - Plan v1 (approved) with `up = spec v1`; spec v2 approved → plan state `"stale"` even though it is approved.
    - Same, but spec v2 only viewed (not approved) → plan is **not** stale, because spec v1 is still the latest approved.
  - Null upstream is never stale.
  - `planSend([design, plan], rows)`:
    - spec v2 approved, plan v4 draft, plan v3 approved (`up = spec v2`) → notSent `[{plan v4, "draft"}]`, then head = plan v3, so send `[spec v2, plan v3]`.
    - plan v3 approved but stale → notSent `[{plan v3, "stale"}]`, head = spec v2, send `[spec v2]`.
    - Plan lane empty, spec v2 approved → `skipped = [plan]`, send `[spec v2]`.
    - plan v1 approved with null upstream, spec v2 approved → send `[plan v1]`, notSent `[{spec v2, "unlinked"}]`.
    - `headId` equals the last sent id.
  - Reordering lanes in the input array doesn't change `isArtifactStale` results.
- [ ] **Step 2:** In `test/runtimeStore.test.ts`, test that revisions increment per lane, that `setArtifactApproved` on a non-latest revision throws `/latest/`, and that `markArtifactViewed` twice keeps the first timestamp.
- [ ] **Step 3:** Run both test files. Expected: FAIL.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 6:** Commit: `"Stage columns: artifact store and stage-state derivation"`.

### Task 3: Claim-time placement, stage reports, reset-on-move, resume

**Files:**
- Modify: `src/runtime/RuntimeStore.ts`
- Test: `test/runtimeStore.test.ts`

**Interfaces:**
- Consumes: `insertArtifact` (Task 2).
- Produces:
  - `ClaimStepInput` gains `stageLaneId?: CustomLaneId | null; stageUpstreamArtifactId?: string | null; stageFeedback?: string | null`.
    - When `stageLaneId` is set (mode must be `"plan"`), the claim **upserts** `card_placements` to that lane and sets the three `card_execution` columns, in the same transaction.
    - Otherwise it deletes the placement and nulls the three columns, as today.
  - `recordStepReport`, when `nextStatus === "plan_ready"` and the execution has `stage_lane_id`:
    - Inserts a `card_artifacts` row: kind from the lane, `source "agent"`, `thread_id = active_thread_id`, `upstream_artifact_id = stage_upstream_artifact_id`, `feedback = stage_feedback`.
    - Does **not** touch `plan_markdown`, `plan_revision` or `approved_plan_revision`.
    - Without `stage_lane_id`, behavior is unchanged.
  - `resetAfterMove(cardId): void`
    - `plan_ready`/`stopped`/`failed` → `idle`. Any other status is untouched. The three stage columns are nulled. `orphaned` is never changed.
    - It does not touch placements.
  - `claimResumeStep`: when `stage_lane_id` is set, it keeps the placement and keeps `stage_lane_id`. Otherwise unchanged.
  - `dismissToQueue` also nulls the three stage columns. Return to Queue is a move that launches nothing (spec §3.2).

- [ ] **Step 1: Write failing tests:**
  - `claimStep({mode:"plan", stageLaneId: L})` → `getCardPlacement === L` and `getExecution().stageLaneId === L`.
  - `claimStep({mode:"build"})` afterwards → the placement is deleted and `stageLaneId === null`.
  - A stage `plan_ready` report inserts artifact revision 1 with the step's thread id. `planRevision` stays 0 and `planMarkdown` stays null.
  - A non-stage plan report still sets `planMarkdown` (regression guard).
  - `resetAfterMove`:
    - `plan_ready` → `idle`
    - `orphaned` stays `orphaned`
    - `running` stays `running`
  - Resume of a stopped stage step keeps the placement.
  - `dismissToQueue` on a stage card leaves `stageLaneId === null` and keeps its `card_artifacts` rows.
- [ ] **Step 2:** Run `node --test test/runtimeStore.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run typecheck && npm test`. Expected: PASS. Existing `executionRaces` tests must stay green.
- [ ] **Step 5:** Commit: `"Stage columns: claim-time placement and stage reports"`.

### Task 4: Sticky display, attention and the card's stage view

**Files:**
- Modify: `src/domain/stages.ts`, `src/domain/types.ts`, `src/runtime/MissionControl.ts`
- Test: `test/missionControl.test.ts` (new `describe("stage columns display")`)

**Interfaces:**
- Consumes: `stageSnapshots`, `deriveStageState` (Task 2).
- Produces:
  - `resolveDisplayLane(systemLane, issue, exec, parkedLaneId, validCustomLaneIds, stageLaneIds: ReadonlySet<string> = new Set())`.
    - When `parkedLaneId ∈ stageLaneIds`, it returns `parkedLaneId` unless one of these holds: `exec.worktreePath`, an open PR, or `issue.state === "closed"`.
    - Non-stage lanes keep today's logic.
  - `deriveAttentionBucket(issue, exec, stageState?: StageState)`. When `stageState` is `"approved"` or `"stale"`, `plan_ready` does not count as `needs_you`.
  - `canParkCardInCustomLane(systemLane, issue, exec, fromStage = false)`. This is the stage-aware rule from spec §8.
    - With `fromStage`, it also returns true for status `idle`, `plan_ready`, `stopped` or `failed`, provided there is no worktree, no open PR and the issue is not closed.
    - Without `fromStage`, it is unchanged.
    - `placeCardInCustomLane` passes `fromStage` when the current placement is a stage lane. When parking such a card, it calls `resetAfterMove` after `setCardPlacement`, so the parked card resolves to Queue and displays in the park column.
  - `BoardCardView` gains:
    - `readonly stage: { readonly laneId: CustomLaneId; readonly kind: StageKind; readonly state: StageState; readonly latestRevision: number | null; readonly latestArtifactId: string | null } | null` for the stage it is displayed in.
    - `readonly artifactCount: number`.
  - `toCardView` and `listCards` pass the stage lane ids and the per-scope artifact map (one `listArtifactsForScope` call per `listCards`).

- [ ] **Step 1: Write failing tests** using MemoryTrackerAdapter and MockT3Bridge, following the file's existing setup:
  - Create a plan preset. `claimStep` a plan step with `stageLaneId` via `runtime` directly, then report `plan_ready` through `control.reportStatusFromAgent`. Expect:
    - `displayLane === planLane`, `lane === "in_progress"`
    - `stage.state === "unviewed"`
    - `attention === "needs_you"`
  - Approve the artifact (`runtime.setArtifactApproved`) → `attention !== "needs_you"` and `stage.state === "approved"`.
  - A card with a worktree, placed in the stage, displays in its system lane.
  - Idle card with a stage placement → `displayLane === planLane`.
  - A `plan_ready` card in Plan, parked in a park column → `displayLane === parkLane`, status `idle`, artifacts kept.
  - Without stage columns, `canParkCardInCustomLane` returns the same results as before for every status. This is the K2 guard.
- [ ] **Step 2:** Run `node --test test/missionControl.test.ts`. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `"Stage columns: sticky display and stage-aware attention"`.

### Task 5: `dropConsequence`, a pure function with an exhaustive table test (K1.4)

**Files:**
- Create: `src/domain/dropConsequence.ts`, `test/dropConsequence.test.ts`

**Interfaces:**
- Consumes: `StageSnapshot`, `planSend`, `artifactLabel` (Task 2).
- Produces:
  - The types:

    ```ts
    export interface DropCard {
      readonly displayLane: AnyLaneId; readonly lane: BoardLane; readonly status: ExecutionStatus;
      readonly hasWorktree: boolean; readonly hasOpenPr: boolean; readonly closed: boolean;
      readonly blockedBy: readonly string[];          // unmet dependency keys, e.g. ["#12"]
      readonly hasLegacyPlan: boolean;                // planMarkdown present & planRevision ≥ 1
      readonly artifacts: readonly CardArtifact[];
    }
    export type DropConsequence =
      | { readonly kind: "reorder"; readonly rule: 0 }
      | { readonly kind: "legacy"; readonly rule: 1 | 3 | 8; readonly label?: string }
      | { readonly kind: "refused"; readonly rule: 2 | 4 | 8; readonly label: string }
      | { readonly kind: "review"; readonly rule: 6; readonly label: string; readonly artifactId: string; readonly target: AnyLaneId }
      | { readonly kind: "move"; readonly rule: 5 | 7; readonly label: string; readonly importLegacyPlan: boolean; readonly offerStart: boolean }
      | { readonly kind: "launch_stage"; readonly rule: 7; readonly label: string; readonly laneId: CustomLaneId; readonly send: SendPlan; readonly approves: string | null; readonly confirm: boolean }
      | { readonly kind: "build"; readonly rule: 8; readonly label: string; readonly target: AnyLaneId; readonly send: SendPlan; readonly approves: string | null; readonly confirm: boolean };
    ```
  - `dropConsequence(card: DropCard, target: AnyLaneId, lanes: readonly BoardLaneView[]): DropConsequence`. `lanes` is in board order, and each custom lane carries `stageKind`/`onDrop`.

**Rule semantics.** The order is **0, 1, 3, 2, 4, 5, 6, 7, 8** (C1). Write it as early returns, one per rule:

- **Rule 0.** `target === card.displayLane` → `reorder`.
- **Rule 1.** `target === "queue"` → `legacy`, with label `"Return to Queue · keeps " + labels` when there are artifacts.
- **Rule 3.** `legacy` when any of these holds:
  - the target is a park column, a plan column without a stage kind, `in_review` or `done`;
  - `card.lane === "in_review" && target === "in_progress"`;
  - the target is In Progress or a build column, `card.artifacts.length === 0`, **and** `card.displayLane` is not a stage lane (C2).
- **Rule 2.** Status `starting`/`running`/`stopping` → `"Busy"`; `needs_you` → `"Answer the agent first"`; `orphaned` → `"Confirm stop first"`.
- **Rule 4.** The target is a stage and (`hasWorktree || hasOpenPr || closed`) → `"Already building · revise in its T3 thread"`.
- **Rule 5.**
  - Applies when the card is displayed in stage S, the target is a stage T, and T is left of S.
  - Result: `move`. The label is `"Move back to {T.label} · shows {latest label}"`, or `"… · no {spec|plan} yet"` with `offerStart: true`.
- **Rule 6.** Applies when the card is in stage S, S has an artifact, and the move is forward:
  - `stale`/`unviewed` → `review`, label `"Review {S label} first"`.
  - `viewed` → set `approves = S.latest.id`, treat S as approved for every later computation, set confirm to true, and prefix the label with `"Approve {S label} & "`.
  - `approved` → continue.
- **Rule 7** (the target is stage T):
  - T has an artifact → `move`, label `"Move to {T} · shows {label}"` or `"… · {label} stale"`.
  - The card has a legacy plan, T is a plan stage and empty → `move` with `importLegacyPlan: true`, label `"Move to {T} · imports plan as v1"`.
  - Otherwise → `launch_stage`, with `send = planSend(stage lanes left of T)`.
    - Label: `"Start {designing|planning} · {uses X | no spec} · agent, no worktree"`.
    - When `notSent` contains rows from stages strictly between the source and T, append `"{label} draft not sent"` or `"stale, not sent"` and set `confirm` to true.
- **Rule 8** (In Progress or a build column; the card has artifacts):
  - `blockedBy.length` → `refused`, `"Blocked by #12"`.
  - Otherwise → `build`. The label is `"Build with {sent list}"`, then:
    - `" · skips {Stage}"` for an empty skipped stage;
    - `" · {label} draft not sent"` or `" · {label} stale, not sent"` for omissions;
    - `" · {label} not used by {head label}"` for `unlinked`, which never sets `confirm`;
    - `" · creates worktree"` when nothing is omitted.
  - `confirm` is true when anything strictly between is omitted, or when rule 6 approved something.

- [ ] **Step 1: Write the failing table test** in `test/dropConsequence.test.ts`:
  - A fixture board, `lanes = [queue, design(stage), plan(stage), park, planNoStage, build(onDrop build), in_progress, in_review, done]`.
  - A helper `card({...})` that defaults to idle, in queue, no artifacts.
  - One `it` per row, asserting `kind`, `rule` and the exact `label`.
  - The required rows, at minimum:

  | # | card | target | expect |
  |---|---|---|---|
  | a | in plan stage | plan | reorder, 0 |
  | b | in plan, spec v2 approved | queue | legacy, 1, "Return to Queue · keeps spec v2" |
  | c | running, in plan stage | in_review | legacy, 3 (C1) |
  | d | queue, no artifacts | in_progress | legacy, 3 (C2) |
  | e | queue, no artifacts | planNoStage | legacy, 3 |
  | f | needs_you in design | plan | refused, 2, "Answer the agent first" |
  | g | orphaned in plan | in_progress | refused, 2, "Confirm stop first" |
  | h | idle, worktree, artifacts | design | refused, 4 |
  | i | in plan, design has spec v2 | design | move, 5, "Move back to Design · shows spec v2" |
  | j | in plan, design empty | design | move, 5, offerStart true |
  | k | in design, spec v1 unviewed | plan | review, 6, "Review spec v1 first" |
  | l | in design, spec v1 viewed | plan | launch_stage, approves spec v1, confirm true, label starts "Approve spec v1 & Start planning · uses spec v1" |
  | m | in design, spec v2 approved | plan (empty) | launch_stage, confirm false, "Start planning · uses spec v2 · agent, no worktree" |
  | n | queue, no artifacts | plan (empty) | launch_stage, "Start planning · no spec · agent, no worktree", confirm false |
  | o | queue, spec v2 draft (viewed) in design | plan (empty) | launch_stage, "Start planning · spec v2 draft not sent · agent, no worktree", confirm true |
  | p | queue, plan v3 exists | plan | move, 7, "Move to Plan · shows plan v3" |
  | q | queue, legacy plan, plan empty | plan | move, 7, importLegacyPlan true |
  | r | in plan, spec v2 + plan v3 approved | in_progress | build, "Build with spec v2, plan v3 · creates worktree", confirm false |
  | s | in design, spec v2 approved, plan empty | in_progress | build, "Build with spec v2 · skips Plan", confirm false |
  | t | in design, spec v2 approved, plan v4 draft | in_progress | build, "Build with spec v2 · plan v4 draft not sent", confirm true |
  | u | in design, spec v3 approved, plan v3 approved but stale | build column | build, "… · plan v3 stale, not sent", confirm true |
  | v | in plan, plan stale | in_progress | review, 6 |
  | w | in plan, artifacts, blockedBy ["#12"] | in_progress | refused, 8, "Blocked by #12" |
  | x | in plan, stopped, no artifacts | in_progress | build, "Build · skips Plan", confirm false (C2) |
  | y | in plan, plan v1 approved (null upstream), spec v2 approved | in_progress | build, "Build with plan v1 · spec v2 not used by plan v1", confirm false |

  - Add a **totality** test. Enumerate:
    - status ∈ all 9 `ExecutionStatus` values;
    - stage state of the source ∈ {none, unviewed, viewed, approved, stale};
    - card location ∈ {queue, design, plan};
    - every target in `lanes`.
  - Assert each call returns exactly one object with a `kind`, never throws, and never returns `undefined`.
  - Assert that no consequence is both `refused` and has `approves`.
- [ ] **Step 2:** Run `node --test test/dropConsequence.test.ts`. Expected: FAIL (module not found).
- [ ] **Step 3:** Implement as the early returns listed above.
- [ ] **Step 4:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `"Stage columns: pure dropConsequence with exhaustive table"`.

### Task 6: Stage prompts and artifact chaining in `dispatch`

**Files:**
- Modify: `src/runtime/MissionControl.ts`
- Test: `test/missionControl.test.ts`, in the `describe("agent prompts …")` block or a new block

**Interfaces:**
- Consumes: `planSend`, `artifactLabel` (Task 2) and the `claimStep` stage fields (Task 3).
- Produces:
  - `DispatchOptions` gains `stageLaneId?: CustomLaneId` and `stageFeedback?: string`.
  - **`dispatch` with `mode: "plan"`.** Pick the stage lane:
    - If `stageLaneId` is unset and the current placement is a stage lane, use that lane. This is how the drawer's Plan button writes to `card_artifacts`.
    - Otherwise, if the card has artifacts, use the first `plan`-kind stage lane on the board.
    - If there is none, throw `"This card has stage artifacts; add a Plan column to plan it."`. A chain card never writes the legacy slot (spec §3.6).
  - Then:
    - compute `planSend(stage lanes left of it)`;
    - pass `stageLaneId`, `stageUpstreamArtifactId = headId` and `stageFeedback` to `claimStep`.
  - **`dispatch` with `mode: "build"`, on a card with artifacts:**
    - `approvedPlan = null`;
    - inject the `planSend(all stage lanes)` artifacts;
    - never send `plan_markdown`.
  - `buildPrompt` input gains:
    - `stageKind: StageKind | null`
    - `upstreamArtifacts: readonly CardArtifact[]`
    - `stageRevision?: { readonly current: CardArtifact; readonly feedback: string }`, used by Task 8.
  - Each upstream artifact is rendered as `### Approved Spec (v2)` / `### Approved Plan (v3)` followed by `fenceUntrusted("approved-spec", markdown)`.
  - When `stageKind` is set, the "Reporting Back" paragraph is **replaced** by the stage preset. Exact wording is the builder's (spec §12), but each preset must contain these literal strings, which the tests assert:
    - **Both presets:**
      - `"Do not write, modify or commit any files"`
      - `` `board_report_status` ``
      - `` `status: "plan_ready"` ``
      - `` `planMarkdown` ``
      - the step token
    - **Design preset:**
      - `"Ask one question at a time"`
      - `` `status: "needs_you"` ``
      - `"2–3 approaches"`
      - `"brainstorming"`
    - **Plan preset:**
      - `"writing-plans"`
      - `"bite-sized tasks"`

- [ ] **Step 1: Write failing tests**, reading `bridge.launchedThreads.at(-1).prompt`:
  - Dispatch plan into a design stage → the prompt includes `"Ask one question at a time"` and does **not** include `"Draft a concrete implementation plan"`.
  - Insert spec v2 and approve it, then dispatch plan into the plan stage → the prompt contains `"### Approved Spec (v2)"` and the spec markdown verbatim. `getExecution().stageUpstreamArtifactId === spec.id`.
  - Approve spec v2 and plan v1, then dispatch build → the prompt contains both artifacts and does not contain the legacy `"### Approved Plan"` heading.
  - Card without artifacts, dispatch build → the prompt is identical to before. Pin it by asserting the existing `"### Approved Plan"` behavior for a legacy-approved plan.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `"Stage columns: stage presets and artifact chaining in prompts"`.

### Task 7: Server resolver `moveCard`, approve and viewed routes, consequences in the board view

**Files:**
- Modify: `src/runtime/MissionControl.ts`, `src/server/BoardServer.ts`, `src/domain/types.ts`
- Test: `test/missionControl.test.ts`, `test/mcpAndServer.test.ts`

**Interfaces:**
- Consumes: `dropConsequence` (Task 5), `dispatch` stage options (Task 6), `resetAfterMove` (Task 3), the artifact store (Task 2).
- Produces:
  - `BoardCardView` gains `readonly drops: Readonly<Record<string, DropConsequence>>`, keyed by every lane id and computed in `listCards`.
    - `blockedBy` comes from `issue.dependencies.filter(d => !d.met).map(d => d.key)`. No network call.
  - `MissionControl.moveCard(cardIdOrKey, target: AnyLaneId, opts: { readonly confirmed?: boolean }): Promise<{ card: BoardCardView; consequence: DropConsequence }>`
    - It recomputes the consequence from fresh state:
      - `legacy` → throws `Use the standard move for this drop`. The UI never sends these.
      - `refused` → throws its label.
      - `confirm && !opts.confirmed` → throws `ConfirmRequiredError` (exported class) with `.consequence`.
      - `review` → no state change; returns the consequence so the UI opens the drawer.
      - `move` → `importLegacyPlan` inserts a `source: "legacy"` plan artifact revision 1. Then `setCardPlacement`, then `resetAfterMove`.
      - `launch_stage` → `approves` → `setArtifactApproved`, then `dispatch(id, "plan", { stageLaneId })`.
      - `build` → `approves` → approve, then `dispatch(id, "build", { sourceLaneId if target is a build column })`.
  - `placeCardInCustomLane` computes the consequence first.
    - When it is not `legacy` (a stage lane, or a build column for a card with artifacts), it delegates to `moveCard(card, laneId, { confirmed: false })`. A drop that needs a confirm therefore fails with 409 over `/place`; the UI uses `/move` for these.
    - `legacy` keeps today's path.
  - **Dispatch guard (handoff integrity, spec §3.3).**
    - Public `dispatch(id, "build")` on a card with artifacts, or displayed in a stage, computes `dropConsequence(card, "in_progress")`.
    - It throws that consequence's label when the kind is `refused` or `review`, or when the consequence `approves` something. Explicit approval goes through `approveArtifact`.
    - `moveCard` calls dispatch with the internal option `resolved: true`, which skips this guard.
    - Covered paths: the `/dispatch` route, Resume's fresh-dispatch fallback and build-on-drop columns.
  - `approveArtifact(cardIdOrKey, artifactId, expectedRevision, opts: { readonly launchNext?: AnyLaneId | null })`
    - Refuses stale artifacts with `"Revise this plan first: built on spec v2; spec is now v3"`.
    - Sets `approved_at`. A `plan_ready` status becomes `idle`.
    - When `launchNext` is set, it calls `moveCard(card, launchNext, { confirmed: true })`. The approval is already done, so rule 6 passes.
  - `markArtifactViewed(artifactId)`
  - `listCardArtifacts(cardIdOrKey): readonly (CardArtifact & { readonly stale: boolean; readonly laneLabel: string | null })[]`. `laneLabel` is null for deleted lanes ("Earlier stages").
  - `approvePlanAndBuild` throws `"This card uses stage columns; review the plan in its drawer."` when the card has artifacts.
  - Routes:
    - `POST /api/cards/:id/move {laneId, confirmed}` → 200 `{card, consequence}`; 409 `{error, consequence?}` (a confirm-required error includes the consequence).
    - `GET /api/cards/:id/artifacts` → 200 `{artifacts}`.
    - `POST /api/artifacts/:id/viewed` → 200 `{ok}`.
    - `POST /api/artifacts/:id/approve {expectedRevision, launchNext}` → 200 `{card}` or 409.

- [ ] **Step 1: Write failing tests** in `test/missionControl.test.ts`:
  - `moveCard recomputes and demands confirm`: put a card in design with spec v1 viewed. `moveCard(plan)` rejects with `ConfirmRequiredError`. With `{confirmed:true}`, spec v1 gets `approvedAt` and a plan thread is launched.
  - The card in design has spec v1 **unviewed**, and the UI holds a stale "launch" belief. `moveCard(plan, {confirmed:true})` returns `kind "review"`, and no thread is launched.
  - A backward move from plan to design resets `plan_ready` to `idle` and clears `stageLaneId`.
  - Approving a stale artifact rejects with `/Revise this plan first/`.
  - `approvePlanAndBuild` on a card with artifacts rejects.
  - `dispatch(id, "build")` on a card in Plan with plan v1 unviewed rejects with `/Review plan v1 first/`, and no worktree is provisioned.
  - `placeCardInCustomLane(buildColumn)` for a card whose drop needs a confirm rejects with `ConfirmRequiredError`.
  - `listCards()[i].drops["in_progress"]` exists for every card.
- [ ] **Step 2:** In `test/mcpAndServer.test.ts`, assert that `POST /api/cards/:id/move` without `confirmed` on a confirm drop returns 409 with a `consequence.kind`.
- [ ] **Step 3:** Run. Expected: FAIL.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 6:** Commit: `"Stage columns: server move resolver, approve/viewed routes"`.

### Task 8: `claimReviseStep`, revise, and stage Resume

**Files:**
- Modify: `src/runtime/RuntimeStore.ts`, `src/runtime/MissionControl.ts`, `src/server/BoardServer.ts`
- Test: `test/runtimeStore.test.ts`, `test/missionControl.test.ts`

**Interfaces:**
- Consumes: `buildPrompt` `stageRevision` (Task 6), `planSend` (Task 2).
- Produces:
  - `RuntimeStore.claimReviseStep(input: { scope; cardId; cardLabel?; artifactId; expectedRevision; upstreamArtifactId: string | null; feedback: string; hasWorktreeOrPrOrClosed: boolean }): { stepId; stepToken; attempt; threadId: string | null }`. In one transaction, it:
    - Accepts status `plan_ready`, `idle`, `stopped` or `failed`. It throws on any other status, including `orphaned`, and when `hasWorktreeOrPrOrClosed`.
    - Throws `/revision changed/` when the artifact isn't the lane's latest or `expectedRevision` differs.
    - Upserts the placement to the artifact's `lane_id` and sets `stage_lane_id`, `stage_upstream_artifact_id` and `stage_feedback`.
    - Sets `mode = "plan"`, status `starting` and `active_thread_id = artifact.thread_id`, then mints the token.
  - `MissionControl.reviseArtifact(cardIdOrKey, artifactId, expectedRevision, feedback): Promise<BoardCardView>`
    - It computes `planSend(stage lanes left of the artifact's lane)` at claim time.
    - With a `threadId`, it calls `bridge.sendThreadMessage` with the stage preset, `upstreamArtifacts` and a `### Revision Request` section (the current artifact plus feedback, fenced). Then it calls `attachLaunchedThread`.
    - With a null `threadId`, or when `sendThreadMessage` throws an error matching `/not.?found/i`, it calls `markLaunchFailed`. It then falls back to `dispatch(id, "plan", { stageLaneId: artifact.laneId, extraInstruction: <current artifact + feedback> })`.
    - The fallback still writes `stage_lane_id` through the claim, as Task 6 does.
  - Route: `POST /api/artifacts/:id/revise {expectedRevision, feedback}` → 200 `{card}` or 409.
  - **Stage Resume (spec §3.5).** In `MissionControl.resume`, when `exec.stageLaneId` is set:
    - The prompt restates the stage's `board_report_status` contract (`` `status: "plan_ready"` `` with `` `planMarkdown` ``, or `` `status: "needs_you"` `` for a question). It doesn't rely on the bare "call board_report_status" line.
    - If `sendThreadMessage` throws `/not.?found/i`, it calls `markLaunchFailed` and falls back to `dispatch(id, "plan", { stageLaneId: exec.stageLaneId, resolved: true })`, instead of throwing.
    - An agent that ends in prose is already reconciled to `stopped` (`reconcileThreadStatus`), so Resume is the way back. Nothing captures prose.

- [ ] **Step 1: Write failing tests:**
  - `revise of spec after plan ran messages design thread`:
    - The design thread is T1. Spec v1 is approved. Plan runs on T2 and reports.
    - Move the card back to design and call `reviseArtifact(spec v1, 1, "tighten scope")`.
    - Expect `bridge.sentMessages.at(-1).threadId === T1`, and the message includes `"tighten scope"` and `` `status: "plan_ready"` ``.
    - After the agent reports, spec v2 has `feedback === "tighten scope"`.
  - Revise while `orphaned` throws. Revise after a worktree exists throws.
  - With a missing thread, it falls back to a launched plan thread and the placement stays on the design lane.
  - Stage Resume:
    - A stopped Design step resumed via `resume()` sends a message containing `` `status: "plan_ready"` `` and keeps the placement.
    - With `bridge` throwing `not_found` on `sendThreadMessage`, it launches a fresh plan thread on the same stage lane.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `"Stage columns: claimReviseStep and revise route"`.

### Task 9: Kill tests K1 (chaining) and K2 (zero change)

**Files:**
- Create: `test/stageChain.test.ts`

**Interfaces:**
- Consumes: everything above, through the `MissionControl` public API and `reportStatusFromAgent` with the step token taken from the launched prompt.
  - Add a helper `tokenOf(prompt)` that extracts `stepToken: "…"`.

- [ ] **Step 1: Write the K1 test**, following spec §9 K1 steps 1–3:
  1. Design preset; move the card to Design.
  2. Three `needs_you` reports and `replyToCard` round-trips.
  3. A `plan_ready` report with `"SPEC-N-BODY"`.
  4. Mark viewed, then `moveCard(plan, {confirmed:true})`. The plan prompt contains `"SPEC-N-BODY"`.
  5. Report a plan `"PLAN-M-BODY"`, approve it, then `moveCard("in_progress")`. The build prompt contains both bodies.
  6. In a second card: spec approved, then the plan arrives. Revise the spec to v2 and approve it, so the plan is stale.
     - `listCards` drops: `drops.in_progress.kind === "review"` from Plan.
     - Dropping from Design to In Progress gives a `build` whose `send` excludes the plan, and the label contains `"stale, not sent"`.
- [ ] **Step 2: Write the K2 test.** On a board with **no** stage columns, record `bridge.launchedThreads`, the `dispatch` modes, the placements and `displayLane` for:
  - Queue → In Progress
  - a park column
  - a `plan`-on-drop column with no stage kind
  - a `build`-on-drop column
  - In Review → In Progress (Fix)

  Assert:
  - every `drops[target].kind` is `"legacy"`;
  - no `card_artifacts` rows exist;
  - the plan-on-drop card has `lane === "in_progress"` and `displayLane === "in_progress"`;
  - the legacy plan flow still writes `planMarkdown`.
- [ ] **Step 3:** Run `node --test test/stageChain.test.ts`. Expected: PASS. Earlier tasks implemented the behavior; if anything fails, fix it in the owning module and note it in the commit.
- [ ] **Step 4:** Commit: `"Stage columns: K1 chaining and K2 zero-change kill tests"`.

### Task 10: UI for presets, hint, grid widths, glyphs and badges

**Files:**
- Modify: `src/server/ui/index.html`

**Interfaces:**
- Consumes: `lanes[].stageKind`, `cards[].stage`, `POST /api/lanes/preset`.
- UI behavior:
  - **Column menu:** the existing add-column modal gains two preset buttons, "+ Plan column" and "+ Design → Plan".
    - When fewer than 2 slots are free, "+ Design → Plan" is disabled with a `title` reason.
    - Plain custom-column creation still offers `on_drop`.
  - **Hint:** a dismissible one-line hint under the board header, "Want a plan before building? Add a Plan column from the column menu". It is shown only when no stage lane exists. Dismissal is stored in `localStorage["t3b.stageHintDismissed"]`.
  - **Grid:** `@media (max-width: 1099px) { .board-grid.has-custom { grid-template-columns: repeat(N, minmax(185px, 1fr)); } }`, keeping however the existing rule sets N.
  - **Lane headers:** prefixed with ✎ for design and ☰ for plan.
  - **Badges** follow the spec §3.2 badge table:
    - "Designing…" / "Planning…"
    - "? Agent asked"
    - "Spec v2 ready"
    - "Spec v2 draft"
    - "✓ Spec v2"
    - "⚠ Plan v3 stale"
    - Stopped or failed: today's badge plus a Resume action.

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** Run `npm run typecheck && npm test`. Expected: PASS. `mcpAndServer` serves the HTML.
- [ ] **Step 3: Manual check.** Use the `run` skill to start `npm run demo` and open the board at 1024px wide.
  - Add "+ Plan column". Queue, Plan, In Progress and In Review are visible together without horizontal scrolling (spec §6 test).
  - At 960px, In Progress is reachable with one horizontal scroll.
  - Add "+ Design → Plan" on a fresh board. It must still lay out cleanly; the spec sets no no-scroll requirement here.
  - The hint disappears once a stage column exists.
- [ ] **Step 4:** Commit: `"Stage columns UI: presets, hint, widths, glyphs, badges"`.

### Task 11: UI drag labels, confirms and stage drops

**Files:**
- Modify: `src/server/ui/index.html`

**Interfaces:**
- Consumes: `card.drops[laneId]` (Task 7) and `POST /api/cards/:id/move`.
- UI behavior:
  - **Lane hint and allowance:** `laneDropHint`/`canDropOnLane` first read `draggedCard.drops?.[laneId]`.
    - When the kind is `legacy`, they fall through to the existing code unchanged, using `drop.label` when one is present.
    - `refused`: not allowed; the label is shown dimmed.
    - Every other kind is allowed and shows its `label`.
  - **`handleLaneDrop`:** when `drops[target]` is not `legacy`/`reorder`:
    - `confirm` → `confirmDialog({ title: label, confirmLabel: approves ? "Approve & continue" : "Continue" })`. Then `POST move {laneId, confirmed:true}`. Without a confirm, send `confirmed:false`.
    - A 409 with `consequence.confirm` re-prompts once with the server's label. This covers a stale cache.
    - A response with `consequence.kind === "review"` opens the drawer for `artifactId` with the target preselected (Task 12).
    - A `move` with `offerStart` opens the drawer.
  - **`canParkCard`** mirrors Task 4's stage-aware rule when the card is displayed in a stage lane. It is unchanged otherwise.

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 3: Manual check in the demo:**
  - Queue → Plan shows "Start planning · no spec · agent, no worktree" and launches with no confirm.
  - Queue → In Progress shows today's "Drop to dispatch Build agent".
  - A refused drop is dimmed with its reason.
- [ ] **Step 4:** Commit: `"Stage columns UI: server-computed drop labels and confirms"`.

### Task 12: UI review drawer

**Files:**
- Modify: `src/server/ui/index.html`

**Interfaces:**
- Consumes:
  - `GET /api/cards/:id/artifacts`
  - `POST /api/artifacts/:id/viewed`, `/approve`, `/revise`
  - `/api/cards/:id/reply`, `/dismiss`
- UI behavior:
  - **Width:** at `min-width: 1000px` the drawer is `width: min(680px, 55vw)`. Below that it is `position: fixed; inset: 0`. `f` toggles a `.drawer-full` class.
  - **Sticky header:**
    - Revision selector `v1 · v2 · v3`.
    - "from spec v2" lineage link.
    - Stale warning: "built on spec v2; spec is now v3".
    - "T3 thread ↗" link from `activeThreadUrl`.
  - **Body:** `renderMarkdown(artifact.markdown)`. The issue body and summary sit below it in a collapsed `<details>`.
  - **Viewed ping (spec §3.4):**
    - A 2-second timer starts when a revision the user opened is rendered and visible (`IntersectionObserver` on the body, drawer open).
    - It is cancelled on revision switch or close. On fire it sends `POST viewed` once.
    - An automatic refresh does not count:
      - If the refresh carries the same revision id that is already on screen, the timer keeps running.
      - If it brings a **new** revision, the drawer keeps showing the old one, adds a "v3 arrived · Show" notice, and starts no timer until the user clicks Show.
  - **Sticky footer:**
    - **Approve & start {next}:** `launchNext` is the next lane right of the stage (the next stage or `in_progress`), or the preselected target from rule 6, then "Approve & build".
    - **Approve only**
    - **Revise:** focuses a textarea.
    - **Return to Queue**
    - The Approve buttons are disabled for stale artifacts, and a stale artifact shows "Revise first".
    - A stage with no artifact shows only **Start {stage}** (calls `POST /api/cards/:id/dispatch {mode:"plan"}`; Task 6 makes `dispatch` pick up the stage placement) and Return to Queue.
  - **Keys:** `Cmd/Ctrl+Enter` approves and starts, but only when the textarea is not focused. Inside the textarea it sends the Revise. `Shift+Enter` is Approve only, `r` focuses Revise, and `Esc` closes.
  - **Design Q&A:** when `status === "needs_you"`, show:
    - `execution.summary` in full, as "Agent asks";
    - a multi-line reply box, where `Cmd/Ctrl+Enter` sends to `/reply` and `r` focuses the box (spec §6);
    - the thread link.
  - **Earlier stages:** a collapsed section lists artifacts whose `laneLabel === null`, read-only.
  - The legacy Approve & Build button is hidden when `card.artifactCount > 0`.

- [ ] **Step 1:** Implement.
- [ ] **Step 2:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 3: Manual check in the demo.** The demo uses MockT3Bridge, so simulate agent reports with `curl` to the MCP `board_report_status` and the token from the hub log. Put that `curl` command in a scratchpad script.
  - Viewing for 2 seconds flips the badge from "ready" to viewed.
  - Approve & start Plan launches.
  - Approving a stale plan is disabled.
- [ ] **Step 4:** Commit: `"Stage columns UI: review drawer"`.

### Task 13: UI Now view

**Files:**
- Modify: `src/server/ui/index.html` (`renderNowView`, around line 1075)

- [ ] **Step 1:** Change the filter so a stage card appears exactly once:
  - in the top group (tagged with ✎/☰ and the stage label) when `attention === "needs_you"` or the status is running or starting;
  - otherwise under a group per stage lane.

  This replaces the current rule that hides custom-lane cards that are running or `needs_you`.
- [ ] **Step 2:** Run `npm test`. Then do a manual check at 900px width: a card in Plan with "Plan v1 ready" appears once, in the top group.
- [ ] **Step 3:** Commit: `"Stage columns UI: Now view shows stage cards once"`.

## Phase 1b

### Task 14: `m` "Move to…" keyboard menu

**Files:**
- Modify: `src/server/ui/index.html`

- [ ] **Step 1:** Implement the menu:
  - Make cards focusable (`tabindex="0"`) if they aren't already.
  - `m` on a focused card opens a listbox of every lane except the card's own. Each row shows the lane label and `drops[lane].label`, or the legacy `laneDropHint` text. Refused rows are dimmed and skipped by the arrow keys.
  - Enter runs `handleLaneDrop(card.id, lane)`, so confirms are identical. Esc closes and restores focus to the card.
  - Ignore `m` while typing in an input or textarea.
- [ ] **Step 2:** Run `npm test`. Then check manually that keyboard-only Queue → Plan works and that the confirm appears for a viewed spec.
- [ ] **Step 3:** Commit: `"Stage columns UI: m Move-to menu"`.

## Phase 3

### Task 15: Opt-in repo files at Build

**Files:**
- Create: `src/runtime/artifactFiles.ts`, `test/artifactFiles.test.ts`
- Modify: `src/runtime/MissionControl.ts` (the `dispatch` build path, right after `setStepWorktree` and before `buildPrompt`)

**Interfaces:**
- Produces:
  - `slugify(title: string): string`
    - Lowercase. Runs of characters outside `[a-z0-9]` become `-`. Trim the `-`. Cut to 50 characters, then trim a trailing `-`.
    - An empty result becomes `"untitled"`.
  - `resolveArtifactPath(template: string, vars: { date: string; issue: number | string; slug: string }, worktreePath: string): string`
    - Substitutes `{date}` (`YYYY-MM-DD`), `{issue}` and `{slug}`.
    - Throws `/outside the worktree/` for absolute templates or when `path.resolve(worktree, p)` is not inside the worktree.
  - `materializeArtifacts(input: { worktreePath; files: readonly { path: string; markdown: string }[]; message: string }): { committed: boolean; written: readonly string[]; skipped: readonly string[]; error?: string }`
    - Skips files whose current content is identical (resume).
    - Writes the rest (`mkdir -p`), then `git add` and `git commit -m message`, run through `execFileSync`. Normal hooks apply, so there is no `--no-verify`.
    - On commit failure it returns `committed: false` with the error and leaves the files written.
- Build path:
  - For each sent artifact whose lane has `artifactPath`, resolve the path and materialize it, with the message `"Add {spec|plan} for #{n}"`.
  - If `committed === false` and files were written, append to the prompt: `### Uncommitted Artifacts` listing the paths, plus "commit these files first".
  - If two artifacts resolve to the same path, or a path fails to resolve, write none of them. The Build still launches, and the prompt gets a `### Artifact Files Skipped` note with the reason.

- [ ] **Step 1: Write failing tests** in `test/artifactFiles.test.ts`, using a temporary git repo created with `git init` and the pattern from `GitWorktreeProvisioner` in `test/missionControl.test.ts`:
  - `slugify("Fix: Ümlaut & Co!!")` returns `"fix-mlaut-co"`.
  - `slugify("日本語")` returns `"untitled"`.
  - `slugify` of a 60-character title has length ≤ 50 and does not end in `-`.
  - `resolveArtifactPath rejects escapes`: `"../x.md"` and `"/etc/x.md"` throw. `"docs/{date}-{slug}.md"` resolves inside the worktree.
  - Two lanes with the template `"docs/{slug}.md"` → nothing is written and the build prompt contains `"### Artifact Files Skipped"`.
  - `materializeArtifacts` creates one commit containing both files. Calling it again with the same content skips both and makes no new commit.
  - A failing `pre-commit` hook (`exit 1`) gives `committed: false` and leaves the files on disk.
  - In `test/missionControl.test.ts`, a build with a lane `artifactPath` and a `GitWorktreeProvisioner` produces a first commit on the branch containing the spec file.
- [ ] **Step 2:** Run. Expected: FAIL.
- [ ] **Step 3:** Implement. Expose `artifactPath` in the lane edit modal: one text input with the placeholder `docs/specs/{date}-{slug}.md`.
- [ ] **Step 4:** Run `npm run typecheck && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `"Stage columns: opt-in artifact files as first Build commit"`.

### Task 16: README, dist and the final check

**Files:**
- Modify: `README.md`, `dist/**` (generated)

- [ ] **Step 1:** Add a README section, "Plan and Design stages (optional)". It covers:
  - the two presets;
  - what a drop label means;
  - review, Approve, Revise and the keys;
  - `artifactPath` templates;
  - "agents run in your project root; stage presets tell them not to write files".
- [ ] **Step 2:** Run `npm run build && npm run typecheck && npm test`. Expected: the build exits 0 and every test passes. Report the counts.
- [ ] **Step 3:** Run `git status`. Only `README.md`, `dist/` and files from earlier tasks have changed.
- [ ] **Step 4:** Commit: `"Stage columns: README and rebuilt dist"`.

---

## Spec coverage map

| Spec | Task |
|---|---|
| §3.1 data model, presets, cap, after_queue | 1 |
| §3.2 mode, `stage_lane_id`, claim upsert, sticky rule | 3, 4 |
| §3.2 stage state, reset on move, badges, attention | 2, 3, 4, 10 |
| §3.2 Now view | 13 |
| §3.2 Return to Queue keeps artifacts and resets stage; Earlier stages | 3 (`dismissToQueue`), 5 (rule 1), 7 (`listCardArtifacts`), 12 |
| §8 stage-aware `canParkCardInCustomLane` | 4, 11 |
| §3.3 entry rule, ordered rules 0–8, confirm policy | 5, 7, 11 |
| §3.3 handoff integrity, every launch path | 6, 7 (`moveCard`, dispatch guard, `approvePlanAndBuild`, `/place`) |
| §3.3 `m` menu | 14 |
| §3.4 drawer, widths, viewed ping, keys | 12 |
| §3.5 Design loop, explicit final signal, stage Resume and its fallback | 3, 6, 8, 12 |
| §3.5 `claimReviseStep` | 8 |
| §3.1 and §3.6 lineage-based prompts, `card_artifacts`, stale, never send stale | 2 (C3, C5), 6, 7 |
| §3.6 opt-in repo files | 15 |
| §3.7 Superpowers presets, no file writes | 6 |
| §6 widths and the 1024px test | 10 |
| §7 glyphs and dimmed refusals | 10, 11 |
| §9 K1, K2 | 5, 9 |
| §9 K3, K4 | Not code. Run after the release, with users and dogfooding. |
| O3 hint and README | 10, 16 |
