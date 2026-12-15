# T3 Board

T3 Board puts GitHub issues, [T3 Code](https://t3.codes) agents, and pull requests on one board. Start work from an issue, answer an agent’s question, and see which pull requests need a fix. It runs alongside [stock T3 Code](https://github.com/pingdotgg/t3code) and keeps execution state in local SQLite (`node:sqlite`, zero runtime npm dependencies).

![Trailhead Maps board with a blocked issue in Queue, an agent waiting for a reply, two running builds, a failing PR in review, and a merged PR in Done.](docs/images/board.png)

In this fictional project, **Show download size** is blocked by the offline map feature. Issue #141 is still in Queue because the linked PR #153 in Done added caching but left the elevation profiles unfinished. [Switch to Now](#adaptive-views) to see who’s waiting for you.

## Why T3 Board?
- **Zero fork required:** Runs alongside stock **T3 Code** (`v0.1.16+`) using its official Project Scripts, in-app Browser surface, OAuth + WebSocket orchestration protocol v2, and Streamable HTTP MCP.
- **Zero GitHub pollution:** Reads issues, closing PRs, CI check rollups, review decisions, inline review threads, and issue dependencies via batched GraphQL — never writes proprietary `stage:*` labels, hidden comment footers, or bot spam to shared team repositories.
- **Single Multi-Project Hub (`127.0.0.1:7840`):** One loopback daemon, one browser session, and one global `/mcp` endpoint serving all your repositories concurrently with isolated per-repo SQLite databases and git worktrees.
- **Zero-copy-paste setup:** Auto-pairs with your local T3 Code server via `t3 pair`, silently rotates Bearer tokens before expiry, auto-discovers your GitHub-backed T3 Code projects, and installs a **▶ T3 Board** preview button across all of them in one command.

---

## Requirements
- **Node.js `>= 22.13`** (tested on Node 24 & Node 26)
- **Git** (modern Git or older Linux Git `< 2.31`)
- **GitHub auth:** [`gh auth login`](https://cli.github.com/) (recommended) or `GITHUB_TOKEN` / `GH_TOKEN`
- **[T3 Code](https://t3.codes)** (`v0.1.16+`, [pingdotgg/t3code](https://github.com/pingdotgg/t3code)) running on the machine where your repositories live

---

## Quick Start (2 Minutes)

Run these commands **on the same machine/environment where your T3 Code server and repositories live** (Windows native, WSL2, macOS, or your remote Linux host).

### 1. Install T3 Board
**Option A — Clone & run directly (zero `npm install` needed, `dist/` is prebuilt):**
```bash
# macOS / WSL2 / Remote Linux
git clone https://github.com/jasonbhart/t3-board.git ~/t3-board
node ~/t3-board/dist/cli.js install
```
```powershell
# Windows PowerShell
git clone https://github.com/jasonbhart/t3-board.git "$HOME\t3-board"
node "$HOME\t3-board\dist\cli.js" install
```

**Option B — Global npm install:**
```bash
npm install -g github:jasonbhart/t3-board
t3-board install
```

`install` automatically:
1. Pairs with your running T3 Code server via the official `t3 pair` CLI (least-privilege scopes: `orchestration:read`, `orchestration:operate`, `settings:write`) and saves the token (`0600`).
2. Adds a **▶ T3 Board** script with seamless auto-unlock (`previewUrl` + `autoOpenPreview: true`) to every active project in T3 Code, preserving all of your existing project scripts.
3. Starts the hub **at login** (a systemd user service on Linux, a LaunchAgent on macOS), so it is already listening when you click **▶ T3 Board**. T3 Code opens the preview the instant the script starts and doesn't retry, so a hub started on click shows an error page until you refresh. Pass `--autostart false` to skip this (or to remove it again). On Windows the hub still starts on click.

> **Tip:** Pass `--all false` (`t3-board install --all false`) if you only want to install into projects that have a GitHub `origin` remote and skip scratch/local-only projects.

### 2. Register the MCP Server Once in T3 Code
In T3 Code, open **Settings → Tools** (make sure the environment dropdown matches the machine where you installed T3 Board) and add:

```json
{
  "t3-board": {
    "url": "http://127.0.0.1:7840/mcp"
  }
}
```

This single MCP server handles agent callbacks (`board_get_task`, `board_report_status`) across **all** projects concurrently using per-step capability tokens.

### 3. Open T3 Board
Open any project in T3 Code and click **▶ T3 Board** in the top bar:
- T3 Board binds `127.0.0.1:7840` immediately and auto-opens inside T3 Code's Browser surface, already unlocked to that project's live GitHub issues and PRs.
- T3 Code opens its terminal drawer for every project script. The T3 Board script runs in a fresh terminal of its own (never one of your shells) and exits it once it succeeds, so the terminal closes again by itself. If something fails, it stays open with the error. (On Windows it stays open either way.)
- Use the **project dropdown** in the header to switch between any of your repos, or click **`+`** to add a local repo path / **Import from T3 Code**.
- Return to **Settings → Tools** and click **Check again** to verify `t3-board` shows **Connected (2 tools)**.

---

## Workflow Assumptions & Organizing Projects (Code & Non-Code)

T3 Board is deliberately opinionated so it works cleanly on GitHub without custom labels, bots, or config files:

- **One GitHub repository = one board:** Each board, SQLite database, and worktree set maps 1:1 to a single `owner/repo`.
  - **Software projects:** One board per code repository (auto-detected from `git remote origin`).
  - **Consultants, agencies & non-code projects** *(research, audits, strategy docs, proposals, content ops)*: Create **one private GitHub repository per client or major engagement** holding your Markdown docs, specs, notes, and deliverables. T3 Board's multi-project hub gives every client its own isolated Kanban board and agent history in one dropdown—with cross-project attention counts.
- **Issue-centric (`1 issue = 1 task or deliverable`):** Every card on the board is a **GitHub Issue** (standalone PRs without a linked issue aren't shown). Because the issue body becomes the agent's initial brief for **Plan** and **Build**, writing a clear goal and acceptance criteria directly improves output quality.
- **Native dependencies & linking:** Use GitHub's native **"Blocked by"** issue dependencies when tasks must run in order (T3 Board enforces them automatically before **Build**), and link PRs with `Closes #N` in the PR description so cards flow smoothly across lanes.
- **Derived lanes (no manual label choreography):**
  - **Queue:** Open issues not yet started. Choose **Plan**, or **Design** when a configured Design stage can start. Drag to **In Progress** to build, or use **Build** in the drawer or Now view.
  - **In Progress:** Active/paused local agent runs, or issues with an open **draft** PR (WIP).
  - **In Review:** Issues with a **ready** open PR. *(For non-code/doc repos, PRs work great as a clean review diff for Markdown reports or specs—or skip PRs and drag finished tasks straight to **Done** to close the issue.)*
  - **Done:** Closed issues or merged closing PRs (filtered to **Today** by default).
  - **PR relationships:** Closing PRs, agent-reported PRs, and PRs explicitly targeted by Fix PR drive review and progress. Other mentions remain visible in the issue drawer without moving the card or triggering an alert.
  - **Done dates:** Today starts at local midnight. The 7-day and 30-day filters use rolling windows. Today, 7 days, 30 days, and All show completed issues alongside linked merges. A merge that closes an issue appears once under the issue, dated by the latest closure or closing merge. Other merges appear as PR links and leave the issue in its current column. **PRs today** lists each linked PR merged or closed today once across the filtered cards, including open issues. It covers the loaded board snapshot, so PRs outside that snapshot are omitted.
- **Human-in-the-loop & team-safe:** Agents plan, write on isolated branches, and open PRs—**you** approve plans, mark drafts ready, and merge PRs. Because T3 Board never writes proprietary `stage:*` labels or hidden body metadata, teammates who don't use T3 Code or T3 Board never see bot clutter on GitHub.

---

## Using the Board

### Adaptive Views

**Auto** switches between these views as the panel width changes.

- **Now** (automatic below `940px`, ideal for T3 Code's narrow split panel): Attention-first vertical list grouped by **Needs You → Running → In Review → Queue → collapsed Done**.
- **Board** (automatic at `≥ 940px`): 4 derived-state lanes (**Queue**, **In Progress**, **In Review**, **Done**) with a detail drawer (full screen below 1000px, overlay until the lanes fit beside it, then split) that preserves scroll position and Markdown formatting, a configurable **Done** filter (`Today` default, `PRs today`, `7 days`, `30 days`, `All`), and optional **per-project custom columns** (`+ Column`) plus **custom transition instructions** (`⋯` on **In Progress** or any custom column).

**What needs a decision?** After the team adds a [Plan column](#plan-and-design-stages-optional), **Now** shows that the offline map plan is ready for review, another agent needs an answer about map radius, and a pull request failed CI. Two builds are still running below them.

![Now groups Review, Reply, and Fix PR under Needs You, above two running builds.](docs/images/now.png)

### Agent Workflow
| Action | What It Does |
|---|---|
| **Plan** | Launches a T3 Code thread in `plan` interaction mode (honoring your configured T3 Code `defaultRuntimeMode`). Agent drafts a Markdown plan and calls `board_report_status(status: "plan_ready")`. |
| **Approve & Build** | Atomically locks the exact displayed plan revision (`expectedPlanRevision`), verifies GitHub issue dependencies (fail-closed), provisions an isolated git worktree branched from the default branch, and launches a verified `existing_worktree` T3 thread. |
| **Build** | Provisions an isolated worktree and dispatches a `build` thread directly (respecting fail-closed dependency checks; use **Build anyway** with inline confirmation to override). |
| **Fix PR** | Targets a specific open PR, checks out its exact `headRef` (verifying `headSha` and worktree cleanliness), and injects failing CI check names, top-level reviews, and unresolved inline diff `reviewThreads` into the prompt. |
| **Reply** | Sends an inline reply straight into the active T3 Code thread (`orchestration.dispatchCommand` `message.dispatch`), keeping the agent's existing step token alive and flipping `needs_you` back to `running` without opening an external browser tab. |
| **Stop** | Sends a graceful `thread.stop` command to T3 Code (no `pkill`), keeping the session resumable. Escalates to `orchestration.forceStopThread` only when clicking **Retry Stop** on an `orphaned` thread. |
| **Resume / New Run** | **Resume** continues a stopped or failed card inside its **existing** T3 Code thread (via `message.dispatch` with a fresh step token, preserving conversation history and worktree). **New Run** in the detail drawer starts a brand-new thread instead. |
| **Discard worktree** | Two-click inline confirmation (`Confirm delete?`) to remove a stopped/failed/done card's local git worktree on disk (blocked on running or orphaned cards). |

> T3 Board **never** auto-merges pull requests and **never** auto-spawns background agents without explicit human action.

### Semantic Drag-and-Drop (Board View)
| Drag | Action |
|---|---|
| **Within any single column** | Reorders cards locally in SQLite (zero GitHub writes; persists per column). |
| **`Queue` → `In Progress`** | Dispatches a **Build** agent (respects dependency gates). |
| **`In Review` → `In Progress`** | Dispatches **Fix PR** targeting the card's open PR. |
| **`In Progress` → `In Review`** | Marks a linked **draft** PR ready for review (via GitHub `markPullRequestReadyForReview`), or stops an active `Fix PR` run and returns a ready PR card to `In Review`. |
| **`In Progress` → `Queue`** | Stops a running agent or returns a stopped/failed/plan-ready card to `Queue` (blocked if `orphaned`). |
| **Any lane → `Done`** | Opens a confirmation dialog (`Close #N?`), then closes the issue on GitHub (blocked while an agent is running). |
| **`Done` → `Queue`** | Reopens the issue on GitHub. |

### Custom Columns & Transition Instructions
- **Local Custom Columns (`+ Column` on Board view):** Add up to 6 per-project columns (`Before Queue`, `After Queue`, or `Before Done`) stored purely in local SQLite (`0` GitHub writes, `0` repo clutter). Ideal for software backlogs (`Backlog`, `Blocked`) and consulting/client repos (`Scoping`, `Waiting on Client`, `Ready to Invoice`). Idle **Queue** cards and confirmed **stopped** cards (with no open PR) can be parked in custom columns while live agents, open PRs, and **Done** cards stay in their authoritative system lanes.
- **Custom Instructions per Transition & Column:** Click `⋯` on **In Progress** to configure per-project instructions for `Plan`, `Build`, `Fix PR`, and `Resume` (or ship shared repo defaults via `.t3-board.json` under `"instructions"`). Each custom column can also carry its own instruction and optional `On drop` mode (`Park only`, `Run Plan`, or `Run Build`). Supports safe placeholders `{{issue.key}}`, `{{issue.title}}`, `{{repo}}`, `{{lane}}`, and `{{branch}}`, always preserving the MCP `board_report_status` reporting contract.

### Plan and Design stages (optional)
The default board is unchanged. If you want a review step before building, add stage columns from `+ Column`:
- **`+ Plan column`:** Queue → **Plan** → In Progress.
- **`+ Design → Plan`:** Queue → **Design** → **Plan** → In Progress. Design ends in a spec, Plan turns the approved spec into a task-by-task plan, and Build implements it. (Needs two free slots of the 6-column cap.)

**Dropping a card:** Drop a card on a stage column to start that stage. The drag label states the consequence first (for example `Start planning · uses spec v2 · agent, no worktree`). Stages are optional, so you can skip one or go straight to In Progress. Skipping an existing draft asks you to confirm. Moving backward, or back to **Queue**, never launches anything and keeps every artifact. Deleting a stage column does not carry its approved artifacts into Build: they stay readable in the drawer under "Earlier stages", and the drag label names them, for example `spec v1 (column deleted) not sent`. The card stays in its stage column while the agent works and while its spec or plan waits for you.

**Review, Approve, Revise:** Open the card to read the spec or plan in the widened detail drawer. Approval is tied to the exact revision you viewed: approving records the view, and a revision that changed since you opened it is refused.
- **Approve & start** (`Cmd/Ctrl+Enter`) approves the revision and launches the next stage with the approved artifacts. When Build is next, the button reads **Approve & build**.
- **Approve only** (`Shift+Enter`) approves without launching.
- **Revise:** `r` focuses the feedback box, and **Send revision** sends your feedback to the agent, which produces a new revision for you to review.
- `f` toggles full width, `Esc` closes. On the board, `m` on a focused card opens a **Move to…** menu with the same labels and confirms as dragging.

**Review a plan before building.** The second revision covers interrupted downloads. What happens to the old map while a new one downloads? Send that requirement back with **Send revision**, or choose **Approve & build** when the plan is ready.

![Plan v2 for offline trail maps, with verification steps and a draft request to keep the previous map available until the download finishes.](docs/images/plan-review.png)

**Save artifacts to the repo (off by default):** In a stage column's `⋯` settings, set an **artifact path** such as `docs/specs/{date}-{issue}-{slug}.md`. `{date}`, `{issue}` and `{slug}` (from the issue title) are filled in, and the approved file is written and committed as the **first commit of the Build worktree**. Absolute paths, paths outside the worktree, symlink escapes and anything inside `.git` are refused. Nothing is written to GitHub.

> Stage agents run in your project root, not a worktree. The stage presets tell them not to write files and to return the document through `board_report_status`, but that is prompt text, not a sandbox.

### Keyboard Shortcuts & Filtering
- `/` — focus search filter (matches `#number`, title, labels, assignees)
- `Mine` / `Active` — filter to issues assigned to your GitHub login or active work
- `j` / `k` — move focus through visible issues and PR links
- `Enter` / `Space` — open the focused issue’s detail drawer. On PR links, `Enter` opens the PR in a new tab.
- `n` — open **New Issue** modal (`Ctrl/Cmd+Enter` submits **Create & Plan**)
- `Esc` — close active modal, blur search, or close detail drawer

---

## Multi-Project Concurrency & Updates

- **Multiple projects at once:** the hub runs in the background (`~/.t3-board/hub.log`), started at login by `t3-board install` (or by `t3-board open` on Windows), so closing a project script terminal never kills it or drops agent MCP reports. With start at login, port `7840` is already listening before T3 Code's `autoOpenPreview` fires.
- **Updating after `git pull`:** Restart the background daemon cleanly in one command so port `7840` is immediately ready before you click **▶ T3 Board**:
  ```bash
  git -C ~/t3-board pull
  node ~/t3-board/dist/cli.js restart
  ```
- **Manual daemon controls:** Use `start`, `restart`, `stop`, or `status` at any time (and `serve` if you want foreground output for debugging). With start at login, these go through the login service, and `status` shows whether it's on.
- **After moving Node or the checkout** (e.g. a new `nvm` version): run `t3-board install` again so the login service points at the new paths.

---

## Platform Notes

| Platform | Details |
|---|---|
| **Windows (native)** | Parses `t3.cmd` and spawns T3 Code's executable directly (`shell: false`, zero `cmd.exe` `%VAR%` expansion). Auth stored in `%APPDATA%\t3-board\auth.json`; hub state & worktrees under `%USERPROFILE%\.t3-board\`. |
| **WSL2 (latest)** | Clone and run inside WSL (`~/t3-board`) for native Linux Git/worktree performance. Unix `LF` endings and `+x` bit on `dist/cli.js` are enforced via `.gitattributes`. |
| **macOS** | Auto-discovers `t3` on `PATH`, `~/.t3/bin/t3`, `/opt/homebrew/bin/t3`, and `/usr/local/bin/t3`. Normalizes `/var` → `/private/var` symlinks via `realpathSync` for verified worktree matching. |
| **Remote Linux** | Passes `--base-dir ~/.t3` to `t3 pair` (works even inside worktrees with local `.t3/` folders), prefers local server origin over public/Tailscale URLs to avoid hairpin issues, and includes a `git rev-parse --git-common-dir` fallback for Git `< 2.31`. |

---

## CLI Reference

```text
t3-board install   [--port 7840] [--all true|false] [--autostart true|false]
                   Auto-pair, add the T3 Board script to all active T3 Code projects, and start the hub at login

t3-board uninstall Remove the T3 Board script from all T3 Code projects, and the login service

t3-board start     [--port 7840]
                   Start the detached background T3 Board hub daemon (logs to ~/.t3-board/hub.log)

t3-board restart   [--port 7840]
                   Stop and restart the detached background T3 Board hub daemon (use after git pull)

t3-board stop      [--port 7840]
                   Gracefully stop the running T3 Board hub daemon

t3-board open      [--tracker auto|github|memory] [--repo owner/name]
                   [--project-dir path] [--port 7840]
                   Attach a repository to the running hub (or start the detached hub daemon if cold)

t3-board serve     [--tracker auto|github|memory] [--repo owner/name]
                   [--project-dir path] [--sync-interval 60] [--port 7840]
                   Run the shared multi-project hub in the foreground

t3-board pair      [pairing-url] [--server http://127.0.0.1:3773]
                   Auto-pair locally (or pass an explicit remote pairing URL)

t3-board init      [--port 7840]
                   Write a secret-free t3.json into the current repository

t3-board status    [--project-dir path] [--port 7840]
                   Show pairing status, detected GitHub remote, and active hub projects
```

---

## Troubleshooting

- **MCP shows `Unreachable` in Settings → Tools:** Make sure the T3 Board hub is running on that environment (click **▶ T3 Board** in any project on that machine), then click **Check again**.
- **`gh auth` / GitHub sync error:** Run `gh auth status` on the host running T3 Board and sign in with `gh auth login` (or export `GITHUB_TOKEN`).
- **Model selection error when dispatching:** Ensure at least one provider is authenticated and `ready` in T3 Code (T3 Board checks per-project `defaultModelSelection`, global `settings.defaultModelSelection`, `settings.fallbackModelSelection`, and the first ready provider's default model).
- **Preview shows a connection error when you click ▶ T3 Board:** the hub wasn't running yet. Refresh the preview once, and run `t3-board install` so the hub starts at login (`t3-board status` shows whether it does).
- **Changes didn't take effect after `git pull`:** Run `node ~/t3-board/dist/cli.js restart` (or `pkill -f "t3-board/dist/cli.js"` if upgrading from an older commit).

---

## Architecture & Development

See [DESIGN.md](DESIGN.md) for the full architecture, state machine, security model, and T3 Code `v0.1.16` wire protocol details.

```bash
npm install
npm run typecheck
npm run build
npm test
```

---

## Credits & Inspiration

- **[T3 Code](https://t3.codes)** ([github.com/pingdotgg/t3code](https://github.com/pingdotgg/t3code)) — the open-source multi-agent control plane that T3 Board extends via its native project scripts, browser preview surface, orchestration protocol, and MCP support.
- **[t3o](https://github.com/brentkelly/t3o)** — inspired this project's Kanban and agent Mission Control workflow, motivating us to bring a similar project-management experience to stock T3 Code without maintaining a separate fork.

---

## Contributing, Security & License

- **Contributing:** See [CONTRIBUTING.md](CONTRIBUTING.md) — T3 Board uses an **issue-first** workflow (open an issue before submitting a PR).
- **Security:** See [SECURITY.md](SECURITY.md) for the loopback threat model and private vulnerability reporting.
- **License:** [MIT](LICENSE)
