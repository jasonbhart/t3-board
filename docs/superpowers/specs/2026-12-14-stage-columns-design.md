# Stage Columns: optional Design → Plan → Build on the board

Status: Draft v1 · 2026-12-14. Written after council rounds 1 and 2; round 3 review comes next.

Origin: council of Fable, Astra, Grok and Carbon.

- **Selection vote** (Borda, 4 points for 1st down to 1 for 4th): D 16, A 8, B 8, C 8. All four members ranked D first.
- **Review verdicts:** pending (round 3).

Markers:

- **[call]** means the author or council decided it and the owner has not confirmed it.
- **owner** means the owner decided it.

## 1. Intent

T3 Board is a Kanban board for T3 Code. Each card is a GitHub issue, and moving a card can launch an AI agent. Today the only pre-build step is a single Plan action, and a card that is planning jumps to In Progress.

This feature turns pre-build work into optional **stage columns**. A team can run any of these:

- **Default:** Queue → In Progress (build). No change from today.
- **Plan first:** Queue → **Plan** → In Progress. The card stays in Plan while the agent plans and while the plan waits for review.
- **Superpowers-style:** Backlog → **Design** → **Plan** → In Progress. This mirrors the Claude Superpowers process:
  1. Design is a conversation that ends in a spec.
  2. Plan turns the approved spec into a task-by-task implementation plan.
  3. Build implements the plan and opens a PR.

Each approved output, called an **artifact**, feeds the next stage.

**Success (owner):** broad open-source adoption by T3 Code users. A newcomer must find the default board unchanged. A power user must be able to add stages in one click.

Owner constraints:

- Custom columns that launch Plan or Build on drop stay. **owner**
- A solo maintainer should be able to build it in about 1–2 weeks.
- It must be comfortable at 600–1000px and fully usable from the keyboard.
- Every drag states its consequence before the drop.
- Nothing is written to GitHub by default.

## 2. Goals, non-goals, anti-goals

**Goals**

- A sticky Plan column, available as a one-click preset.
- Several stage columns, chained left to right. Each stage's approved artifact goes into the next stage's prompt.
- A Design stage you can talk to: the agent asks one question at a time, and you answer from the card.
- One review surface for every artifact, with approval bound to an exact revision.

**Non-goals for v1**

- A workflow builder: no graphs, edges, conditions or branching.
- Block-level comments.
- A rich diff viewer.
- A multi-card Review Inbox.
- Task-by-task execution checkpoints inside Build. Build stays one agent run that ends in a PR.

**Anti-goals** (failure even if it technically works)

- A team that adds no stage columns notices anything different.
- A drop launches an agent or approves an artifact the user didn't expect.
- An approved spec silently fails to reach the plan prompt, or a plan reaches Build without the spec it came from.
- Abandoned ideas leave branches, files or comments on GitHub.

## 3. Core experience

### 3.1 Stage columns (data model) [call]

A **stage column** is an existing custom column with `on_drop = 'plan'` plus three new optional fields on `custom_lanes`:

| Field | Type | Meaning |
|---|---|---|
| `stage_kind` | `'design' \| 'plan' \| NULL` | Selects the prompt preset and the artifact label ("Spec" or "Plan"). NULL keeps today's behavior, where the card jumps to In Progress. |
| `confirm_drop` | `INTEGER DEFAULT 1` | Whether a drop that launches or approves asks for a one-line confirm. The confirm has a "Don't ask again for this column" checkbox. |
| `artifact_path` | `TEXT NULL` | Opt-in repo path template, for example `docs/superpowers/specs/{date}-{issue}-{slug}-design.md`. NULL keeps the artifact local. See §3.6. |

Rules:

- The pipeline is the order of the board's columns from left to right. A stage's **predecessor** is the nearest stage column to its left.
- There are no edges and no transition table.
- **Presets** in the column menu:
  - **"+ Plan column":** stage_kind `plan`, anchored `after_queue`.
  - **"+ Design → Plan":** two columns, `design` then `plan`.
- Users can rename columns and edit their instructions afterwards.

### 3.2 Card states in a stage column

A card **stays in its stage column** while its execution status is `starting`, `running`, `needs_you` or `plan_ready`, or `stopped`/`failed` with no worktree and no open PR. This widens `canParkCardInCustomLane` and stops `claimStep` from deleting the placement for stage launches. `deriveCardLane()` remains the authoritative system lane, and the stage column is only how the card is displayed. **[call]**, raised by Grok and Carbon.

