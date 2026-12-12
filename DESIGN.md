# T3 Board — Architecture & Security Design

T3 Board is a zero-fork, local-first multi-project Mission Control hub for **T3 Code** (`v0.1.16+`), hardened across three rounds of adversarial architecture, security, and UX review.

---

## 1. Core Principles

1. **Zero GitHub repository pollution:** Read-first on GitHub. Never writes proprietary `stage:*`, `t3:*`, or `priority:*` labels, never injects hidden JSON/HTML footers into issue bodies, and never posts automated error spam to shared team repos. The only GitHub mutations are explicit user-initiated native actions: creating plain issues, closing/reopening issues (with confirmation on drag to `Done`), and standard developer branches/commits/PRs (`Closes #N`).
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
- [src/runtime/RuntimeStore.ts](src/runtime/RuntimeStore.ts) — Zero-dependency `node:sqlite` (`WAL`, `busy_timeout = 5000`) store for cached tracker snapshots (with active card pinning and concurrent dependency merge safety), scoped execution claims, `step_receipts`, and per-column `card_priorities`.
- [src/runtime/WorktreeManager.ts](src/runtime/WorktreeManager.ts) — Real `git worktree` provisioner with `realpathSync` symlink normalization, Git `< 2.31` fallback for `git-common-dir`, dirty-tree protection before branch switches, PR `headSha` verification, and default-branch resolution (never silently branching off dirty WIP `HEAD`).
- [src/tracker/GitHubTrackerAdapter.ts](src/tracker/GitHubTrackerAdapter.ts) — Single batched GraphQL query fetching top 100 `OPEN` + 25 `CLOSED` issues, `viewer { login }`, `rateLimit`, `closedByPullRequestsReferences(last: 20, includeClosedPrs: true)`, and `timelineItems(last: 20)` keyed by globally unique PR node ID; fail-closed paginated `dependencies/blocked_by`; and targeted PR fix context fetching check runs, top-level reviews, and unresolved inline diff `reviewThreads`.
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
4. **Immutable approved plans:** Only a `plan` step reporting `plan_ready` may update `plan_markdown` and bump `plan_revision` (clearing `approved_plan_revision`). `Approve & Build` verifies the browser's `expectedPlanRevision` atomically in SQLite; non-plan steps cannot overwrite an approved plan.
5. **Payload-fingerprinted MCP receipts:** `step_receipts` stores `(step_id, idempotency_key, token_hash, payload_hash, response_json)`. Exact retries succeed idempotently with the immutable saved response even after terminal token revocation; reusing an idempotency key with a different payload is rejected.
6. **GitHub-aware live thread reconciliation:** `syncNow()` reconciles active `running` / `needs_you` threads against `GET /api/orchestration/threads/:id`. If T3 Board was offline/restarted when an agent finished (`ECONNREFUSED` on MCP), seeing an `idle` thread alongside an open PR or closed/merged issue on GitHub automatically reconciles the card into **In Review** or **Done**.
7. **Startup crash recovery & fast port bind:** On startup, `reconcileAfterRestart(scope)` quarantines any prior `starting`/`stopping` rows for that scope as `orphaned`, and `cli.ts` binds `127.0.0.1:7840` immediately before hydrating persisted/discovered projects asynchronously in the background.

---

## 4. Security Boundaries

- **Loopback-only binding:** Refuses non-loopback bind hosts (`127.0.0.1`, `localhost`, `::1` only).
- **DNS rebinding & CSRF protection:** Strict `Host` and `Origin` allowlists on every request; `Referrer-Policy: no-referrer` and `X-Content-Type-Options: nosniff` on responses.
- **No token in unauthenticated HTML or git:** Unauthenticated `GET /` serves an isolated unlock form; `/api/*` reads, writes, and `/api/events` SSE all require a valid port-scoped `HttpOnly; SameSite=Lax; Max-Age=30d` cookie (`t3_board_session_<port>`) or `X-T3-Board-Token` header. Persistent hub tokens are stored under `~/.t3-board/sessions/` (`0600`).
- **Capability separation:** Agents never receive the human UI session token; they receive only a single-step random capability token hashed with SHA-256 and verified with `timingSafeEqual`.
- **Sanitized subprocess execution:** All `git` and `t3` invocations use `shell: false`, prompts travel strictly over RPC/stdin (never argv), and error messages redact step tokens and `Bearer` headers.

---

## 5. Derived Lane & Attention Rules

| Condition | Lane | Attention Bucket |
|---|---|---|
| `issue.state === "closed"` OR a merged **closing** PR (`isClosingPr === true`) | `done` | `done` |
| Active execution (`starting`, `running`, `stopping`) | `in_progress` | `running` |
| Waiting/broken execution (`plan_ready`, `needs_you`, `failed`, `orphaned`) | `in_progress` | `needs_you` |
| Intentionally `stopped` execution | `in_progress` | `queue` *(visible on Board without inflating urgent badge)* |
| Open PR attached (or `reportedPrUrl` awaiting sync) with failing CI / changes requested / conflicts | `in_review` | `needs_you` |
| Open PR attached (clean / pending) | `in_review` | `in_review` |
| Otherwise | `queue` | `queue` |
