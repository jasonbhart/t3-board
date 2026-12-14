# Stage Columns: optional Design → Plan → Build on the board

Status: Draft v3 · 2026-12-14. Round 3 review fixes and owner decisions merged; targeted round 4 review comes next.

Origin: council of Fable, Astra, Grok and Carbon.

- **Selection vote** (Borda count, 4 points for first place down to 1 for fourth): D 16, A 8, B 8, C 8. All four members ranked D first.
- **Round 3 verdicts:** all four said "ship with fixes". Every fix below cites who raised it.

**Markers:**

- **[call]** means the author or council decided it and the owner has not confirmed it.
- **owner** means the owner decided it.

## 1. Intent

T3 Board is a Kanban board for T3 Code. Each card is a GitHub issue, and moving a card can launch an AI agent. Today the only pre-build step is a single Plan action, and a card that is planning jumps to In Progress.

This feature makes pre-build work optional **stage columns**:

- **Default:** Queue → In Progress (build). No change from today.
- **Plan first:** Queue → **Plan** → In Progress. The card stays in Plan while the agent plans and while the plan waits for review.
- **Superpowers-style:** Queue → **Design** → **Plan** → In Progress. Design is a conversation that ends in a spec. Plan turns the approved spec into a task-by-task plan. Build implements the plan and opens a PR.
  - Each approved **artifact** (a spec or a plan) feeds the next stage.
  - Queue plays the role of "Backlog"; the presets add no separate Backlog column. **[call]** (Grok, Carbon)

**Success (owner):** broad open-source adoption by T3 Code users. A newcomer finds the default board unchanged. A power user adds stages in one click.

**Owner constraints:**

- Custom columns that launch Plan or Build on drop stay. **owner**
- About 2 weeks of work for one maintainer.
- Comfortable at 600–1000px and keyboard-operable.
- Every drag states its consequence before the drop.
- Nothing is written to GitHub by default.

## 2. Goals, non-goals, anti-goals

**Goals:**

- A sticky Plan column, added from a one-click preset.
- Design and Plan stages chained left to right, each approved artifact injected into the next stage's prompt.
- A Design stage you can talk to from the card.
- One review surface for artifacts, with approval bound to an exact, viewed revision.

**Non-goals for v1:**

- A workflow builder: no graphs, edges or conditions.
- Block comments, a diff viewer, a Review Inbox.
- Human editing of artifacts.
- Posting artifacts as issue comments.
- Collapsible rails.
- Task-by-task checkpoints inside Build.

**Anti-goals** (failure even if it technically works):

- A board with no stage columns behaves differently from today.
- An existing launch-on-drop column changes behavior.
- A drop launches or approves something the user didn't expect.
- An approved spec silently fails to reach Plan, or Build runs without the approved upstream artifacts.
- Abandoned ideas leave branches, files or comments on GitHub.

## 3. Core experience

### 3.1 Stage columns (data model) [call]

A **stage column** is a custom column with `on_drop = 'plan'` and a new optional field on `custom_lanes`:

| Field | Type | Meaning |
|---|---|---|
| `stage_kind` | `'design' \| 'plan' \| NULL` | NULL keeps today's behavior exactly: the card jumps to In Progress. Setting it makes the column sticky, picks the prompt preset and labels the artifact "Spec" or "Plan". |
| `artifact_path` | `TEXT NULL` | Opt-in repo path template, written at Build (§3.6). |

The v1 draft's `confirm_drop` column is **dropped**. Confirm behavior is now fixed by the kind of drop (§3.3), so existing columns can't change. Raised by Fable, Grok and Carbon.

**Rules:**

- Stage columns may only use `anchor = 'after_queue'`. Raised by Astra, Fable, Grok and Carbon.
- A stage's **predecessor** is the nearest stage column to its left, in the board's current order. Park or build columns in between are ignored.
- Prompts follow the artifact lineage (`upstream_artifact_id`), not column order. Reordering columns never rewrites history.
- Stage columns count toward the existing 6-custom-column cap. The "+ Design → Plan" preset needs two free slots; if they aren't free, it is disabled and the reason is shown.

**Presets** in the column menu, all `after_queue`:

- **"+ Plan column"**: `stage_kind = plan`.
- **"+ Design → Plan"**: two columns, `design` then `plan`.

### 3.2 Card state in a stage column

**Execution:**

- Both stages dispatch `mode: "plan"`. Design is not a new execution mode, because `recordStepReport` accepts `plan_ready` only from plan mode (Grok, Carbon).
- `card_execution` gains `stage_lane_id`, which records which stage the step belongs to (Fable).
- `stage_kind` **replaces** `buildPrompt`'s "draft an implementation plan" paragraph with the stage's own preset (Grok, Astra).