| Status | Card badge | Counts in "Needs you" |
|---|---|---|
| starting / running | spinner, "Designing…" or "Planning…" | no |
| needs_you | "? Agent asked" | yes |
| plan_ready | "Spec v2 ready" or "Plan v3 ready" | yes |
| approved (no successor launched) | "✓ Spec v2" | no |
| stopped / failed | as today | as today |

A card shows in its stage column **and** in the Needs-you count. That count is a counter, not a second card. **[call]**

Fallbacks:

- If a stage column is deleted, its cards fall back to their derived system lane, as parked cards do today.
- A failed planner leaves the card in the column with a Retry action.

### 3.3 Dragging and stating the consequence

While you drag a card, each column shows a one-line label naming the action **for that card**. Columns where the drop isn't allowed are dimmed and show the reason. This takes A's verb labels and D's dimming.

| From → To | Label shown | On drop |
|---|---|---|
| Queue → Design or Plan column | "Start design · launches 1 agent" or "Start planning · read-only agent" | Confirm (if `confirm_drop`), then launch. The card stays. |
| Stage (plan_ready, revision N, **viewed**) → next stage | "Approve spec v2 & start planning" | Confirm, then approve revision N and launch the next stage. |
| Stage (plan_ready, revision N, **never opened**) → next stage | "Review spec v2 first" | Opens the review drawer with the target pre-selected. Nothing is approved. |
| Stage (approved) → next stage | "Start planning from spec v2" | Confirm, then launch. |
| Plan column (plan_ready) → In Progress | "Approve plan v3 & build · creates worktree" | Confirm, then approve and build. |
| Any stage while running or needs_you | "Busy: agent is working" or "Answer the agent first" | Refused. |
| Any → In Progress while blocked | "Blocked by #12" | Refused. |
| Queue → In Progress with no stage columns | unchanged from today | One drop, **no confirm**. |

How the drag approval split was settled:

- Fable, Grok and Carbon wanted confirm-then-approve. Astra wanted the drag to open review.
- The "never opened → open review" rule is Fable's, and it covers Astra's concern: nobody can approve an artifact they have never looked at.
- The rule is **[call]**. Whether to keep it is decision D2 in §11.

Every approval checks again, right before launch, that the revision is still the one shown and that the card has no open blockers. If either check fails, the drop is refused. This was a shared non-negotiable from round 1.

Keyboard:

- `m` on a focused card opens a new "Move to…" menu listing every lane with the same labels. The board has no keyboard move today, so this fills an existing gap. **[call]**
- Arrow keys move through the choices, and Enter runs the selected one, including its confirm.

### 3.4 Reviewing an artifact

The review happens in **the existing detail drawer, widened**. All four members chose this. **[call]**

- **Width:**
  - `min(680px, 100%)`.
  - Under 760px the drawer covers the whole board.
  - `f` toggles full width at any size.
- **Order when an artifact is ready:**
  - Sticky header: revision selector `v1 · v2 · v3`, the "from spec v2" link to its upstream artifact, and a "T3 thread ↗" link.
  - The rendered markdown artifact.
  - The issue body and the summary, collapsed.
- **Sticky footer:**
  - **Approve & start {next stage}** (`Cmd/Ctrl+Enter`). On the last stage it reads "Approve & build".
  - **Approve only** (`Shift+Enter`).
  - **Revise** (`r`): focuses the feedback box.
  - **Return to Queue**.
  - `Esc` closes the drawer.
- **Approve only** records the approval and leaves the card in its column with "✓ Spec v2". This suits research or docs work, and async handoffs. All four members wanted it.
- **Revise** sends your note to the **existing** thread (§3.5) and the agent produces revision N+1. Feedback is stored with the revision it came from.
- **Human Edit** is open decision D1 (§11).

### 3.5 Conversation: the Design stage and Revise

This reuses the existing `needs_you` and `replyToCard` loop. **[call]**, raised by all four members.

1. The Design preset tells the agent to ask **one question at a time** by calling `board_report_status(status: "needs_you", summary: <question>)`. The agent can then propose approaches. When the human agrees, it reports `plan_ready` with the spec markdown.
2. The drawer shows the latest question and the previous exchanges. A multi-line reply box sends the answer through `replyToCard`, which uses the warm thread and keeps the step token. "T3 thread ↗" opens the full transcript for long discussions.
3. **Explicit final signal** (Astra): only a `plan_ready` report creates an approvable artifact. An agent that stops in plain prose leaves the card `stopped` with a "Resume" action. That output is never turned into a spec.
4. **Revise uses the warm thread.** Today `plan_ready` clears the step token (`RuntimeStore` keeps it only for `needs_you`). So Revise reuses the existing **resume** path: `claimStep` issues a new token, and `sendThreadMessage` goes to `active_thread_id`, in plan mode, with the feedback. If the thread is gone, Revise falls back to a fresh planner run seeded with the current artifact and the feedback. Raised by Grok and Carbon.

