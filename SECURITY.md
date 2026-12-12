# Security Policy

## Threat Model & Boundaries

T3 Board is a **local-only** loopback companion for T3 Code (`127.0.0.1` / `localhost` / `::1`). By design:

- It refuses non-loopback bind hosts (`0.0.0.0`, LAN IPs) and validates `Host` and `Origin` headers on every request.
- Unauthenticated `GET /` serves an isolated unlock form and never leaks the UI session token.
- `/api/*` reads, writes, and `/api/events` SSE require a port-scoped `HttpOnly; SameSite=Lax` cookie or `X-T3-Board-Token` header.
- Agents receive only single-step capability tokens (SHA-256 hashed, verified with `timingSafeEqual`) scoped strictly to `board_get_task` and `board_report_status`.
- All subprocess calls (`git`, `t3`, `gh`) use `shell: false` with prompts delivered over RPC/stdin rather than argv.
- Persistent credentials live locally with `0600` permissions (`~/.t3-board/sessions/`, `~/.config/t3-board/auth.json`, or `%APPDATA%\t3-board\auth.json`) and must never be committed to git.

## Reporting a Vulnerability

**Please do not open a public GitHub issue for security vulnerabilities.**

Use GitHub's Private Vulnerability Reporting:
- https://github.com/jasonbhart/t3-board/security/advisories/new

Please include:
1. A clear description of the vulnerability and affected file(s).
2. A concrete, reproducible proof of concept (exact steps, request payload, or test case).
3. Impact under T3 Board's loopback threat model.

### Out of Scope
- Exposing T3 Board to an untrusted network via a manual reverse proxy or tunnel.
- Vulnerabilities requiring arbitrary local code execution as the same OS user (who already has direct access to `~/.t3-board/` and `git`).
- Unverified, generic, or AI-generated static-analysis reports without a working reproduction.
