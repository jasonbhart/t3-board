import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { LiveT3Bridge, MockT3Bridge } from "../t3/T3Bridge.js";
import { detectProjectEnvironment } from "../tracker/autoDetect.js";
import { GitHubTrackerAdapter } from "../tracker/GitHubTrackerAdapter.js";
import { MemoryTrackerAdapter } from "../tracker/MemoryTrackerAdapter.js";
import { MissionControl } from "./MissionControl.js";
import { RuntimeStore } from "./RuntimeStore.js";
import { GitWorktreeProvisioner, MockWorktreeProvisioner, } from "./WorktreeManager.js";
const ACTIVE_VIEW_WINDOW_MS = 5 * 60 * 1000;
/**
 * Multi-project local T3 Board Hub:
 * - Hosts N isolated projects (each with its own SQLite DB, TrackerAdapter, and MissionControl)
 *   behind ONE loopback port (`127.0.0.1:7840`), ONE browser session cookie, and ONE global `/mcp` endpoint.
 * - Routes MCP `stepToken` calls cleanly to whichever project owns the active step or receipt.
 * - Uses demand-driven background polling (only polls projects with active agents or recent UI views).
 */
export class BoardHub {
    projects = new Map();
    listeners = new Set();
    registryPath;
    /**
     * Ids removed by the user. Every other on-disk entry survives a write even when it is not loaded
     * (not hydrated yet, checkout missing, credentials unavailable), so it comes back next start.
     */
    removedRegistryIds = new Set();
    boardsDir;
    liveBridgeFactory;
    liveWorktreeFactory;
    defaultProjectId = null;
    syncTimer = null;
    constructor(options) {
        this.registryPath = options?.registryPath === undefined ? null : options.registryPath;
        this.boardsDir = options?.boardsDir ?? join(homedir(), ".t3-board", "boards");
        this.liveBridgeFactory = options?.liveBridgeFactory ?? (() => new LiveT3Bridge());
        this.liveWorktreeFactory = options?.liveWorktreeFactory ?? (() => new GitWorktreeProvisioner());
    }
    /** Load previously registered GitHub projects from `~/.t3-board/projects.json` (skipping broken/missing ones safely). */
    loadPersistedProjects() {
        const persisted = this.readPersistedRegistry();
        for (const item of persisted) {
            if (!item?.id || !item.projectDir || item.kind !== "github")
                continue;
            if (!existsSync(item.projectDir))
                continue;
            try {
                this.addProject({
                    projectDir: item.projectDir,
                    tracker: "github",
                    repo: item.owner && item.repo ? `${item.owner}/${item.repo}` : item.id,
                    eagerSync: false,
                    ...(item.addedAt ? { addedAt: item.addedAt } : {}),
                });
            }
            catch {
                // Skip projects whose credentials or remote changed; user can re-add later
            }
        }
    }
    /**
     * Auto-discover all GitHub-backed projects currently registered in the paired T3 Code instance
     * (`GET /api/orchestration/shell`) and register them in this Hub automatically.
     */
    async discoverT3Projects(explicitBridge) {
        const bridge = explicitBridge ?? this.liveBridgeFactory();
        if (!bridge.listProjects)
            return { discovered: [], totalT3Projects: 0 };
        let t3Projects;
        try {
            t3Projects = await bridge.listProjects();
        }
        catch {
            return { discovered: [], totalT3Projects: 0 };
        }
        const discovered = [];
        for (const proj of t3Projects) {
            if (proj.archived || !proj.workspaceRoot || !existsSync(proj.workspaceRoot))
                continue;
            const envInfo = detectProjectEnvironment(proj.workspaceRoot);
            const hasGitHub = envInfo.remote?.forge === "github" || Boolean(envInfo.repoConfig?.repo);
            if (!hasGitHub)
                continue;
            try {
                const scope = envInfo.repoConfig?.repo ??
                    (envInfo.remote?.forge === "github" ? `${envInfo.remote.owner}/${envInfo.remote.repo}` : undefined);
                const alreadyExists = scope ? this.projects.has(scope) : false;
                const managed = this.addProject({
                    projectDir: proj.workspaceRoot,
                    tracker: "github",
                    repo: scope,
                    eagerSync: false,
                });
                if (!alreadyExists) {
                    discovered.push(managed.info.id);
                }
            }
            catch {
                // Skip repos without valid GitHub auth or broken git config
            }
        }
        return { discovered, totalT3Projects: t3Projects.length };
    }
    readPersistedRegistry() {
        if (!this.registryPath || !existsSync(this.registryPath))
            return [];
        try {
            const raw = JSON.parse(readFileSync(this.registryPath, "utf8"));
            return raw.projects ?? [];
        }
        catch {
            return []; // Ignore corrupt registry file
        }
    }
    persistRegistry() {
        if (!this.registryPath)
            return;
        const githubProjects = [...this.projects.values()]
            .map((p) => p.info)
            .filter((p) => p.kind === "github");
        const known = new Set(githubProjects.map((p) => p.id));
        for (const item of this.readPersistedRegistry()) {
            if (item?.id && !known.has(item.id) && !this.removedRegistryIds.has(item.id))
                githubProjects.push(item);
        }
        mkdirSync(dirname(this.registryPath), { recursive: true });
        writeFileSync(this.registryPath, JSON.stringify({ projects: githubProjects }, null, 2) + "\n", "utf8");
    }
    /** Register an already-constructed project runtime (used by demo mode & tests). */
    registerManagedProject(input) {
        const existing = this.projects.get(input.info.id);
        if (existing) {
            if ((input.initialLastViewedAt ?? 0) > 0) {
                existing.lastViewedAt = Date.now();
            }
            return existing;
        }
        const unsubscribe = input.control.subscribe((ev) => {
            this.emit({
                type: "board_updated",
                projectId: input.info.id,
                ...(ev.cardId !== undefined ? { cardId: ev.cardId } : {}),
                detail: ev.detail,
                at: ev.at,
            });
        });
        const managed = {
            info: input.info,
            runtime: input.runtime,
            tracker: input.tracker,
            control: input.control,
            ownsRuntime: input.ownsRuntime ?? false,
            lastViewedAt: input.initialLastViewedAt ?? 0,
            unsubscribe,
        };
        this.projects.set(input.info.id, managed);
        if (!this.defaultProjectId) {
            this.defaultProjectId = input.info.id;
        }
        this.emit({
            type: "projects_updated",
            projectId: input.info.id,
            detail: `Registered project ${input.info.name}`,
            at: new Date().toISOString(),
        });
        return managed;
    }
    /** Detect and register a real GitHub repository (or memory demo) at runtime. */
    addProject(input) {
        const absDir = resolve(input.projectDir);
        if (input.tracker !== "memory" && !existsSync(absDir)) {
            throw new Error(`Project directory does not exist: ${absDir}`);
        }
        const envInfo = detectProjectEnvironment(absDir);
        const requestedTracker = input.tracker ?? envInfo.repoConfig?.tracker ?? "auto";
        const explicitRepoStr = input.repo ?? envInfo.repoConfig?.repo;
        const explicitRepo = explicitRepoStr
            ? (() => {
                const [owner, repo] = explicitRepoStr.split("/");
                return owner && repo ? { owner: owner.trim(), repo: repo.trim() } : null;
            })()
            : null;
        const useGitHub = requestedTracker === "github" ||
            (requestedTracker === "auto" && (explicitRepo !== null || envInfo.remote?.forge === "github"));
        if (!useGitHub && requestedTracker !== "memory") {
            throw new Error(`No GitHub repository detected in ${absDir}. Pass \`owner/repo\` explicitly or use a GitHub-backed git checkout.`);
        }
        if (useGitHub) {
            const target = explicitRepo ??
                (envInfo.remote?.forge === "github"
                    ? { owner: envInfo.remote.owner, repo: envInfo.remote.repo }
                    : null);
            if (!target) {
                throw new Error(`Could not determine GitHub owner/repo for ${absDir}.`);
            }
            const id = `${target.owner}/${target.repo}`;
            const eager = input.eagerSync !== false;
            const existing = this.projects.get(id);
            if (existing) {
                if (eager)
                    existing.lastViewedAt = Date.now();
                return existing;
            }
            const scopeHash = createHash("sha256").update(id).digest("hex").slice(0, 12);
            const dbPath = this.registryPath
                ? join(this.boardsDir, `${scopeHash}.sqlite`)
                : ":memory:";
            const runtime = new RuntimeStore(dbPath);
            try {
                const tracker = new GitHubTrackerAdapter({
                    owner: target.owner,
                    repo: target.repo,
                    runtimeStore: runtime,
                });
                const bridge = this.liveBridgeFactory();
                const worktrees = this.liveWorktreeFactory();
                const control = new MissionControl({
                    tracker,
                    runtime,
                    bridge,
                    worktrees,
                    projectDir: envInfo.projectDir,
                });
                const managed = this.registerManagedProject({
                    info: {
                        id,
                        name: id,
                        kind: "github",
                        projectDir: envInfo.projectDir,
                        owner: target.owner,
                        repo: target.repo,
                        addedAt: input.addedAt ?? new Date().toISOString(),
                    },
                    runtime,
                    tracker,
                    control,
                    ownsRuntime: true,
                    initialLastViewedAt: eager ? Date.now() : 0,
                });
                this.persistRegistry();
                if (eager) {
                    void control.syncNow().catch(() => { });
                }
                return managed;
            }
            catch (err) {
                runtime.close();
                throw err;
            }
        }
        const demoScope = input.scope ?? "demo/t3-board";
        const existingDemo = this.projects.get(demoScope);
        if (existingDemo) {
            existingDemo.lastViewedAt = Date.now();
            return existingDemo;
        }
        const runtime = new RuntimeStore(":memory:");
        const tracker = new MemoryTrackerAdapter({ scope: demoScope, seed: input.seedDemo ?? true });
        const bridge = new MockT3Bridge();
        const worktrees = new MockWorktreeProvisioner();
        const control = new MissionControl({
            tracker,
            runtime,
            bridge,
            worktrees,
            projectDir: absDir,
        });
        return this.registerManagedProject({
            info: {
                id: demoScope,
                name: demoScope,
                kind: "memory",
                projectDir: absDir,
                addedAt: new Date().toISOString(),
            },
            runtime,
            tracker,
            control,
            ownsRuntime: true,
        });
    }
    /** Remove a project from the hub (refuses if any agent is actively running/orphaned). */
    async removeProject(projectId) {
        const managed = this.projects.get(projectId);
        if (!managed)
            throw new Error(`Project not found: ${projectId}`);
        const cards = await managed.control.listCards();
        const busy = cards.find((c) => {
            const st = c.execution.status;
            return st === "starting" || st === "running" || st === "stopping" || st === "orphaned";
        });
        if (busy) {
            throw new Error(`Cannot remove ${projectId}: ${busy.key} is currently ${busy.execution.status}.`);
        }
        managed.unsubscribe();
        managed.control.stopAutoSync();
        if (managed.ownsRuntime) {
            managed.runtime.close();
        }
        this.projects.delete(projectId);
        this.removedRegistryIds.add(projectId);
        if (this.defaultProjectId === projectId) {
            this.defaultProjectId = this.projects.keys().next().value ?? null;
        }
        this.persistRegistry();
        this.emit({
            type: "projects_updated",
            projectId,
            detail: `Removed project ${projectId}`,
            at: new Date().toISOString(),
        });
    }
    getProject(projectId) {
        const key = projectId?.trim();
        const found = key
            ? this.projects.get(key)
            : this.defaultProjectId
                ? this.projects.get(this.defaultProjectId)
                : this.projects.values().next().value;
        if (!found)
            return null;
        const now = Date.now();
        found.lastViewedAt = now;
        // Lazy first/stale sync when the user opens a project that was registered in the background
        if (found.info.kind === "github") {
            const health = found.control.getSyncHealth();
            const lastMs = health.lastSyncedAt ? Date.parse(health.lastSyncedAt) : 0;
            if (!lastMs || now - lastMs > 60_000) {
                void found.control.syncNow().catch(() => { });
            }
        }
        return found;
    }
    setDefaultProject(projectId) {
        if (this.projects.has(projectId)) {
            this.defaultProjectId = projectId;
        }
    }
    async listProjects() {
        const summaries = [];
        for (const managed of this.projects.values()) {
            const cards = await managed.control.listCards();
            const health = managed.control.getSyncHealth();
            summaries.push({
                ...managed.info,
                needsYouCount: cards.filter((c) => c.attention === "needs_you").length,
                runningCount: cards.filter((c) => c.attention === "running").length,
                issueCount: cards.length,
                lastSyncedAt: health.lastSyncedAt,
                lastError: health.lastError,
            });
        }
        return summaries;
    }
    /**
     * Demand-driven smart sync: polls ONLY projects with live running/needs_you agents OR viewed
     * in the last 5 minutes, so registering many repos never wastes GitHub rate limit on idle boards.
     */
    startSmartSync(intervalMs = 60_000) {
        if (this.syncTimer)
            return;
        this.syncTimer = setInterval(() => {
            const now = Date.now();
            for (const managed of this.projects.values()) {
                const hasLiveAgent = managed.runtime.listLiveThreadExecutions(managed.tracker.scope).length > 0;
                const recentlyViewed = managed.lastViewedAt > 0 && now - managed.lastViewedAt <= ACTIVE_VIEW_WINDOW_MS;
                if (hasLiveAgent || recentlyViewed) {
                    void managed.control.syncNow().catch(() => { });
                }
            }
        }, intervalMs);
        this.syncTimer.unref?.();
    }
    stopSmartSync() {
        if (this.syncTimer) {
            clearInterval(this.syncTimer);
            this.syncTimer = null;
        }
    }
    subscribe(listener) {
        this.listeners.add(listener);
        return () => this.listeners.delete(listener);
    }
    emit(event) {
        for (const listener of this.listeners)
            listener(event);
    }
    // ── Global Multi-Project MCP Routing ──────────────────────────────────────
    async getTaskForAgent(stepToken) {
        for (const managed of this.projects.values()) {
            if (managed.runtime.verifyStepToken(stepToken)) {
                return managed.control.getTaskForAgent(stepToken);
            }
        }
        throw new Error("Unauthorized or expired step capability token.");
    }
    async reportStatusFromAgent(input) {
        // 1. Check receipt match across all projects first (handles idempotent retries after revocation)
        for (const managed of this.projects.values()) {
            if (managed.runtime.findMatchingReceipt(input.stepToken, input.idempotencyKey)) {
                return managed.control.reportStatusFromAgent(input);
            }
        }
        // 2. Check active step token ownership across all projects
        for (const managed of this.projects.values()) {
            if (managed.runtime.verifyStepToken(input.stepToken)) {
                return managed.control.reportStatusFromAgent(input);
            }
        }
        throw new Error("Unauthorized or expired step capability token.");
    }
    close() {
        this.stopSmartSync();
        for (const managed of this.projects.values()) {
            managed.unsubscribe();
            managed.control.stopAutoSync();
            if (managed.ownsRuntime) {
                managed.runtime.close();
            }
        }
        this.projects.clear();
    }
}