**Placement:**

- `placeCardInCustomLane` dispatches before it writes the placement, so for stage launches the claim itself must **upsert** `card_placements` to the target stage column in the same transaction (Carbon, Astra).
- Build launches and `stage_kind = NULL` launches still delete the placement, as today.

**Sticky statuses:** a card in a stage column stays there while its status is any of these, provided it has no worktree and no open PR (Carbon added `stopping` and `orphaned`):

- `starting`, `running`, `stopping`, `needs_you`, `plan_ready`
- `stopped`, `failed`, `orphaned`
- `idle` with an approved artifact in that stage

`deriveCardLane()` stays the authoritative lane; the stage column only changes where the card is shown.

**Badges and the Needs-you count:**

| State | How it's derived | Badge | Needs-you count |
|---|---|---|---|
| Working | `starting`, `running` | "Designing…" or "Planning…" | no |
| Agent asked | `needs_you` | "? Agent asked" | yes |
| Ready for review | `plan_ready`, latest revision not approved | "Spec v2 ready" | yes |
| Approved, next stage not started | status set to `idle` on Approve only; `card_artifacts.approved_at` set | "✓ Spec v2" | **no** |
| Stopped or failed | as today | as today, plus a Resume action | as today |

`deriveAttentionBucket` must stop counting an approved latest revision as Needs-you (Grok, Astra, Fable, Carbon).

**Now view:** below 940px the Auto view switches to Now. Now currently hides running and `needs_you` cards in custom columns; that filter must leave stage-column cards alone (Grok, Carbon).

**Return to Queue:**

- Keeps every artifact row and approval.
- Re-dropping the card into a stage column shows the existing artifact. It doesn't start a new run until you choose Revise.
- Artifacts of a deleted stage column stay reviewable from the card's drawer under "Earlier stages". **[call]** (Astra, Grok)

### 3.3 Dragging, consequences and confirms

`laneDropHint` and `canDropOnLane` already exist; they are refactored into one pure function, `dropConsequence(card, lane)` (Fable). It is keyed off `displayLane`, not `lane` (Carbon). The drag labels and the keyboard menu both use it.

**Confirm policy [call]:**

- **Launches never confirm.** This matches today's Queue → In Progress and existing launch-on-drop columns (Carbon).
- **Approvals always confirm** with one line, accepted with Enter. Existing columns are unaffected because they never approve (Astra, Carbon).

**Entry rule: optional and forgiving.** The owner asked for "the most flexible but best UX"; this rule is the author's answer, awaiting confirmation.

- **Optional.** Any card can go from Queue to any stage, skip stages, or go straight to In Progress.
- **The safe path is the one-gesture path.** Moving an approved artifact forward is a single drop.
- **Skipping is allowed, never silent.** Dropping past an unapproved artifact works. The label names exactly what will be left out, and a one-line confirm follows.
- **Nothing is trapped.** Backward drags move the card without launching anything, and Return to Queue always works.
- **Approved work always carries forward.** Unapproved drafts never reach a prompt.

| From → To | Label | On drop |
|---|---|---|
| Queue → Design | "Start design · agent, no worktree" | Launch, no confirm. Card stays. |
| Queue → Plan | "Start planning · no spec" | Launch. Card stays. |
| Stage, revision N `plan_ready`, viewed → next stage | "Approve spec v2 & start planning" | Confirm, approve N, launch next. |
| Stage, revision N never viewed → next stage | "Review spec v2 first" | Opens the drawer with the target preselected. |
| Stage, approved → next stage | "Start planning from spec v2" | Launch, no confirm. |
| Plan `plan_ready`, viewed → In Progress | "Approve plan v3 & build · creates worktree" | Confirm, approve, build. |
| Design `plan_ready` or approved → In Progress (skipping Plan) | "Approve spec v2 & build (no plan)" | Confirm, approve, build with the spec. |
| Card with an unapproved artifact → past it (for example Plan with plan v3 unapproved → In Progress) | "Build without plan v3 · draft is not sent" | Confirm, then launch. Only approved artifacts go into the prompt. |
| Backward (Plan → Design) | "Move back to Design · no agent" | Moves the card with no launch and keeps all artifacts. Revise in the drawer continues the dialogue. Downstream artifacts go stale once a new spec is approved. |
| Any card while running or `needs_you` | "Busy" or "Answer the agent first" | Refused. |
| Blocked card → In Progress | "Blocked by #12" | Refused. |
| No stage columns, Queue → In Progress | unchanged | One drop, no confirm. |

