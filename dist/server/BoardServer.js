import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { BOARD_LANES, isBoardLane, isCustomLaneAnchor, isCustomLaneDropAction, isCustomLaneId, LANE_DEFINITIONS, } from "../domain/stages.js";
import { BoardHub } from "../runtime/BoardHub.js";
import { ConfirmRequiredError, toDropView } from "../runtime/MissionControl.js";
import { RuntimeStore } from "../runtime/RuntimeStore.js";
const __dirname = dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = join(__dirname, "ui", "index.html");
const MAX_BODY_BYTES = 256 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const SESSION_MAX_AGE_SEC = 60 * 60 * 24 * 30; // 30 days
/**
 * Persist a per-(key, port) UI session token under `~/.t3-board/sessions/` (mode 0600)
 * so restarting the T3 Board hub never locks out already-unlocked T3 Code preview panes.
 */
export function loadOrCreateSessionToken(scopeOrHubKey, port, baseDir = join(homedir(), ".t3-board", "sessions")) {
    const key = createHash("sha256").update(`${scopeOrHubKey}:${port}`).digest("hex").slice(0, 16);
    const filePath = join(baseDir, `${key}.token`);
    if (existsSync(filePath)) {
        try {
            const existing = readFileSync(filePath, "utf8").trim();
            if (existing.length >= 24)
                return existing;
        }
        catch {
            // Regenerate below
        }
    }
    const fresh = randomBytes(24).toString("base64url");
    ensurePrivateDir(baseDir);
    writeFileSync(filePath, fresh + "\n", { encoding: "utf8", mode: 0o600 });
    try {
        chmodSync(filePath, 0o600);
    }
    catch {
        // Windows ignores POSIX chmod
    }
    return fresh;
}
/**
 * Create a directory readable only by the current user, and tighten it if it already exists
 * (mkdir's mode does not apply to existing directories).
 */
export function ensurePrivateDir(dir) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
        chmodSync(dir, 0o700);
    }
    catch {
        // Windows ignores POSIX chmod
    }
}
/**
 * Open (append) a log file readable only by the current user. The parent directory is created
 * `0700` and the file `0600`; an existing file is tightened in case an older version created it
 * world-readable.
 */
