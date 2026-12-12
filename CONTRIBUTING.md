# Contributing to T3 Board

Thanks for your interest in T3 Board! To keep reviews fast and maintainable, this project enforces a strict **issue-first, low-noise** contribution workflow.

## 1. Issue-First Policy (Required)

- **Open or comment on an issue before opening a PR.**
- Unsolicited feature PRs, large refactors, or drive-by PRs without a linked, maintainer-approved issue will be closed without review.
- Exception: small, obvious typo/doc fixes (`docs:` / `typo`) do not require a prior issue.

## 2. AI-Assisted Contributions Policy

You are welcome to use AI coding assistants (including T3 Code!), **provided a human contributor owns the entire change**:

- **No autonomous / drive-by AI-slop PRs.** PRs that appear unreviewed, ignore the codebase's architecture, include hallucinated APIs, or pad diffs with unnecessary refactors/comments will be closed immediately.
- **Disclose AI assistance** honestly in the PR template.
- **You must personally read, understand, and verify every line** in your diff and be able to explain your design choices in review.

## 3. Non-Negotiable Architecture Invariants

Before proposing changes, read [DESIGN.md](DESIGN.md). PRs must preserve:

1. **Zero runtime npm dependencies** (`package.json` has `devDependencies` only — Node.js built-ins only at runtime).
2. **Zero GitHub repository pollution** (no proprietary `stage:*` / `t3:*` labels, no hidden JSON/HTML metadata injected into issue bodies).
3. **Human-in-the-loop only** (no automatic `gh pr merge`, no unattended background agent spawning).
4. **Loopback & subprocess security** (loopback-only binding, `Host`/`Origin` validation, `shell: false` on all subprocesses, no session tokens in unauthenticated HTML).
5. **Cross-platform compatibility** across **Windows (native)**, **WSL2**, **macOS**, and **Remote Linux** (preserve LF endings via `.gitattributes` and `+x` bit on `dist/cli.js`).

## 4. Local Development & Verification

```bash
npm install
npm run typecheck
npm run build
npm test
```

> **Note on `dist/`:** This repository currently ships compiled `dist/` assets so users can run `node ~/t3-board/dist/cli.js` directly after `git clone` without a build step. If you modify `src/`, run `npm run build` and include the updated `dist/` files (verified automatically in CI).