The labels say "agent, no worktree", not "read-only". Stage threads run in the project root under the default runtime mode, so the "no file writes" rule is only prompt text (Carbon).

**Handoff integrity (Astra):** the server, not the UI, decides every launch path. Every path checks the artifact lineage and blockers atomically before launch:

- drag
- `m` menu
- the drawer buttons
- the legacy Approve & Build button
- custom build-on-drop columns

For a card in a stage chain, Build uses the stage artifacts, never the legacy `plan_markdown` slot.

**Keyboard:** `m` on a focused card opens a new "Move to…" menu. It lists every lane with its `dropConsequence` label. Arrow keys choose and Enter runs, including any confirm. The board has no keyboard move today, so this is new work (§9).

### 3.4 Reviewing an artifact

The existing **detail drawer, widened**, is the review surface. All four members agreed. **[call]**

**Width (fixed per Fable and Carbon; v1's numbers didn't add up):**

- At 1000px wide and above, the drawer is `min(680px, 55vw)` beside the board.
- Below 1000px it **overlays the whole board**.
- `f` toggles full width.

**Layout when an artifact exists:**

- **Sticky header:**
  - Revision selector `v1 · v2 · v3`.
  - "from spec v2" lineage link; a stale warning sits here (§3.6).
  - "T3 thread ↗".
- **Body:** the rendered markdown. Issue body and summary are collapsed below it.
- **Sticky footer:**
  - **Approve & start {next}**: `Cmd/Ctrl+Enter` when the feedback box is *not* focused. On the last stage it reads "Approve & build".
  - **Approve only**: `Shift+Enter`.
  - **Revise** (`r`) focuses the feedback box. `Cmd/Ctrl+Enter` inside the box sends the Revise.
  - **Return to Queue**.
  - `Esc` closes the drawer.

**Viewed:**

- `card_artifacts.viewed_at` is set by an explicit `POST /artifacts/:id/viewed`, which the drawer sends once the artifact body has been visible for 2 seconds.
- An automatic refresh doesn't count unless that revision was already the one on screen (Fable, Grok, Carbon, Astra).

### 3.5 Conversation: the Design stage and Revise

**The Design loop** reuses `needs_you` and `replyToCard`:

- The preset tells the agent to ask **one question at a time** via `board_report_status(status: "needs_you", summary: <question>)`.
- The agent proposes 2–3 approaches, then reports `plan_ready` with the spec once you agree.

**History [call]:**

- Today only the latest `summary` and a roughly 117-character reply preview are stored (Fable, Carbon, Astra).
- The drawer therefore shows **the latest question in full** plus a multi-line reply box.
- Earlier exchanges live behind "T3 thread ↗". Storing full Q&A text is deferred.

**Explicit final signal (Astra):**

- Only a `plan_ready` report creates an approvable artifact.
- An agent that stops in prose leaves the card `stopped` with **Resume**. Resume keeps the placement and repeats the `board_report_status` contract.
- Thread prose is **never** captured as a spec. Grok and Astra overruled v1's fallback.

**Revise is a new `claimReviseStep`.** All four members found that v1's "reuse the resume path" can't work:

- `claimResumeStep` rejects `plan_ready`.
- `claimStep` nulls `active_thread_id`.
- Both delete the placement.
- `active_thread_id` is overwritten once Plan runs.

`claimReviseStep(cardId, artifactId, expectedRevision)`:

1. Accepts `plan_ready` and approved `idle`.
2. Keeps the placement.
3. Binds to **`card_artifacts.thread_id` of that artifact**, so revising a spec messages the Design thread, not the Plan thread.
4. Mints a new step token.
5. Sends a prompt that restates plan mode, the stage preset and the `plan_ready` + `planMarkdown` contract, followed by your feedback.

If the thread is missing, or T3 reports `not_found`, it falls back to a fresh `dispatch("plan")` seeded with the current artifact and your feedback. Budget: about 1 day (Fable).

### 3.6 Artifacts, chaining and storage

**Table** **[call]**:

```
card_artifacts(
  id, scope, card_id, lane_id, stage_kind, revision,
  markdown, source, feedback, thread_id, upstream_artifact_id,
  viewed_at, approved_at, created_at
)
```

- Rows are immutable apart from `viewed_at` and `approved_at`.
- When a stage step reports `plan_ready`, `recordStepReport` writes a new revision, using `card_execution.stage_lane_id` to tell Design from Plan.
- The legacy `plan_markdown` slot stays for the Plan button on cards that aren't in a stage chain. The Plan button on a card that *is* in a chain writes to `card_artifacts`.

