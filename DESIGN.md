# T3 Board — Zero-Fork Mission Control for T3 Code (v1 Architecture)

Redesigned after a 3-model adversarial council review (Codex GPT-6.3 Astra, Claude Opus 5.5, Gemini 4 Neon).

## Core Principles

1. **Zero GitHub repo pollution:** Read-only on GitHub by default. Never writes proprietary `stage:*`, `t3:*`, or `priority:*` labels, never mutates issue bodies with hidden JSON footers, and never posts bot-formatted failure comments to shared team repos. The only artifacts written to GitHub are standard developer artifacts: plain issues (when explicitly created), branches, commits, and Pull Requests (`Closes #N`).
2. **Local-first Mission Control, not an autonomous Scrum robot:** Execution state lives in local SQLite (`~/.t3-board/runtime.sqlite`). Humans explicitly trigger **Plan**, **Build**, **Approve & Build**, **Fix PR**, and **Stop**. Zero background auto-spawning across teammates' laptops, and zero unattended `gh pr merge` auto-merge.
3. **Width-adaptive UI (`Now` + 4-lane `Board`):**
   - Under `760px` (T3 Code Desktop's Browser panel): defaults to the **"Now"** attention-first vertical list (`Needs You → Running → In Review → Queue → collapsed Done`).
   - At `≥760px`: switches to a **4-lane Board** (`Queue · In Progress · In Review · Done`) with a persistent right split detail pane, rendered Markdown, keyboard nav (`j`/`k`/`n`/`Esc`), and scroll-preserving updates.
4. **Hardened localhost & scoped 2-tool MCP:**
   - Zero wildcard CORS; strict localhost `Origin` check on every request.
   - Per-boot `X-T3-Board-Token` required on all `/api/*` writes.
   - `/mcp` exposes only **2 tools** (`board_get_task`, `board_report_status`), authenticated with a per-step hashed capability token (`timingSafeEqual`) bound strictly to one active `(cardId, stepId)` with idempotency deduplication.
5. **Single batched GraphQL sync & fail-closed dependencies:**
   - One paginated GraphQL query fetches issues + linked PRs + CI checks + review decisions + `headSha` (~120 req/hr at 30s intervals vs. 5,760+ REST req/hr).
   - Snapshot + sync metadata persist atomically in SQLite (restarts are instant, never blank).
   - Dependency verification fails **closed** (`dependencyStatus: "unknown"` blocks Build dispatch on HTTP 403/500).
   - Real absolute `git worktree add` provisioning outside T3 Code's managed worktrees folder.