### 3.6 Artifacts and chaining

**Storage** **[call]**:

- A new SQLite table, `card_artifacts(scope, card_id, lane_id, stage_kind, revision, markdown, source TEXT, feedback TEXT, approved_at, thread_id, upstream_artifact_id)`.
- It replaces the single `plan_markdown`/`plan_revision` slot for stage cards. The old slot stays for the existing Plan button without columns.
- Revisions are never changed after they are written.

**Chaining:**

- Launching a stage or Build injects every **approved** upstream artifact into the prompt under headings: `### Approved Spec (v2)`, then `### Approved Plan (v3)`. This extends how Build already appends `### Approved Plan`.
- If an upstream artifact is re-approved at a new revision, downstream approvals are marked **stale**. The card shows "Plan built on spec v2; spec is now v3". The next drop asks for review again. Raised by Fable and Astra.

**Default: local only.** Nothing touches the repo or GitHub until Build.

**Opt-in repo files:** when a column has an `artifact_path`, Build writes each approved artifact to its path in the new worktree. They become the **first commit on the Build branch**, so the spec and plan are reviewed in the PR next to the code. Abandoned ideas leave nothing behind. Raised by Fable and Carbon. The timing is open decision D3 (§11).

**Opt-in issue comment:** a per-column toggle posts the approved artifact as an issue comment. This is open decision D4 (§11).

### 3.7 The Superpowers skill inside a stage [call]

If an agent has the Superpowers skills installed, `brainstorming` and `writing-plans` would write and commit files in the project checkout. The pre-build stages run without a worktree, so that would dirty the user's main checkout.

So the Design and Plan presets tell the agent to:

- use those skills' **process**: one question at a time, propose 2–3 approaches, and for plans, bite-sized tasks with files and tests;
- **not** write or commit files;
- return the document through `board_report_status`.

The board writes the files itself, and only on the opt-in path in §3.6.

## 4. Coming back

- The "Needs you" counter already gathers questions and ready artifacts.
- Badges on the cards show where each card is: "? Agent asked", "Spec v2 ready", "✓ Plan v3".
- No other retention features; this is a tool.

## 5. Multiple users

- Artifacts are per machine in SQLite in v1. A teammate on another machine can't see them unless the team opts into issue comments (D4) or repo files (D3).
- Two people approving the same card is out of scope. The board is single-user and runs on localhost.

## 6. Platforms and input

| Action | Mouse | Keyboard |
|---|---|---|
| Add stages | Column menu, then a preset | Column menu via `Tab`, then Enter |
| Move a card to a stage | Drag, read the label, drop | `m`, arrows, Enter |
| Answer the agent | Reply box in the drawer | `r`, type, `Cmd/Ctrl+Enter` |
| Approve & advance / Approve only | Footer buttons | `Cmd/Ctrl+Enter` / `Shift+Enter` |
| Expand the review | `f` button | `f` |

Widths:

