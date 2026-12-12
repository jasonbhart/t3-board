# T3 Board

Zero-fork multi-project Kanban & agent Mission Control for **T3 Code**, backed read-first by **GitHub Issues & Pull Requests** with local-only SQLite execution state (`node:sqlite`, zero runtime npm dependencies).

## Features
- **Zero GitHub pollution:** Reads issues, closing PRs, CI checks, review state, and dependencies in a single batched GraphQL query — never writes proprietary labels or comment footers.
- **Single Multi-Project Hub (`127.0.0.1:7840`):** One loopback daemon, one browser session, and one global `/mcp` endpoint serving all your repositories concurrently with isolated per-repo SQLite DBs and git worktrees.
- **Zero-copy-paste T3 Code integration:** Auto-pairs with your local T3 Code server via the official `t3 pair` CLI, silently rotates Bearer tokens before expiry, launches isolated `existing_worktree` threads via orchestration protocol v2, interrupts threads via `orchestration.forceStopThread`, and installs a **▶ T3 Board** preview script across all your T3 Code projects in one command.
- **Adaptive Mission Control UI:** Switches automatically between a narrow **Now** attention queue (for T3 Code's split preview pane) and a 4-lane **Board** (`Queue`, `In Progress`, `In Review`, `Done`) with semantic drag-and-drop, per-column reordering, plan approval gates, and keyboard triage (`j`/`k`/`Enter`/`/`/`n`/`Esc`).

## Requirements
- **Node.js `>= 22.13`** (tested on Node 24 & Node 26)
- **Git** and **GitHub CLI (`gh auth login`)** or `GITHUB_TOKEN` / `GH_TOKEN`
- **T3 Code** (`v0.1.16+`)

---

## Install & Run (Windows, WSL2, macOS, Remote Linux)

### Option 1 — Quick global install (recommended on all platforms)
```bash
npm install -g github:jasonbhart/t3-board
t3-board install
```

### Option 2 — Clone & run directly (zero `npm install` needed!)
```bash
git clone https://github.com/jasonbhart/t3-board.git ~/t3-board
node ~/t3-board/dist/cli.js install
```
*(Or on Windows PowerShell:)*
```powershell
git clone https://github.com/jasonbhart/t3-board.git "$HOME\t3-board"
node "$HOME\t3-board\dist\cli.js" install
```

### Register the 2-tool MCP server once in T3 Code
In T3 Code (**Settings → Tools**), add:
```json
{
  "t3-board": {
    "url": "http://127.0.0.1:7840/mcp"
  }
}
```
This single MCP server routes agent callbacks across **all** projects managed by the hub via per-step capability tokens.

---

## Platform Notes

- **Windows (native):** Automatically resolves `t3.cmd` to T3 Code's direct executable (`shell: false`, zero `cmd.exe` metacharacter expansion). Credentials live in `%APPDATA%\t3-board\auth.json`; per-repo DBs and worktrees live under `%USERPROFILE%\.t3-board\`.
- **WSL2 (latest):** Install/run inside WSL (`~/t3-board`) so Linux Git worktrees, `t3` CLI discovery (`~/.t3/bin/t3`, `~/.local/bin/t3`), and Node run natively with fast filesystem I/O. Windows browsers and T3 Code Desktop reach WSL's `127.0.0.1:7840` transparently.
- **macOS:** Auto-discovers `t3` across `~/.t3/bin`, `/opt/homebrew/bin`, and `/usr/local/bin`, and normalizes `/var` → `/private/var` symlinks for verified worktree isolation.
- **Remote Linux:** Runs cleanly on headless Linux (Node 24+, Git `<2.31` fallback included). When connected through T3 Code's remote environment, the `▶ T3 Board` script launches the hub on the remote host and opens directly in T3 Code's preview pane.

---

## Commands

```text
t3-board install   [--port 7840]           Auto-pair & add the T3 Board script to all T3 Code projects
t3-board uninstall                         Remove only the T3 Board script from T3 Code projects
t3-board serve     [--tracker auto|github|memory] [--repo owner/name] [--project-dir path] [--port 7840]
t3-board open      [--project-dir path]    Attach a repo to a running hub (or start the hub)
t3-board pair      [pairing-url]           Auto-pair locally (or pass a remote pairing URL)
t3-board init      [--port 7840]           Write a secret-free t3.json into the current repo
t3-board status    [--port 7840]           Inspect pairing, remote detection, and running hub projects
```

## Development
```bash
npm install
npm run typecheck
npm run build
npm test
```
