# T3 Board — Architecture & Security Design

T3 Board is a zero-fork, local-first multi-project Mission Control hub for **T3 Code** (`v0.1.16+`), hardened across three rounds of adversarial architecture, security, and UX review.

---

## 1. Core Principles

1. **Zero GitHub repository pollution:** Read-first on GitHub. Never writes proprietary `stage:*`, `t3:*`, or `priority:*` labels, never injects hidden JSON/HTML footers into issue bodies, and never posts automated error spam to shared team repos. The only GitHub mutations are explicit user-initiated native actions: creating plain issues, closing/reopening issues (with confirmation on drag to `Done`), marking a draft PR ready for review (`markPullRequestReadyForReview`), and standard developer branches/commits/PRs (`Closes #N`).
2. **Human-in-the-loop Mission Control:** Humans explicitly trigger **Plan**, **Approve & Build**, **Build**, **Fix PR**, **Stop**, and **Discard worktree**. There is zero unattended background auto-spawning and zero automatic `gh pr merge`.
3. **Single Multi-Project Hub (`BoardHub`):** One loopback HTTP/SSE/MCP server on `127.0.0.1:7840` manages N isolated repositories concurrently, each with its own SQLite database (`~/.t3-board/boards/<repo-hash>.sqlite`), `TrackerAdapter`, `MissionControl` state machine, and git worktrees (`~/.t3-board/worktrees/<repo-hash>/<key>`).
4. **Adapter-isolated future upgrade path:** All tracker operations live behind `TrackerAdapter` and all T3 Code wire contracts live behind `T3Bridge`, allowing T3 Board to wrap future upstream T3 Code plugin slots (PRs `#34534`, `#40222`) or native `issues.*` RPCs without rewriting the core runtime or UI.

---

## 2. System Topology

```text
T3 Code Desktop / Remote Server (v0.1.16+)
  ├── Project Script ("▶ T3 Board") ──► launches / attaches to 127.0.0.1:7840
  ├── In-App Browser Surface        ──► http://127.0.0.1:7840/?project=owner/repo (SSE + REST)
  ├── Global MCP Server             ──► http://127.0.0.1:7840/mcp (2 scoped tools)
  └── Orchestration API v2          ◄── OAuth Bearer + WS RPC (?wsTicket=...&orchestrationProtocol=2)
                                          ├── GET  /api/orchestration/shell
                                          ├── GET  /api/orchestration/threads/:id
                                          ├── RPC  orchestration.launchThread (existing_worktree)
                                          ├── RPC  orchestration.dispatchCommand (thread.stop, message.dispatch)
                                          ├── RPC  orchestration.forceStopThread (orphan escalation only)
                                          ├── RPC  projects.mutate (project.update)
                                          └── RPC  server.getConfig
```

### Key Modules
- [src/runtime/BoardHub.ts](src/runtime/BoardHub.ts) — Multi-project registry (`~/.t3-board/projects.json`), per-repo runtime isolation, T3 Code project auto-discovery, demand-driven background polling (only polls repos with active agents or viewed within 5 minutes), and global MCP `stepToken` routing.
- [src/runtime/MissionControl.ts](src/runtime/MissionControl.ts) — Per-repo state machine, exclusive claim-before-provision dispatch, verified worktree checks, step-conditional Stop & late-launch orphan quarantine, live T3 thread reconciliation, plan revision integrity, and semantic drag-and-drop operations.
- [src/runtime/RuntimeStore.ts](src/runtime/RuntimeStore.ts) — Zero-dependency `node:sqlite` (`WAL`, `busy_timeout = 5000`) store for cached tracker snapshots (pinning cards with local execution state or a custom-column placement, plus concurrent dependency merge safety), scoped execution claims, `step_receipts`, Queue ordering (`card_priorities`, one rank per card), and local custom columns (`custom_lanes`, `card_placements`).
- [src/runtime/WorktreeManager.ts](src/runtime/WorktreeManager.ts) — Real `git worktree` provisioner with `realpathSync` symlink normalization, Git `< 2.31` fallback for `git-common-dir`, dirty-tree protection before branch switches, PR `headSha` verification, a best-effort non-interactive `git fetch origin` before fresh builds, and default-branch resolution (never silently branching off dirty WIP `HEAD`).
- [src/tracker/GitHubTrackerAdapter.ts](src/tracker/GitHubTrackerAdapter.ts) — Single batched GraphQL query fetching the 50 most recently updated `OPEN` + 30 `CLOSED` issues (no pagination yet: older issues outside that window are not shown unless pinned; `totalCount` drives a "50 most recent of N open issues" note in the header), `viewer { login }`, `rateLimit`, `closedByPullRequestsReferences(last: 5, includeClosedPrs: true)` (`last: 2` for closed issues), and `timelineItems(last: 5)` keyed by globally unique PR node ID (with `isCrossRepository`: Fix PR refuses fork branches it cannot fetch or push via origin); pinned cards outside the window are re-fetched by node ID; fail-closed paginated `dependencies/blocked_by`; and targeted PR fix context fetching check runs, top-level reviews, and unresolved inline diff `reviewThreads`.
- [src/t3/T3Bridge.ts](src/t3/T3Bridge.ts) — T3 Code `v0.1.16` client supporting zero-copy-paste auto-pairing via `t3 pair --base-dir ~/.t3`, RFC 8693 form-encoded OAuth token exchange & silent access-token self-rotation, local-origin preference on remote Linux/Tailscale hosts, cross-platform CLI resolution (`t3.cmd` → direct `.exe` with `shell: false` on Windows; PATH + standard install directories on POSIX), and verified WS RPC v2 frames (`headers: []`).
- [src/mcp/McpServer.ts](src/mcp/McpServer.ts) — Streamable HTTP (`2025-03-26`) JSON-RPC 2.0 endpoint exposing only `board_get_task` and `board_report_status` (`202` empty body on notifications, `405` on `GET`, `204` on `DELETE`, MCP `isError: true` on tool validation/auth failures).
- [src/server/BoardServer.ts](src/server/BoardServer.ts) & [src/server/ui/index.html](src/server/ui/index.html) — Loopback-hardened HTTP/SSE server and self-contained dark/light responsive UI (`Now` list below `940px`, 4-lane `Board` at `≥ 940px`).

