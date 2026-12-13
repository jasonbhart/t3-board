import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { BoardCardView, ExecutionMode, TrackerKind } from "../domain/types.ts";
import { LiveT3Bridge, MockT3Bridge, type T3Bridge } from "../t3/T3Bridge.ts";
import { detectProjectEnvironment } from "../tracker/autoDetect.ts";
import { GitHubTrackerAdapter } from "../tracker/GitHubTrackerAdapter.ts";
import { MemoryTrackerAdapter } from "../tracker/MemoryTrackerAdapter.ts";
import type { TrackerAdapter } from "../tracker/TrackerAdapter.ts";
import type { AgentReportResult, BoardEvent } from "./MissionControl.ts";
import { MissionControl } from "./MissionControl.ts";
import { RuntimeStore } from "./RuntimeStore.ts";
import {
  GitWorktreeProvisioner,
  MockWorktreeProvisioner,
  type WorktreeProvisioner,
} from "./WorktreeManager.ts";

export interface RegisteredProject {
  readonly id: string;
  readonly name: string;
  readonly kind: TrackerKind;
  readonly projectDir: string;
  readonly owner?: string;
  readonly repo?: string;
  readonly addedAt: string;
}

export interface ProjectSummary extends RegisteredProject {
  readonly needsYouCount: number;
  readonly runningCount: number;
  readonly issueCount: number;
  readonly lastSyncedAt: string | null;
  readonly lastError: string | null;
}

export interface HubEvent {
  readonly type: "board_updated" | "projects_updated";
  readonly projectId?: string;
  readonly cardId?: string;
  readonly detail: string;
  readonly at: string;
}

export type HubListener = (event: HubEvent) => void;

export interface McpAgentController {
  getTaskForAgent(stepToken: string): Promise<{
    readonly card: BoardCardView;
    readonly stepId: string;
    readonly mode: ExecutionMode;
  }>;
  reportStatusFromAgent(input: {
    readonly stepToken: string;
    readonly status: "plan_ready" | "needs_you" | "ready_for_review" | "failed";
    readonly summary: string;
    readonly idempotencyKey: string;
    readonly planMarkdown?: string;
    readonly prUrl?: string;
  }): Promise<AgentReportResult>;
}

export interface ManagedProject {
  readonly info: RegisteredProject;
  readonly runtime: RuntimeStore;
  readonly tracker: TrackerAdapter;
  readonly control: MissionControl;
  readonly ownsRuntime: boolean;
  lastViewedAt: number;
  readonly unsubscribe: () => void;
}

export interface AddProjectInput {
  readonly projectDir: string;
  readonly tracker?: "auto" | "github" | "memory";
  readonly repo?: string;
  readonly scope?: string;
  readonly seedDemo?: boolean;
  /** When false (background discovery/hydration), do not eagerly sync or mark as recently viewed. */
  readonly eagerSync?: boolean;
  /** When restoring from the registry: keep the original registration time. */
  readonly addedAt?: string;
}

const ACTIVE_VIEW_WINDOW_MS = 5 * 60 * 1000;

/**
 * Multi-project local T3 Board Hub:
 * - Hosts N isolated projects (each with its own SQLite DB, TrackerAdapter, and MissionControl)
 *   behind ONE loopback port (`127.0.0.1:7840`), ONE browser session cookie, and ONE global `/mcp` endpoint.
 * - Routes MCP `stepToken` calls cleanly to whichever project owns the active step or receipt.
 * - Uses demand-driven background polling (only polls projects with active agents or recent UI views).
 */