export function openPrivateLogFile(logPath) {
    ensurePrivateDir(dirname(logPath));
    const fd = openSync(logPath, "a", 0o600);
    try {
        chmodSync(logPath, 0o600);
    }
    catch {
        // Windows ignores POSIX chmod
    }
    return fd;
}
/** Strip the hub session token from an auth URL before it is written anywhere persistent. */
export function redactHubToken(url) {
    return url.replace(/([?&]token=)[^&#]*/g, "$1REDACTED");
}
/** Shared persistent session token for the multi-project hub on a given port. */
export function loadOrCreateHubSessionToken(port, baseDir = join(homedir(), ".t3-board", "sessions")) {
    return loadOrCreateSessionToken("hub", port, baseDir);
}
async function readJsonBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        total += buf.byteLength;
        if (total > MAX_BODY_BYTES)
            throw new Error("Request body too large.");
        chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw)
        return {};
    return JSON.parse(raw);
}
function sendJson(res, status, payload) {
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
    });
    res.end(JSON.stringify(payload));
}
/** 409 for a refused action; a confirm-required drop also carries the server's consequence. */
function sendConflict(res, err) {
    if (err instanceof ConfirmRequiredError) {
        return sendJson(res, 409, { error: err.message, consequence: toDropView(err.consequence) });
    }
    return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
}
function isAnyLaneId(value) {
    return typeof value === "string" && (isBoardLane(value) || isCustomLaneId(value));
}
function tokensEqual(a, b) {
    const bufA = Buffer.from(a, "utf8");
    const bufB = Buffer.from(b, "utf8");
    return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
function parseCookies(header) {
    const map = new Map();
    if (!header)
        return map;
    for (const part of header.split(";")) {
        const eq = part.indexOf("=");
        if (eq <= 0)
            continue;
        try {
            map.set(part.slice(0, eq).trim(), decodeURIComponent(part.slice(eq + 1).trim()));
        }
        catch {
            map.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
        }
    }
    return map;
}
/** Extract bare token even if user pastes a full `http://127.0.0.1:7840/auth?token=...` URL. */
function extractSessionToken(rawInput) {
    const trimmed = rawInput.trim();
    if (!trimmed)
        return "";
    if (trimmed.includes("token=")) {
        try {
            const parsed = new URL(trimmed.startsWith("http") ? trimmed : `http://127.0.0.1/${trimmed.replace(/^\/+/, "")}`);
            const tok = parsed.searchParams.get("token");
            if (tok)
                return tok.trim();
        }
        catch {
            const m = /[?&]token=([^&\s#]+)/.exec(trimmed);
            if (m?.[1])
                return decodeURIComponent(m[1]).trim();
        }
    }
    return trimmed;
}
/**
 * Loopback-hardened multi-project HTTP + SSE + MCP server:
 * - Serves N isolated projects behind ONE loopback port, ONE session cookie, and ONE global `/mcp`.
 * - Routes `/api/board`, `/api/sync`, `/api/cards/*`, and `/api/queue/reorder` by `?project=<id>`
 *   (defaulting to the primary project when omitted for full backwards compatibility).
 * - Validates `Host` AND `Origin` headers on every request, uses port-scoped `HttpOnly; SameSite=Lax`
 *   cookie with 30-day `Max-Age`, and never leaks the session token in HTML.
 */
export class BoardServer {
    uiSessionToken;
    hub;
    ownsHub;
    mcp;
    onShutdown;
    sseClients = new Set();
    server = null;
    boundPort = 0;
    unsubscribe = null;
    constructor(options) {
        if ("hub" in options) {
            this.hub = options.hub;
            this.ownsHub = false;
        }
        else {
            const hub = new BoardHub();
            hub.registerManagedProject({
                info: {
                    id: options.tracker.scope,
                    name: options.tracker.scope,
                    kind: options.tracker.kind,
                    projectDir: process.cwd(),
                    addedAt: new Date().toISOString(),
                },
                runtime: new RuntimeStore(":memory:"),
                tracker: options.tracker,
                control: options.control,
                ownsRuntime: true,
            });
            this.hub = hub;
            this.ownsHub = true;
        }
        this.mcp = options.mcp;
        this.onShutdown = options.onShutdown;
        this.uiSessionToken = options.uiSessionToken ?? randomBytes(24).toString("base64url");
    }
    cookieName() {
        return `t3_board_session_${this.boundPort || 7840}`;
    }
    sessionCookieHeader() {
        return `${this.cookieName()}=${encodeURIComponent(this.uiSessionToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${SESSION_MAX_AGE_SEC}`;
    }
    async listen(port, host = "127.0.0.1") {
        if (!LOOPBACK_HOSTS.has(host.toLowerCase())) {
            throw new Error(`Refusing to bind T3 Board on non-loopback host "${host}". Use 127.0.0.1 or localhost.`);
        }
        this.unsubscribe = this.hub.subscribe((ev) => {
            this.broadcastSse("board", ev);
        });
        this.server = createServer((req, res) => {
            void this.handleRequest(req, res).catch((err) => {
                if (!res.headersSent) {
                    sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
                }
            });
        });
        await new Promise((resolve, reject) => {
            this.server.once("error", reject);
            this.server.listen(port, host, () => resolve());
        });
        const address = this.server.address();
        this.boundPort = typeof address === "object" && address ? address.port : port;
        const url = `http://${host}:${this.boundPort}`;
        return {
            port: this.boundPort,
            url,
            authUrl: `${url}/auth?token=${encodeURIComponent(this.uiSessionToken)}`,
        };
    }
    async close() {
        this.unsubscribe?.();
        this.unsubscribe = null;
        for (const client of this.sseClients)
            client.end();
        this.sseClients.clear();
        if (this.server) {
            await new Promise((resolve) => this.server.close(() => resolve()));
            this.server = null;
        }
        if (this.ownsHub) {
            this.hub.close();
        }
    }
    isAllowedHost(hostHeader) {
        if (!hostHeader)
            return false;
        const h = hostHeader.trim().toLowerCase();
        return (h === `127.0.0.1:${this.boundPort}` ||
            h === `localhost:${this.boundPort}` ||
            h === `[::1]:${this.boundPort}`);
    }
    isAllowedOrigin(origin) {
        if (!origin)
            return true;
        const allowed = new Set([
            `http://127.0.0.1:${this.boundPort}`,
            `http://localhost:${this.boundPort}`,
            `http://[::1]:${this.boundPort}`,
        ]);
        return allowed.has(origin);
    }
    hasValidSession(req) {
        const header = req.headers["x-t3-board-token"];
        if (typeof header === "string" && tokensEqual(header, this.uiSessionToken))
            return true;
        const auth = req.headers["authorization"];
        if (typeof auth === "string" && auth.startsWith("Bearer ")) {
            if (tokensEqual(auth.slice(7).trim(), this.uiSessionToken))
                return true;
        }
        const cookies = parseCookies(req.headers.cookie);
        const cookieTok = cookies.get(this.cookieName());
        if (cookieTok && tokensEqual(cookieTok, this.uiSessionToken))
            return true;
        return false;
    }
    broadcastSse(eventName, data) {
        const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
        for (const res of this.sseClients)
            res.write(payload);
    }
    async handleRequest(req, res) {
        if (!this.isAllowedHost(req.headers.host)) {
            return sendJson(res, 403, { error: "Forbidden Host header" });
        }
        const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
        if (!this.isAllowedOrigin(origin)) {
            return sendJson(res, 403, { error: "Forbidden Origin header" });
        }
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${this.boundPort || 7840}`);
        const method = req.method ?? "GET";
        // One-click session bootstrap: validates token, sets cookie, redirects to / (preserving ?project=...)
        if (method === "GET" && url.pathname === "/auth") {
            const token = url.searchParams.get("token") ?? "";
            const projectParam = url.searchParams.get("project");
            if (!token || !tokensEqual(token, this.uiSessionToken)) {
                res.writeHead(302, {
                    Location: "/?expired=1",
                    "Cache-Control": "no-store",
                    "Referrer-Policy": "no-referrer",
                });
                res.end();
                return;
            }
            const location = projectParam ? `/?project=${encodeURIComponent(projectParam)}` : "/";
            res.writeHead(302, {
                Location: location,
                "Set-Cookie": this.sessionCookieHeader(),
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
            });
            res.end();
            return;
        }
        if (method === "POST" && url.pathname === "/auth") {
            const body = await readJsonBody(req);
            const token = extractSessionToken(typeof body["token"] === "string" ? body["token"] : "");
            if (!token || !tokensEqual(token, this.uiSessionToken)) {
                return sendJson(res, 401, { error: "Invalid session token." });
            }
            res.writeHead(200, {
                "Content-Type": "application/json; charset=utf-8",
                "Set-Cookie": this.sessionCookieHeader(),
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
            });
            res.end(JSON.stringify({ ok: true }));
            return;
        }
        // Web UI: NEVER leaks session token in HTML!
        if (method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
            const headers = {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": "no-store",
                "Referrer-Policy": "no-referrer",
                "X-Content-Type-Options": "nosniff",
            };
            if (!this.hasValidSession(req)) {
                res.writeHead(200, headers);
                res.end(LOCK_SCREEN_HTML);
                return;
            }
            const html = readFileSync(UI_HTML_PATH, "utf8");
            res.writeHead(200, headers);
            res.end(html);
            return;
        }
        // Global Streamable HTTP MCP endpoint (routes across ALL projects by `stepToken`)
        if (url.pathname === "/mcp") {
            if (method === "GET") {
                res.writeHead(405, { Allow: "POST, DELETE" });
                res.end();
                return;
            }
            if (method === "DELETE") {
                res.writeHead(204, { "Cache-Control": "no-store" });
                res.end();
                return;
            }
            if (method === "POST") {
                const body = await readJsonBody(req);
                const auth = req.headers["authorization"];
                const bearer = typeof auth === "string" && auth.startsWith("Bearer ") ? auth.slice(7).trim() : null;
                const result = await this.mcp.handleJsonRpc({
                    jsonrpc: typeof body["jsonrpc"] === "string" ? body["jsonrpc"] : "2.0",
                    id: body["id"],
                    method: String(body["method"] ?? ""),
                    params: body["params"] ?? undefined,
                }, bearer);
                if (result.body === null) {
                    res.writeHead(result.httpStatus, { "Cache-Control": "no-store" });
                    res.end();
                    return;
                }
                return sendJson(res, result.httpStatus, result.body);
            }
        }
        // ALL `/api/*` endpoints require valid session authentication
        if (url.pathname.startsWith("/api/")) {
            if (!this.hasValidSession(req)) {
                return sendJson(res, 401, { error: "Session required. Open the /auth?token=... URL from your terminal." });
            }
        }
        if (method === "GET" && url.pathname === "/api/events") {
            const uiHash = createHash("sha256")
                .update(readFileSync(UI_HTML_PATH, "utf8"))
                .digest("hex")
                .slice(0, 12);
            res.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
                Connection: "keep-alive",
            });
            res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, uiHash })}\n\n`);
            this.sseClients.add(res);
            req.on("close", () => this.sseClients.delete(res));
            return;
        }
        // ── Multi-Project Hub Registry Endpoints ────────────────────────────────
        if (method === "GET" && url.pathname === "/api/projects") {
            const projects = await this.hub.listProjects();
            return sendJson(res, 200, { projects });
        }
        if (method === "POST" && url.pathname === "/api/hub/shutdown") {
            sendJson(res, 200, { ok: true });
            if (this.onShutdown) {
                setTimeout(() => this.onShutdown?.(), 50);
            }
            return;
        }
        if (method === "POST" && url.pathname === "/api/projects/discover") {
            const result = await this.hub.discoverT3Projects();
            const projects = await this.hub.listProjects();
            return sendJson(res, 200, { ...result, projects });
        }
        if (method === "POST" && url.pathname === "/api/projects") {
            const body = await readJsonBody(req);
            const projectDir = typeof body["projectDir"] === "string" ? body["projectDir"].trim() : "";
            const trackerRaw = body["tracker"] === "github" || body["tracker"] === "memory" || body["tracker"] === "auto"
                ? body["tracker"]
                : "auto";
            if (!projectDir && trackerRaw !== "memory") {
                return sendJson(res, 400, { error: "projectDir is required" });
            }
            try {
                const managed = this.hub.addProject({
                    projectDir: projectDir || process.cwd(),
                    tracker: trackerRaw,
                    repo: typeof body["repo"] === "string" && body["repo"].trim() ? body["repo"].trim() : undefined,
                    scope: typeof body["scope"] === "string" && body["scope"].trim() ? body["scope"].trim() : undefined,
                });
                const projects = await this.hub.listProjects();
                const summary = projects.find((p) => p.id === managed.info.id) ?? managed.info;
                return sendJson(res, 201, { project: summary, projects });
            }
            catch (err) {
                return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
            }
        }
        const deleteProjectMatch = /^\/api\/projects\/(.+)$/.exec(url.pathname);
        if (method === "DELETE" && deleteProjectMatch?.[1]) {
            const projectId = decodeURIComponent(deleteProjectMatch[1]);
            try {
                await this.hub.removeProject(projectId);
                const projects = await this.hub.listProjects();
                return sendJson(res, 200, { ok: true, projects });
            }
            catch (err) {
                return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
            }
        }
        // ── Project-Scoped Board Endpoints (`?project=<id>`) ────────────────────
        const requestedProject = url.searchParams.get("project");
        const managed = this.hub.getProject(requestedProject);
        if (method === "GET" && url.pathname === "/api/board") {
            const projects = await this.hub.listProjects();
            if (!managed) {
                return sendJson(res, 200, {
                    project: null,
                    projects,
                    tracker: { kind: "memory", scope: "" },
                    health: null,
                    lanes: BOARD_LANES.map((id) => ({ ...LANE_DEFINITIONS[id], kind: "system" })),
                    instructions: {},
                    cards: [],
                });
            }
            const cards = await managed.control.listCards();
            return sendJson(res, 200, {
                project: managed.info,
                projects,
                tracker: { kind: managed.tracker.kind, scope: managed.tracker.scope },
                health: managed.control.getSyncHealth(),
                lanes: managed.control.listBoardLanes(),
                instructions: managed.control.getTransitionInstructions(),
                cards,
            });
        }
        if (!managed) {
            return sendJson(res, 404, {
                error: requestedProject
                    ? `Project not registered: ${requestedProject}`
                    : "No projects registered in T3 Board hub yet.",
            });
        }
        const control = managed.control;
        if (method === "POST" && url.pathname === "/api/sync") {
            const health = await control.syncNow({ force: true });
            return sendJson(res, 200, { ok: true, health });
        }
        if (method === "POST" && url.pathname === "/api/queue/reorder") {
            const body = await readJsonBody(req);
            const rawIds = body["orderedCardIds"];
            if (!Array.isArray(rawIds) || !rawIds.every((id) => typeof id === "string")) {
                return sendJson(res, 400, { error: "orderedCardIds must be an array of strings" });
            }
            const rawLane = typeof body["lane"] === "string" ? body["lane"] : "";
            await control.reorderQueue(rawIds, isBoardLane(rawLane) ? rawLane : undefined);
            return sendJson(res, 200, { ok: true });
        }
        // ── Custom Columns & Transition Instructions ──────────────────────────
        if (method === "POST" && url.pathname === "/api/lanes/preset") {
            const body = await readJsonBody(req);
            const preset = body["preset"];
            if (preset !== "plan" && preset !== "design_plan") {
                return sendJson(res, 400, { error: "preset must be plan or design_plan" });
            }
            try {
                const { created, lanes } = control.createStagePreset(preset);
                return sendJson(res, 201, { created, lanes });
            }
            catch (err) {
                return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
            }
        }
        if (method === "POST" && url.pathname === "/api/lanes") {
            const body = await readJsonBody(req);
            const label = typeof body["label"] === "string" ? body["label"].trim() : "";
            const anchorRaw = typeof body["anchor"] === "string" ? body["anchor"] : "after_queue";
            const onDropRaw = typeof body["onDrop"] === "string" ? body["onDrop"] : "park";
            const instruction = typeof body["instruction"] === "string" ? body["instruction"] : "";
            if (!label)
                return sendJson(res, 400, { error: "label is required" });
            if (!isCustomLaneAnchor(anchorRaw)) {
                return sendJson(res, 400, { error: "anchor must be before_queue, after_queue, or before_done" });
            }
            if (!isCustomLaneDropAction(onDropRaw)) {
                return sendJson(res, 400, { error: "onDrop must be park, plan, or build" });
            }
            try {
                const lane = control.createCustomLane({
                    label,
                    anchor: anchorRaw,
                    onDrop: onDropRaw,
                    instruction,
                    ...(typeof body["artifactPath"] === "string" ? { artifactPath: body["artifactPath"] } : {}),
                });
                return sendJson(res, 201, { lane, lanes: control.listBoardLanes() });
            }
            catch (err) {
                return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
            }
        }
        const laneMatch = /^\/api\/lanes\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
        if (laneMatch?.[1]) {
            const laneId = decodeURIComponent(laneMatch[1]);
            const subAction = laneMatch[2];
            if (!isCustomLaneId(laneId)) {
                return sendJson(res, 400, { error: "Invalid custom column ID" });
            }
            if (method === "POST" && subAction === "reorder") {
                const body = await readJsonBody(req);
                const rawIds = body["orderedCardIds"];
                if (!Array.isArray(rawIds) || !rawIds.every((id) => typeof id === "string")) {
                    return sendJson(res, 400, { error: "orderedCardIds must be an array of strings" });
                }
                try {
                    control.reorderCustomLane(laneId, rawIds);
                    return sendJson(res, 200, { ok: true });
                }
                catch (err) {
                    return sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            if (method === "PATCH" && !subAction) {
                const body = await readJsonBody(req);
                if (body["anchor"] !== undefined && (typeof body["anchor"] !== "string" || !isCustomLaneAnchor(body["anchor"]))) {
                    return sendJson(res, 400, { error: "anchor must be before_queue, after_queue, or before_done" });
                }
                if (body["onDrop"] !== undefined && (typeof body["onDrop"] !== "string" || !isCustomLaneDropAction(body["onDrop"]))) {
                    return sendJson(res, 400, { error: "onDrop must be park, plan, or build" });
                }
                try {
                    const lane = control.updateCustomLane(laneId, {
                        ...(typeof body["label"] === "string" ? { label: body["label"] } : {}),
                        ...(typeof body["anchor"] === "string" ? { anchor: body["anchor"] } : {}),
                        ...(typeof body["onDrop"] === "string" ? { onDrop: body["onDrop"] } : {}),
                        ...(typeof body["instruction"] === "string" ? { instruction: body["instruction"] } : {}),
                        ...(typeof body["artifactPath"] === "string" || body["artifactPath"] === null
                            ? { artifactPath: body["artifactPath"] }
                            : {}),
                    });
                    return sendJson(res, 200, { lane, lanes: control.listBoardLanes() });
                }
                catch (err) {
                    return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            if (method === "DELETE" && !subAction) {
                let resDel;
                try {
                    resDel = control.deleteCustomLane(laneId);
                }
                catch (err) {
                    // An agent still running in the column: a conflict the user resolves by stopping it.
                    return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
                }
                if (!resDel.deleted)
                    return sendJson(res, 404, { error: "Custom column not found" });
                return sendJson(res, 200, { ...resDel, lanes: control.listBoardLanes() });
            }
        }
        if (method === "PUT" && url.pathname === "/api/instructions") {
            const body = await readJsonBody(req);
            const patch = {};
            for (const k of ["plan", "build", "fix", "resume"]) {
                if (typeof body[k] === "string")
                    patch[k] = body[k];
            }
            const instructions = control.setTransitionInstructions(patch);
            return sendJson(res, 200, { instructions });
        }
        if (method === "POST" && url.pathname === "/api/cards") {
            const body = await readJsonBody(req);
            const title = String(body["title"] ?? "").trim();
            if (!title)
                return sendJson(res, 400, { error: "title is required" });
            const card = await control.createIssue(title, String(body["body"] ?? ""));
            return sendJson(res, 201, card);
        }
        const cardMatch = /^\/api\/cards\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);
        if (cardMatch?.[1]) {
            const cardId = decodeURIComponent(cardMatch[1]);
            const action = cardMatch[2];
            if (method === "GET" && !action) {
                const card = await control.getCard(cardId);
                return card ? sendJson(res, 200, card) : sendJson(res, 404, { error: "Card not found" });
            }
            if (method === "GET" && action === "artifacts") {
                try {
                    return sendJson(res, 200, { artifacts: await control.listCardArtifacts(cardId) });
                }
                catch (err) {
                    return sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            if (method === "POST" && action === "move") {
                const body = await readJsonBody(req);
                const laneId = body["laneId"];
                if (!isAnyLaneId(laneId)) {
                    return sendJson(res, 400, { error: "laneId must be a board lane or custom column ID" });
                }
                try {
                    const result = await control.moveCard(cardId, laneId, { confirmed: body["confirmed"] === true });
                    return sendJson(res, 200, { card: result.card, consequence: toDropView(result.consequence) });
                }
                catch (err) {
                    return sendConflict(res, err);
                }
            }
            if (method === "POST" && action === "dispatch") {
                const body = await readJsonBody(req);
                const modeRaw = String(body["mode"] ?? "build");
                if (modeRaw !== "plan" && modeRaw !== "build" && modeRaw !== "fix") {
                    return sendJson(res, 400, { error: "mode must be plan, build, or fix" });
                }
                try {
                    const result = await control.dispatch(cardId, modeRaw, {
                        forceIgnoreDependencies: body["forceIgnoreDependencies"] === true,
                        extraInstruction: typeof body["extraInstruction"] === "string" ? body["extraInstruction"] : undefined,
                        targetPrId: typeof body["targetPrId"] === "string" ? body["targetPrId"] : undefined,
                        targetPrNumber: typeof body["targetPrNumber"] === "number" ? body["targetPrNumber"] : undefined,
                        stageLaneId: typeof body["stageLaneId"] === "string" ? body["stageLaneId"] : undefined,
                        stageFeedback: typeof body["stageFeedback"] === "string" ? body["stageFeedback"] : undefined,
                    });
                    return sendJson(res, 200, { card: result.card, stepId: result.stepId });
                }
                catch (err) {
                    return sendConflict(res, err);
                }
            }
            if (method === "POST" && action === "approve-plan") {
                const body = await readJsonBody(req);
                try {
                    const card = await control.approvePlanAndBuild(cardId, {
                        expectedPlanRevision: typeof body["expectedPlanRevision"] === "number"
                            ? body["expectedPlanRevision"]
                            : undefined,
                        extraInstruction: typeof body["extraInstruction"] === "string" ? body["extraInstruction"] : undefined,
                    });
                    return sendJson(res, 200, card);
                }
                catch (err) {
                    return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            if (method === "POST" && action === "stop") {
                const card = await control.stop(cardId);
                return sendJson(res, 200, card);
            }
            if (method === "POST" && action === "resume") {
                const body = await readJsonBody(req);
                try {
                    const result = await control.resume(cardId, {
                        forceIgnoreDependencies: body["forceIgnoreDependencies"] === true,
                        extraInstruction: typeof body["extraInstruction"] === "string" ? body["extraInstruction"] : undefined,
                    });
                    return sendJson(res, 200, { card: result.card, stepId: result.stepId });
                }
                catch (err) {
                    return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            if (method === "POST" && action === "reply") {
                const body = await readJsonBody(req);
                const message = typeof body["message"] === "string" ? body["message"].trim() : "";
                if (!message) {
                    return sendJson(res, 400, { error: "message is required" });
                }
                try {
                    const card = await control.replyToCard(cardId, message);
                    return sendJson(res, 200, card);
                }
                catch (err) {
                    return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            if (method === "POST" && action === "dismiss") {
                try {
                    const card = await control.dismissCard(cardId);
                    return sendJson(res, 200, card);
                }
                catch (err) {
                    return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            if (method === "POST" && action === "state") {
                const body = await readJsonBody(req);
                const stateRaw = body["state"];
                if (stateRaw !== "open" && stateRaw !== "closed") {
                    return sendJson(res, 400, { error: "state must be open or closed" });
                }
                try {
                    const card = await control.setIssueState(cardId, stateRaw);
                    return sendJson(res, 200, card);
                }
                catch (err) {
                    return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            if (method === "POST" && action === "discard-worktree") {
                try {
                    const card = await control.discardWorktree(cardId);
                    return sendJson(res, 200, card);
                }
                catch (err) {
                    return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            if (method === "POST" && action === "mark-pr-ready") {
                const body = await readJsonBody(req);
                const prId = typeof body["prId"] === "string" && body["prId"].trim() ? body["prId"].trim() : undefined;
                try {
                    const card = await control.markPrReady(cardId, prId);
                    return sendJson(res, 200, card);
                }
                catch (err) {
                    return sendJson(res, 409, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            if (method === "POST" && action === "place") {
                const body = await readJsonBody(req);
                const rawLane = body["laneId"];
                if (rawLane !== null && (typeof rawLane !== "string" || !isCustomLaneId(rawLane))) {
                    return sendJson(res, 400, { error: "laneId must be a valid custom column ID or null" });
                }
                try {
                    const result = await control.placeCardInCustomLane(cardId, rawLane);
                    return sendJson(res, 200, result);
                }
                catch (err) {
                    return sendConflict(res, err);
                }
            }
        }
        const artifactMatch = /^\/api\/artifacts\/([^/]+)\/(viewed|approve|revise)$/.exec(url.pathname);
        if (method === "POST" && artifactMatch?.[1]) {
            const artifactId = decodeURIComponent(artifactMatch[1]);
            if (artifactMatch[2] === "viewed") {
                try {
                    control.markArtifactViewed(artifactId);
                    return sendJson(res, 200, { ok: true });
                }
                catch (err) {
                    return sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
                }
            }
            const body = await readJsonBody(req);
            const expectedRevision = body["expectedRevision"];
            if (typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision)) {
                return sendJson(res, 400, { error: "expectedRevision must be an integer" });
            }
            if (artifactMatch[2] === "revise") {
                const feedback = body["feedback"];
                if (typeof feedback !== "string" || !feedback.trim()) {
                    return sendJson(res, 400, { error: "feedback must be a non-empty string" });
                }
                let cardKey;
                try {
                    cardKey = control.artifactCardId(artifactId);
                }
                catch (err) {
                    return sendJson(res, 404, { error: err instanceof Error ? err.message : String(err) });
                }
                try {
                    const card = await control.reviseArtifact(cardKey, artifactId, expectedRevision, feedback);
                    return sendJson(res, 200, { card });
                }
                catch (err) {
                    return sendConflict(res, err);
                }
            }
            const launchNext = body["launchNext"] ?? null;
            if (launchNext !== null && !isAnyLaneId(launchNext)) {
                return sendJson(res, 400, { error: "launchNext must be a board lane, a custom column ID or null" });
            }
            try {
                const cardKey = control.artifactCardId(artifactId);
                const card = await control.approveArtifact(cardKey, artifactId, expectedRevision, { launchNext });
                return sendJson(res, 200, { card });
            }
            catch (err) {
                return sendConflict(res, err);
            }
        }
        return sendJson(res, 404, { error: "Not found" });
    }
}
const LOCK_SCREEN_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Unlock T3 Board</title>
    <style>
      :root { color-scheme: dark light; }
      body { font-family: -apple-system, BlinkMacSystemFont, "Inter", sans-serif; display: grid; place-items: center; height: 100vh; margin: 0; background: #0b0c0f; color: #eceef2; }
      @media (prefers-color-scheme: light) { body { background: #f6f7f9; color: #14171f; } }
      form { width: min(400px, 92vw); padding: 20px; border-radius: 10px; border: 1px solid rgba(128,128,128,.25); display: flex; flex-direction: column; gap: 10px; }
      input { padding: 8px 10px; border-radius: 7px; border: 1px solid rgba(128,128,128,.35); background: transparent; color: inherit; font-size: 13px; }
      button { padding: 8px 12px; border-radius: 7px; border: none; background: #2563eb; color: #fff; font-weight: 500; cursor: pointer; }
      button:disabled { opacity: 0.55; cursor: not-allowed; }
      .err { color: #ef4444; font-size: 12px; min-height: 16px; }
      .note { color: #f59e0b; font-size: 12px; }
    </style>
  </head>
  <body>
    <form id="f">
      <strong>Unlock T3 Board</strong>
      <div id="expiredNote" class="note" style="display:none">That session link expired. Paste the current token or full <code>/auth?token=…</code> link from your terminal.</div>
      <div style="font-size:12px;opacity:.75">Open the <code>/auth?token=…</code> link from your terminal, or paste either the full URL or token below.</div>
      <input id="tok" type="text" autocomplete="off" spellcheck="false" placeholder="Paste /auth?token=… URL or token" autofocus />
      <button id="unlockBtn" type="submit">Unlock</button>
      <div id="err" class="err"></div>
    </form>
    <script type="module">
      const params = new URLSearchParams(location.search);
      if (params.get("expired") === "1") {
        document.getElementById("expiredNote").style.display = "block";
      }
      const btn = document.getElementById("unlockBtn");
      const errEl = document.getElementById("err");
      document.getElementById("f").onsubmit = async (e) => {
        e.preventDefault();
        const token = document.getElementById("tok").value.trim();
        if (!token) { errEl.textContent = "Paste a session token or /auth URL."; return; }
        errEl.textContent = "";
        btn.disabled = true;
        btn.textContent = "Unlocking…";
        try {
          const res = await fetch("/auth", {
            method: "POST",
            credentials: "same-origin",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ token }),
          });
          if (res.ok) {
            const proj = params.get("project");
            location.replace(proj ? "/?project=" + encodeURIComponent(proj) : "/");
          } else {
            const data = await res.json().catch(() => ({}));
            errEl.textContent = data.error || "Invalid session token.";
          }
        } catch {
          errEl.textContent = "Could not reach T3 Board server.";
        } finally {
          btn.disabled = false;
          btn.textContent = "Unlock";
        }
      };
    </script>
  </body>
</html>`;