**Chaining:**

- Launching a stage or Build injects every approved upstream artifact in its lineage as `### Approved Spec (v2)` and `### Approved Plan (v3)`.
- **Stale** is computed when read, not stored: an artifact is stale if its `upstream_artifact_id` is not the latest approved revision of its predecessor.
- If a spec is re-approved while Plan is running, the plan that arrives is shown as stale ("built on spec v2; spec is now v3") and can't be approved until it is revised.

**Storage:**

- **Default: local SQLite only.** Nothing touches the repo or GitHub before Build.
- **Opt-in repo files** (column `artifact_path`): after Build has provisioned the worktree and before the agent starts, the board writes each approved artifact to its path and commits it as the **first commit on the Build branch**. The spec and plan are then reviewed in the PR alongside the code.
  - Template variables: `{date}`, `{issue}`, `{slug}`.
  - `{slug}` is `[a-z0-9-]`, at most 50 characters, built from the title.
  - The resolved path must stay inside the worktree.
  - The commit runs the repo's normal hooks. If it fails, the files are left uncommitted and the build prompt tells the agent to commit them.
  - A resumed Build skips files whose content already matches.

**Main-checkout safety: prompt only.** **owner**

- The stage presets tell the agent not to write files (§3.7).
- The board adds no git-status checks or blocking.
- Drop labels say "no worktree" so users know where the agent runs.

### 3.7 Superpowers skills inside a stage [call]

The Design and Plan presets tell the agent to use the Superpowers `brainstorming` and `writing-plans` **process** if it has them:

- one question at a time;
- propose 2–3 approaches;
- bite-sized tasks naming files and tests.

The presets also tell the agent **not to write or commit files** and to return the document through `board_report_status`. The board writes files only on the opt-in path in §3.6.

## 4. Coming back

The Needs-you counter and the card badges ("? Agent asked", "Spec v2 ready", "✓ Plan v3") are the whole return loop.

## 5. Multiple users

Artifacts live in SQLite on each machine in v1. Team visibility comes from opt-in repo files in the PR. Two people approving the same card isn't covered, because the board is single-user and runs on localhost.

## 6. Platforms and input

| Action | Mouse | Keyboard |
|---|---|---|
| Add stages | Column menu, then preset | `Tab` to column menu, then Enter |
| Move a card | Drag, read the label, drop | `m`, arrow keys, Enter |
| Answer the agent | Reply box | `r`, type, `Cmd/Ctrl+Enter` |
| Approve & advance / Approve only | Footer buttons | `Cmd/Ctrl+Enter` / `Shift+Enter` |
| Expand review | `f` button | `f` |

**Widths [call]** (Fable, Carbon):

- `.board-grid.has-custom` uses `minmax(185px, 1fr)` below 1100px.
- **Test:** at 1024px, Queue, Plan, In Progress and In Review are visible together without horizontal scrolling.
- Between 940 and 1024px, In Progress is reachable with one horizontal scroll.
- Below 940px, Auto switches to Now, as today, and Now groups stage cards under their stage.
- The v1 draft's "800px, no scroll" test was unachievable: four system lanes need 840px today.

## 7. Look and feel

- Use the existing styles.
- Add a kind glyph: ✎ for Design, ☰ for Plan.
- Drag labels use the column header style.
- Refused drops are dimmed and show the reason.
- **Readability test:** first-time users predict the outcome of a drop from its label alone in at least 4 of 5 cases.

## 8. Technical approach [call]

**Domain:**

- `stage_kind` and `artifact_path` on `custom_lanes`, with an `after_queue`-only check.
- `stage_lane_id` on `card_execution`.
- Stage-aware `canParkCardInCustomLane`.
- `deriveAttentionBucket` treats an approved revision as not needing attention.
- A pure `dropConsequence`.

**Runtime:**

- `card_artifacts`.
- The claim upserts the placement for stage launches.
- `claimReviseStep`.
- `approveArtifact(cardId, artifactId, revision, { launchNext })`, which checks lineage and blockers atomically.
- One server-side transition resolver used by every launch path.
- Stage presets in `buildPrompt`.

**Build:** materializes and commits opt-in artifacts.

**UI:**

- Drawer layout and widths.
- The `m` menu.
- The Now filter fix.
- Presets.
- `viewed_at` ping.

**Tests:**

- Table-driven `dropConsequence`.
- K1 and K2 below.
- `claimReviseStep` thread binding: revising a spec after Plan has run must message the Design thread.