export class BoardHub implements McpAgentController {
  private readonly projects = new Map<string, ManagedProject>();
  private readonly listeners = new Set<HubListener>();
  private readonly registryPath: string | null;
  /**
   * Ids removed by the user. Every other on-disk entry survives a write even when it is not loaded
   * (not hydrated yet, checkout missing, credentials unavailable), so it comes back next start.
   */
  private readonly removedRegistryIds = new Set<string>();
  private readonly boardsDir: string;
  private readonly liveBridgeFactory: () => T3Bridge;
  private readonly liveWorktreeFactory: () => WorktreeProvisioner;
  private defaultProjectId: string | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: {
    readonly registryPath?: string | null;
    readonly boardsDir?: string;
    readonly liveBridgeFactory?: () => T3Bridge;
    readonly liveWorktreeFactory?: () => WorktreeProvisioner;
  }) {
    this.registryPath = options?.registryPath === undefined ? null : options.registryPath;
    this.boardsDir = options?.boardsDir ?? join(homedir(), ".t3-board", "boards");
    this.liveBridgeFactory = options?.liveBridgeFactory ?? (() => new LiveT3Bridge());
    this.liveWorktreeFactory = options?.liveWorktreeFactory ?? (() => new GitWorktreeProvisioner());
  }

  /** Load previously registered GitHub projects from `~/.t3-board/projects.json` (skipping broken/missing ones safely). */
  loadPersistedProjects(): void {
    const persisted = this.readPersistedRegistry();
    for (const item of persisted) {
      if (!item?.id || !item.projectDir || item.kind !== "github") continue;
      if (!existsSync(item.projectDir)) continue;
      try {
        this.addProject({
          projectDir: item.projectDir,
          tracker: "github",
          repo: item.owner && item.repo ? `${item.owner}/${item.repo}` : item.id,
          eagerSync: false,
          ...(item.addedAt ? { addedAt: item.addedAt } : {}),
        });
      } catch {
        // Skip projects whose credentials or remote changed; user can re-add later
      }
    }
  }

  /**
   * Auto-discover all GitHub-backed projects currently registered in the paired T3 Code instance
   * (`GET /api/orchestration/shell`) and register them in this Hub automatically.
   */
  async discoverT3Projects(
    explicitBridge?: T3Bridge,
  ): Promise<{ readonly discovered: readonly string[]; readonly totalT3Projects: number }> {
    const bridge = explicitBridge ?? this.liveBridgeFactory();
    if (!bridge.listProjects) return { discovered: [], totalT3Projects: 0 };
    let t3Projects;
    try {
      t3Projects = await bridge.listProjects();
    } catch {
      return { discovered: [], totalT3Projects: 0 };
    }

    const discovered: string[] = [];
    for (const proj of t3Projects) {
      if (proj.archived || !proj.workspaceRoot || !existsSync(proj.workspaceRoot)) continue;
      const envInfo = detectProjectEnvironment(proj.workspaceRoot);
      const hasGitHub = envInfo.remote?.forge === "github" || Boolean(envInfo.repoConfig?.repo);
      if (!hasGitHub) continue;
      try {
        const scope =
          envInfo.repoConfig?.repo ??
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
      } catch {
        // Skip repos without valid GitHub auth or broken git config
      }
    }
    return { discovered, totalT3Projects: t3Projects.length };
  }

  private readPersistedRegistry(): readonly RegisteredProject[] {
    if (!this.registryPath || !existsSync(this.registryPath)) return [];
    try {
      const raw = JSON.parse(readFileSync(this.registryPath, "utf8")) as {
        readonly projects?: readonly RegisteredProject[];
      };
      return raw.projects ?? [];
    } catch {
      return []; // Ignore corrupt registry file
    }
  }

  private persistRegistry(): void {
    if (!this.registryPath) return;
    const githubProjects = [...this.projects.values()]
      .map((p) => p.info)
      .filter((p) => p.kind === "github");
    const known = new Set(githubProjects.map((p) => p.id));
    for (const item of this.readPersistedRegistry()) {
      if (item?.id && !known.has(item.id) && !this.removedRegistryIds.has(item.id)) githubProjects.push(item);
    }
    mkdirSync(dirname(this.registryPath), { recursive: true });
    writeFileSync(
      this.registryPath,
      JSON.stringify({ projects: githubProjects }, null, 2) + "\n",
      "utf8",
    );
  }

  /** Register an already-constructed project runtime (used by demo mode & tests). */
  registerManagedProject(input: {
    readonly info: RegisteredProject;
    readonly runtime: RuntimeStore;
    readonly tracker: TrackerAdapter;
    readonly control: MissionControl;
    readonly ownsRuntime?: boolean;
    readonly initialLastViewedAt?: number;
  }): ManagedProject {
    const existing = this.projects.get(input.info.id);
    if (existing) {
      if ((input.initialLastViewedAt ?? 0) > 0) {
        existing.lastViewedAt = Date.now();
      }
      return existing;
    }

    const unsubscribe = input.control.subscribe((ev: BoardEvent) => {
      this.emit({
        type: "board_updated",
        projectId: input.info.id,
        ...(ev.cardId !== undefined ? { cardId: ev.cardId } : {}),
        detail: ev.detail,
        at: ev.at,
      });
    });

    const managed: ManagedProject = {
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
  addProject(input: AddProjectInput): ManagedProject {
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

    const useGitHub =
      requestedTracker === "github" ||
      (requestedTracker === "auto" && (explicitRepo !== null || envInfo.remote?.forge === "github"));

    if (!useGitHub && requestedTracker !== "memory") {
      throw new Error(
        `No GitHub repository detected in ${absDir}. Pass \`owner/repo\` explicitly or use a GitHub-backed git checkout.`,
      );
    }

    if (useGitHub) {
      const target =
        explicitRepo ??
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
        if (eager) existing.lastViewedAt = Date.now();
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
          void control.syncNow().catch(() => {});
        }
        return managed;
      } catch (err) {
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
  async removeProject(projectId: string): Promise<void> {
    const managed = this.projects.get(projectId);
    if (!managed) throw new Error(`Project not found: ${projectId}`);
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

  getProject(projectId?: string | null): ManagedProject | null {
    const key = projectId?.trim();
    const found = key
      ? this.projects.get(key)
      : this.defaultProjectId
        ? this.projects.get(this.defaultProjectId)
        : this.projects.values().next().value;
    if (!found) return null;
    const now = Date.now();
    found.lastViewedAt = now;
    // Lazy first/stale sync when the user opens a project that was registered in the background
    if (found.info.kind === "github") {
      const health = found.control.getSyncHealth();
      const lastMs = health.lastSyncedAt ? Date.parse(health.lastSyncedAt) : 0;
      if (!lastMs || now - lastMs > 60_000) {
        void found.control.syncNow().catch(() => {});
      }
    }
    return found;
  }

  setDefaultProject(projectId: string): void {
    if (this.projects.has(projectId)) {
      this.defaultProjectId = projectId;
    }
  }

  async listProjects(): Promise<readonly ProjectSummary[]> {
    const summaries: ProjectSummary[] = [];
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
  startSmartSync(intervalMs = 60_000): void {
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      const now = Date.now();
      for (const managed of this.projects.values()) {
        const hasLiveAgent = managed.runtime.listLiveThreadExecutions(managed.tracker.scope).length > 0;
        const recentlyViewed = managed.lastViewedAt > 0 && now - managed.lastViewedAt <= ACTIVE_VIEW_WINDOW_MS;
        if (hasLiveAgent || recentlyViewed) {
          void managed.control.syncNow().catch(() => {});
        }
      }
    }, intervalMs);
    this.syncTimer.unref?.();
  }

  stopSmartSync(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  subscribe(listener: HubListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(event: HubEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  // ── Global Multi-Project MCP Routing ──────────────────────────────────────

  async getTaskForAgent(stepToken: string): Promise<{
    readonly card: BoardCardView;
    readonly stepId: string;
    readonly mode: ExecutionMode;
  }> {
    for (const managed of this.projects.values()) {
      if (managed.runtime.verifyStepToken(stepToken)) {
        return managed.control.getTaskForAgent(stepToken);
      }
    }
    throw new Error("Unauthorized or expired step capability token.");
  }

  async reportStatusFromAgent(input: {
    readonly stepToken: string;
    readonly status: "plan_ready" | "needs_you" | "ready_for_review" | "failed";
    readonly summary: string;
    readonly idempotencyKey: string;
    readonly planMarkdown?: string;
    readonly prUrl?: string;
  }): Promise<AgentReportResult> {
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

  close(): void {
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