---

## 3. Execution State Machine & Invariants

```text
idle ──(claimStep)──► starting ──(attachLaunchedThread)──► running ──► needs_you
                         │                                    │            │
                         ├──(launch fail)──► failed           │            │
                         │                                    ▼            ▼
                         └──(Stop race)──► stopping ──► stopped  or  orphaned
                                              ▲
                                              └──(unconfirmed stop / crash recovery)
```

### Enforced Safety Invariants
1. **Claim before checkout mutation:** `claimStep()` acquires an exclusive SQLite `BEGIN IMMEDIATE` lock (`starting`) and clears stale `active_thread_id` **before** `WorktreeProvisioner.provision()` touches git.
2. **Verified worktree binding:** After `orchestration.launchThread`, `MissionControl` compares `projection.thread.worktreePath` against the provisioned path (normalized via `realpathSync`). If missing or mismatched, it immediately interrupts the thread and fails closed.
3. **Honest Graceful Stop, In-Thread Resume & Inline Reply:** `Stop` transitions to `stopping`, immediately broadcasts SSE, and sends a graceful `thread.stop` command (keeping the thread alive to resume). Only **Retry Stop** on an `orphaned` thread (or an unverified worktree abort) escalates to `orchestration.forceStopThread` (`killed` | `released`). **Resume** continues the existing stopped/failed thread via `message.dispatch` with a fresh step token; **Reply** sends an inline user message into a `needs_you` (or `running`) thread while preserving its active step token.
   - **Stop during launch** (no thread id yet) leaves the card in `stopping`; the launch path then stops the late thread (or quarantines it as `orphaned`) and settles to `stopped`, so a second run can never start alongside a launch still in flight.
   - A `needs_you` card with a live thread **refuses a new run** (Reply or Stop first), and **Return to Queue** on it stops the waiting thread first, so no thread is silently abandoned in a shared worktree.
   - A launch RPC that **times out** (60 s) is ambiguous — T3 Code may still create the thread — so the card becomes `orphaned` (confirm Stop) rather than `failed`.
4. **Immutable approved plans:** Only a `plan` step reporting `plan_ready` may update `plan_markdown` and bump `plan_revision` (clearing `approved_plan_revision`). `Approve & Build` verifies the browser's `expectedPlanRevision` atomically in SQLite; non-plan steps cannot overwrite an approved plan.
5. **Payload-fingerprinted MCP receipts:** `step_receipts` stores `(step_id, idempotency_key, token_hash, payload_hash, response_json)`. Exact retries succeed idempotently with the immutable saved response even after terminal token revocation; reusing an idempotency key with a different payload is rejected.
6. **GitHub-aware live thread reconciliation:** `syncNow()` reconciles active `running` / `needs_you` threads against `GET /api/orchestration/threads/:id`. If T3 Board was offline/restarted when an agent finished (`ECONNREFUSED` on MCP), seeing an `idle` thread alongside an open PR or closed/merged issue on GitHub automatically reconciles the card into **In Review** or **Done**. T3 reports a thread `idle` until its first run is queued (fresh launch, resume, reply), so idle/not-found is only acted on once the step has been quiet for a 90 s grace window.
7. **Startup crash recovery & fast port bind:** On startup, `reconcileAfterRestart(scope)` quarantines any prior `starting`/`stopping` rows for that scope as `orphaned`, and `cli.ts` binds `127.0.0.1:7840` immediately before hydrating persisted/discovered projects asynchronously in the background. Because T3 Code opens the `autoOpenPreview` URL the instant the script starts (no wait, no retry), `install` also registers the hub to start at login via [src/autostart.ts](src/autostart.ts) (systemd user unit / macOS LaunchAgent, `Restart=on-failure` so a clean `stop` sticks); `start`/`restart`/`open` then (re)start it through the service manager instead of spawning a second, competing hub.