## 9. Phases and gates

| Phase | Scope | Days |
|---|---|---|
| 1 | `stage_kind=plan` sticky column and preset, claim-time placement, `card_artifacts` + `viewed_at`, drawer review, Approve only, attention fix, `claimReviseStep`, `dropConsequence` refactor, confirm policy, Now filter fix, grid widths | 6 |
| 1b | `m` "Move to…" menu | 1 |
| 2 | Design preset, chaining + stale, Q&A reply in drawer, transition resolver for every launch path, skip/backward drops | 4 |
| 3 | Opt-in repo files at Build | 1.5 |
| | **Total** | **12.5** |

This is above the 1–2 week target. The owner chose to ship all phases as one release. **owner**

**Kill tests:**

- **K1, chaining (Grok, Astra), in CI:**
  1. A scripted card goes through 3 Design replies, then spec vN is approved and the card is dropped on Plan. The plan prompt must contain spec vN verbatim.
  2. Plan vM is approved and the card is dropped on In Progress. The build prompt must contain spec vN and plan vM.
  3. Re-approving the spec must make a Build drop refuse.
- **K2, zero change (Fable, Astra):**
  - On a board with no stage columns, every existing drop produces the same server calls and lane results as before, and Queue → In Progress is one drop with no confirm.
  - Existing launch-on-drop columns behave identically.
  - This is checked on behavior, not on a DOM snapshot.
- **K3, predictability (Fable, Astra):** a prototype at 1024px with Design and Plan, tested by 5–8 T3 Code users. It **fails** if 2 of 5 (or 3 of 8) mispredict a drop, start a build too early, or can't find where to answer the agent within 30 seconds.
- **K4, capture (Carbon):** dogfooding on 10 real issues. It **fails** if more than 25% of Design steps end without a `board_report_status` call. The remedy is stronger preset wording and the Resume reminder, never capturing prose.

## 10. Approaches considered

| Approach | Verdict |
|---|---|
| **D: Sticky Plan Columns + Plan Sheet (Carbon)** | **Won with 16 points; every member ranked it first.** It was the only pitch with several sticky columns and revising inside the agent's existing thread. Its three approve shortcut chords, heading quotes, cost pills and per-column confirm flag were trimmed. |
| A: Plan Lane + Reader (Fable) | 8 points. The per-card drag labels were adopted. The block-comment reader, diff and revision keys were cut. Its own author ranked it 3rd. |
| B: Plan Lane, drag opens review (Astra) | 8 points. Adopted: Approve only, the explicit final signal, stale marking and the handoff resolver. Rejected: drag only opening review, which survives as the "never viewed → review" rule. |
| C: Home column (Grok) | 8 points. Adopted: no change to lane derivation, reuse of the existing drawer, plan-mode-only execution. Rejected: a single stored plan with cold revise. |
| Review Inbox | Deferred. The Needs-you counter covers it. |
| 5th system lane + Triage Deck | Rejected because it ripples through all lane logic. |
| Collapsible 28px rails | Cut in round 3 (Carbon, Fable). A rail can't show drop labels mid-drag. |
| Opt-in issue comments | Cut in round 3 (all four). The tracker has no comment API, re-approvals would spam the issue, and repo files already cover sharing. |
| Human Edit | Deferred past v1 (all four in round 3). |

## 11. Decisions log

**Owner decisions:**

- Custom columns keep Plan and Build on drop. **owner**
- Success means open-source adoption by T3 Code users. **owner**
- A Design → Plan → Implement path is required, modelled on Superpowers. **owner**

**Resolved by unanimous round 3 vote** (owner may override):

- **D1:** human Edit is deferred past v1.
- **D2:** a drag approves after one confirm; a never-viewed revision opens review instead.
- **D3:** opt-in artifacts become the first commit on the Build branch.
- **D4:** issue comments are cut from v1.

**Owner decisions after round 3:**

- **O1, strictness:** the owner asked for "the most flexible but best UX". The author's answer is "optional and forgiving" (§3.3). It is awaiting owner confirmation.
- **O2, release:** all phases ship in one release, about 12.5 days. **owner**
- **O3, discoverability:** the presets live in the column menu, plus a dismissible one-line hint on the board and a README section. The default board is otherwise unchanged. **owner**
- **O4, main-checkout safety:** prompt only, with no git-status guard. **owner**

## 12. Left to the builder

- Exact preset wording. It must state the one-question rule, the no-file-writes rule and the `plan_ready` contract.
- Glyphs, label copy and animation.
- Whether to migrate legacy `plan_markdown` rows. Leaving them is fine.