- **Under 760px:** the drawer covers the board. Columns scroll horizontally as they do today.
- **760–1000px:** stage columns can be **collapsed to a 28px rail** showing their name and count. Click or Enter expands them. Raised by Astra and Carbon. **[call]**
- **Test (Grok's):** at 800px, one Plan column plus the four system lanes must show In Progress without horizontal scrolling. If it doesn't, stage columns collapse by default when they are empty.

## 7. Look and feel

- Use the existing board styling.
- Stage columns get a small kind glyph: ✎ for Design, ☰ for Plan.
- Drag labels use the column header style and show no colour by default. The dimmed-and-reason style marks a column where the drop is refused.
- **Readability test:** a first-time user predicts what a drop will do, from the label alone, in at least 4 of 5 cases.

## 8. Technical approach [call]

- **Domain:**
  - Widen `canParkCardInCustomLane` for stage columns.
  - In `claimStep`, keep the placement when the launch comes from a stage column.
  - Add `stage_kind`, `confirm_drop` and `artifact_path` to `custom_lanes` through a migration.
- **Runtime:**
  - Add the `card_artifacts` table and a `recordStepReport` hook that writes a revision row whenever a stage step reports `plan_ready`.
  - Make `dispatch` aware of stages, adding the upstream artifacts to the prompt.
  - Add `approveArtifact(cardId, artifactId, revision, { launchNext })`.
  - Revise goes through the resume path.
- **Build:** after the worktree is provisioned and before the agent starts, materialize the opt-in artifacts and commit them.
- **UI:**
  - drag labels from a pure `dropConsequence(card, lane)` function, which is unit-tested and also used by the `m` menu;
  - drawer layout for artifacts;
  - the column presets.
- **Tests:**
  - a table-driven `dropConsequence` test;
  - an end-to-end chaining test (§9 K1);
  - a regression test that a board with no stage columns behaves exactly as today.

## 9. Phases and gates

| Phase | Scope | Estimate |
|---|---|---|
| 1 | Sticky Plan column, drag labels and confirm, widened review drawer, Approve only, Revise on the warm thread, `card_artifacts` | about 5 days |
| 2 | Design stage: `stage_kind`, presets, chaining, stale marking, Q&A reply in the drawer | about 4 days |
| 3 | Opt-in repo files at Build, opt-in issue comment, collapsible rails | about 2 days |

The kill tests below are concrete pass/fail checks. Fail any one and we rethink the column-based handoff.

- **K1, chaining (Grok):** a scripted card goes through 3 Design replies, then spec vN is approved, then the card is dropped on Plan. The plan prompt must contain spec vN word for word. Run it in CI.
- **K2, zero change (Grok):** on a board with no custom columns, Queue → In Progress is one drop with no confirm, and the board's DOM and behaviour match the pre-feature snapshot.
- **K3, predictability (Fable and Astra):** show a prototype at 800px with Design and Plan to 5–8 T3 Code users. **Fail** if 2 or more of 5 (or 3 of 8) misjudge what a drop will do, start a build too early, or can't find where to answer the agent within 30 seconds.
- **K4, capture (Carbon):** dogfood on 10 real issues. **Fail** if more than 25% of Design turns end in prose without a `board_report_status` call. The fallback is to capture the stage's markdown from the T3 thread itself.

## 10. Approaches considered

| Approach | Verdict |
|---|---|
| **D: Sticky Plan Columns + Plan Sheet (Carbon)** | **Won, 16 points, all members ranked it first.** It is the only pitch with several sticky columns and warm-thread revise, which the multi-stage requirement needs. Its three approve shortcuts, heading-quote buttons and cost labels were trimmed. |
| A: Plan Lane + Reader (Fable) | 8 points. Its per-card drag labels were adopted. The block-comment reader, diff and revision keys were cut as over budget. Its author ranked it 3rd. |
| B: Plan Lane, drag opens review (Astra) | 8 points. Adopted: Approve only, the rule that an explicit final signal is needed, and stale marking. A drag that only opens review was rejected because it doubles every handoff, though a softer form survives as "never opened → review". The full-panel reader exists only under 760px. |
| C: Home column (Grok) | 8 points. Adopted: keeping the change minimal by leaving lane derivation untouched, and the existing drawer. Rejected: one stored plan and cold revise, which can't chain a spec into a plan. Its author ranked it 3rd. |
| Review Inbox (Fable and Astra, runner-up) | Deferred; the Needs-you counter covers it for v1. |
| 5th system lane + Triage Deck (Carbon, runner-up) | Rejected: changes ripple through all lane logic. |

## 11. Decisions log

**Owner decisions made**

- Custom columns keep Plan and Build on drop. **owner**
- Success means open-source adoption by T3 Code users. **owner**
- Backlog → Design → Plan → Implement must be possible, modelled on Superpowers. **owner**

**Open, to decide before Phase 1 starts**

- **D1, human Edit of an artifact.** A markdown textarea that saves a revision marked "human". The council split 2–2: Grok and Carbon include it, Fable and Astra defer it. Recommendation: **defer to Phase 3**. Repo-file users can edit in their editor, and Revise covers the rest.
- **D2, drag-to-approve.** Recommendation: **confirm, then approve; if the revision was never opened, open review instead** (3 of 4 members, with the guard covering the 4th).
- **D3, when opt-in artifacts reach the repo.**
  - (a) As the first commit on the Build branch (recommended; Fable and Carbon). Nothing is written before Build, and the PR reviews spec, plan and code together.
  - (b) On approval, to a docs branch (Astra). Closer to Superpowers, but it creates a worktree before Build.
  - (c) Not in v1 (Grok).
- **D4, opt-in issue comment.** Recommendation: **include as a per-column toggle, off by default** (Fable, Grok and Carbon; Astra would leave it out).

## 12. Left to the builder

- Exact wording of the Design and Plan presets. They must state the one-question rule, the no-file-writes rule and the `plan_ready` contract.
- Migrating existing `plan_markdown` rows (optional; leaving them in the legacy slot is fine).
- The glyphs, the width of collapsed rails, and animation.
- How many previous Q&A turns the drawer shows (suggest the last 3, with older ones behind "Show all").