---

## 4. Security Boundaries

- **Loopback-only binding:** Refuses non-loopback bind hosts (`127.0.0.1`, `localhost`, `::1` only).
- **DNS rebinding & CSRF protection:** Strict `Host` and `Origin` allowlists on every request; `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff` on responses.
- **No token in unauthenticated HTML or git:** Unauthenticated `GET /` serves an isolated unlock form; `/api/*` reads, writes, and `/api/events` SSE all require a valid port-scoped `HttpOnly; SameSite=Lax; Max-Age=30d` cookie (`t3_board_session_<port>`) or `X-T3-Board-Token` header. Persistent hub tokens are stored under `~/.t3-board/sessions/` (`0600`).
- **Capability separation:** Agents never receive the human UI session token; they receive only a single-step random capability token hashed with SHA-256 and verified with `timingSafeEqual`.
- **Fail-closed agent privileges:** Launches use T3 Code's configured `settings.defaultRuntimeMode`; if `server.getConfig` cannot be read the launch is refused, and if no mode is configured T3 Board uses `approval-required` (never an implicit `full-access`).
- **Untrusted GitHub content in prompts:** Issue bodies and reviewer feedback are wrapped in `<untrusted-github-content>` blocks with an explicit notice, forged closing tags are neutralized, and HTML comments are stripped so the agent sees what the human saw in the UI (which hides them).
- **Private daemon log:** `~/.t3-board/hub.log` is created `0600` (directory `0700`) and the detached daemon never writes the hub session token into it.
- **Sanitized subprocess execution:** All `git` and `t3` invocations use `shell: false`, prompts travel strictly over RPC/stdin (never argv), and error messages redact step tokens and `Bearer` headers.

---

## 5. Derived Lane & Attention Rules

A workflow PR either closes the issue on GitHub or matches the current execution’s Fix PR target ID or reported URL. References from the timeline remain visible in the drawer. Only workflow PRs affect automatic selection, attention, reconciliation and placement. An unmatched reported URL can stand in for a PR for up to ten minutes after the report. A matching GitHub record takes precedence immediately, including closed or merged records.

Within priority and attention groups, Queue uses issue updates, active work uses execution and workflow PR updates, and Done uses the most recent issue closure or closing merge. Done also includes linked merges across the filtered cards, keyed by PR node ID. A completed issue takes the place of its closing PR even when other cards reference that PR. Undated issue completions appear under All. PRs today is a separate activity list keyed by PR node ID across filtered cards and uses the PR’s own merge or closure time.

| Condition | Lane | Attention Bucket |
|---|---|---|
| `issue.state === "closed"` OR a merged **closing** PR (`isClosingPr === true`) | `done` | `done` |
| Active execution (`starting`, `running`, `stopping`) | `in_progress` | `running` |
| Waiting/broken execution (`plan_ready`, `needs_you`, `failed`, `orphaned`) | `in_progress` | `needs_you` |
| Intentionally `stopped` execution | `in_progress` | `queue` *(visible on Board without inflating urgent badge)* |
| Ready workflow PR with failing CI / changes requested / conflicts | `in_review` | `needs_you` |
| Open draft workflow PR with idle execution | `in_progress` | `in_review` |
| Ready workflow PR (clean / pending) or recent unmatched report | `in_review` | `in_review` |
| Otherwise | `queue` | `queue` |

---

## 6. Local Custom Columns & Instructions

- **Local-only:** Custom columns (`+ Column`) live in the per-repo SQLite (`custom_lanes`, `card_placements`) and never write to GitHub. Each column is anchored `before_queue`, `after_queue`, or `before_done` relative to the derived system lanes.
- **Presentation over derived truth:** Every card keeps its derived system `lane`; a placement only changes `displayLane` while the card is eligible to park (`canParkCardInCustomLane`: an idle Queue card, or a `stopped` card with no open PR). Anything else shows in its system lane.
- **`onDrop` actions:** `park` (default) just places the card; `plan` / `build` dispatch that step on drop and inject the column's instruction.
- **Instructions:** Per-transition instructions (`plan`, `build`, `fix`, `resume`) and per-column instructions are merged from `.t3-board.json` (`"instructions"`) and local settings, support `{{issue.key}}`, `{{issue.title}}`, `{{repo}}`, `{{lane}}`, `{{branch}}`, and never replace the MCP `board_report_status` reporting contract.
