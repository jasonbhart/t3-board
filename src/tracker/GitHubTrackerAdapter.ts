import { execFileSync } from "node:child_process";
import type {
  IssueDependency,
  IssuePullRequest,
  PrFixContext,
  SyncHealth,
  TrackerIssue,
} from "../domain/types.ts";
import type { RuntimeStore } from "../runtime/RuntimeStore.ts";
import type { CreateIssueInput, SyncOutcome, TrackerAdapter } from "./TrackerAdapter.ts";

export interface GitHubTrackerConfig {
  readonly owner: string;
  readonly repo: string;
  readonly token?: string;
  readonly runtimeStore: RuntimeStore;
  readonly fetchImpl?: typeof fetch;
}

interface GraphQlPrNode {
  readonly id?: string;
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly state: "OPEN" | "CLOSED" | "MERGED";
  readonly isDraft: boolean;
  readonly author?: { readonly login: string } | null;
  readonly headRefName: string | null;
  readonly headRefOid: string | null;
  readonly isCrossRepository?: boolean;
  readonly repository?: { readonly nameWithOwner: string } | null;
  readonly reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  readonly updatedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly closedAt?: string | null;
  readonly commits?: {
    readonly nodes?: readonly {
      readonly commit?: {
        readonly statusCheckRollup?: {
          readonly state?: "SUCCESS" | "PENDING" | "EXPECTED" | "FAILURE" | "ERROR";
        } | null;
      };
    }[];
  };
}

interface GraphQlIssueNode {
  readonly id: string;
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly state: "OPEN" | "CLOSED";
  readonly url: string;
  readonly author?: { readonly login: string } | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt?: string | null;
  readonly repository?: { readonly nameWithOwner: string } | null;
  readonly labels?: { readonly nodes?: readonly { readonly name: string }[] };
  readonly assignees?: { readonly nodes?: readonly { readonly login: string }[] };
  readonly closedByPullRequestsReferences?: {
    readonly nodes?: readonly (GraphQlPrNode | null)[];
  };
  readonly timelineItems?: {
    readonly nodes?: readonly ({
      readonly source?: GraphQlPrNode | null;
    } | null)[];
  };
}

interface GraphQlSyncResponse {
  readonly data?: {
    readonly viewer?: { readonly login: string };
    readonly rateLimit?: { readonly remaining: number; readonly resetAt: string };
    readonly repository?: {
      readonly id: string;
      readonly openIssues?: { readonly totalCount?: number; readonly nodes?: readonly (GraphQlIssueNode | null)[] };
      readonly closedIssues?: { readonly nodes?: readonly (GraphQlIssueNode | null)[] };
    };
  };
  readonly errors?: readonly { readonly message: string; readonly type?: string }[];
}

const API_BASE = "https://api.github.com";
/** Open issues fetched per sync (most recently updated first). Cards with local state are always re-fetched. */
const OPEN_ISSUES_WINDOW = 50;
const RATE_LIMIT_FLOOR = 50;
let cachedGhCliToken: string | null = null;
/** Process-wide GitHub GraphQL circuit breaker shared across all repos using the same token. */
let globalRateLimitResetMs = 0;

/** Reset process-wide rate-limit breaker (primarily for unit tests). */
export function resetGitHubRateLimitBreaker(): void {
  globalRateLimitResetMs = 0;
}

function formatResetTime(resetIso: string): string {
  const ms = Date.parse(resetIso);
  if (!Number.isFinite(ms)) return resetIso;
  const mins = Math.max(1, Math.ceil((ms - Date.now()) / 60_000));
  return `${new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} (~${mins}m)`;
}

function parseRateLimitResetIso(headers: Headers): string {
  const raw = headers.get("x-ratelimit-reset");
  const epochSec = raw ? Number.parseInt(raw, 10) : Number.NaN;
  if (Number.isFinite(epochSec) && epochSec > 0) {
    return new Date(epochSec * 1000).toISOString();
  }
  return new Date(Date.now() + 5 * 60_000).toISOString();
}

export function resolveGitHubToken(explicit?: string): string {
  const fromEnv = explicit ?? process.env["GITHUB_TOKEN"] ?? process.env["GH_TOKEN"];
  if (fromEnv && fromEnv.trim().length > 0) return fromEnv.trim();
  if (cachedGhCliToken) return cachedGhCliToken;
  try {
    const out = execFileSync("gh", ["auth", "token"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (out.length > 0) {
      cachedGhCliToken = out;
      return out;
    }
  } catch {
    // Fall through
  }
  throw new Error("GitHub token missing: set GITHUB_TOKEN / GH_TOKEN or run `gh auth login`.");
}

function mapChecksState(
  rollup?: "SUCCESS" | "PENDING" | "EXPECTED" | "FAILURE" | "ERROR" | null,
): IssuePullRequest["checksState"] {
  if (rollup === "SUCCESS") return "passing";
  if (rollup === "FAILURE" || rollup === "ERROR") return "failing";
  if (rollup === "PENDING" || rollup === "EXPECTED") return "pending";
  return "unknown";
}

function mapReviewState(
  decision?: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null,
): IssuePullRequest["reviewState"] {
  if (decision === "APPROVED") return "approved";
  if (decision === "CHANGES_REQUESTED") return "changes_requested";
  if (decision === "REVIEW_REQUIRED") return "pending";
  return "unknown";
}

function mapMergeable(m?: "MERGEABLE" | "CONFLICTING" | "UNKNOWN"): IssuePullRequest["mergeable"] {
  if (m === "MERGEABLE") return "mergeable";
  if (m === "CONFLICTING") return "conflicting";
  return "unknown";
}

function mergeFresherDependencies(incoming: TrackerIssue, latest?: TrackerIssue): TrackerIssue {
  if (
    latest &&
    latest.dependenciesCheckedAt &&
    (!incoming.dependenciesCheckedAt || latest.dependenciesCheckedAt > incoming.dependenciesCheckedAt)
  ) {
    return {
      ...incoming,
      dependencyStatus: latest.dependencyStatus,
      dependenciesCheckedAt: latest.dependenciesCheckedAt,
      dependencies: latest.dependencies,
    };
  }
  return incoming;
}

/**
 * Zero-pollution, single-batched-GraphQL GitHub adapter:
 * - Queries top 100 OPEN + 25 recently CLOSED issues in 1 GraphQL call.
 * - Uses `closedByPullRequestsReferences(last: 5, includeClosedPrs: true)` + `timelineItems(last: 5)` keyed by PR node ID.
 * - Scopes active card pinning strictly to this repository (`listActiveCardIds(scope)` + `node.repository.nameWithOwner` check).
 * - Merges fresher `verifyDependencies` state at snapshot publication so concurrent syncs never revert verified blockers.
 * - Fetches both top-level reviews AND inline diff `reviewThreads` in `fetchPrFixContext`.
 */
export class GitHubTrackerAdapter implements TrackerAdapter {
  readonly kind = "github" as const;
  readonly scope: string;

  private readonly owner: string;
  private readonly repo: string;
  private readonly token: string;
  private readonly runtime: RuntimeStore;
  private readonly fetchImpl: typeof fetch;
  private issuesById = new Map<string, TrackerIssue>();
  private openIssuesTotal: number | null = null;

  constructor(config: GitHubTrackerConfig) {
    this.owner = config.owner;
    this.repo = config.repo;
    this.scope = `${config.owner}/${config.repo}`;
    this.token = resolveGitHubToken(config.token);
    this.runtime = config.runtimeStore;
    this.fetchImpl = config.fetchImpl ?? fetch;

    for (const cached of this.runtime.loadSnapshot(this.scope)) {
      this.issuesById.set(cached.id, cached);
    }
  }

  async sync(options?: { readonly force?: boolean }): Promise<SyncOutcome> {
    // 1. Respect process-wide AND persisted SQLite rate-limit circuit breaker (unless explicit manual Refresh)
    if (!options?.force) {
      const storedSync = this.runtime.getSyncState(this.scope);
      const storedResetMs = storedSync.rateLimitResetAt ? Date.parse(storedSync.rateLimitResetAt) : 0;
      const activeResetMs = Math.max(
        globalRateLimitResetMs,
        storedSync.rateLimitRemaining !== null && storedSync.rateLimitRemaining <= RATE_LIMIT_FLOOR
          ? storedResetMs
          : 0,
      );
      if (activeResetMs > Date.now()) {
        const resetIso = new Date(activeResetMs).toISOString();
        const msg = `GitHub API rate limit reached — auto-sync paused until ${formatResetTime(resetIso)} (showing cached issues).`;
        this.runtime.recordRateLimit(this.scope, 0, resetIso, msg);
        return { changed: false, issues: [...this.issuesById.values()], health: this.getSyncHealth() };
      }
    }

    try {
      const res = await this.fetchImpl(`${API_BASE}/graphql`, {
        method: "POST",
        headers: this.baseHeaders(),
        body: JSON.stringify({
          query: BATCHED_ISSUES_QUERY,
          variables: { owner: this.owner, repo: this.repo },
        }),
      });
      if (!res.ok) {
        const bodyText = await res.text();
        if (res.status === 403 || res.status === 429 || /rate limit/i.test(bodyText)) {
          const resetIso = parseRateLimitResetIso(res.headers);
          globalRateLimitResetMs = Math.max(globalRateLimitResetMs, Date.parse(resetIso));
          const msg = `GitHub API rate limit reached — auto-sync paused until ${formatResetTime(resetIso)} (showing cached issues).`;
          this.runtime.recordRateLimit(this.scope, 0, resetIso, msg);
          return { changed: false, issues: [...this.issuesById.values()], health: this.getSyncHealth() };
        }
        throw new Error(`GitHub GraphQL sync failed (${res.status}): ${bodyText}`);
      }
      const payload = (await res.json()) as GraphQlSyncResponse;
      if (payload.errors && payload.errors.length > 0) {
        const combined = payload.errors.map((e) => e.message).join("; ");
        const isRateLimit = payload.errors.some(
          (e) => e.type === "RATE_LIMITED" || /rate limit/i.test(e.message),
        );
        if (isRateLimit) {
          const resetIso =
            payload.data?.rateLimit?.resetAt ?? parseRateLimitResetIso(res.headers);
          globalRateLimitResetMs = Math.max(globalRateLimitResetMs, Date.parse(resetIso));
          const msg = `GitHub API rate limit reached — auto-sync paused until ${formatResetTime(resetIso)} (showing cached issues).`;
          this.runtime.recordRateLimit(this.scope, 0, resetIso, msg);
          return { changed: false, issues: [...this.issuesById.values()], health: this.getSyncHealth() };
        }
        throw new Error(`GitHub GraphQL error: ${combined}`);
      }

      const rateLimitRemaining = payload.data?.rateLimit?.remaining ?? null;
      const rateLimitResetAt = payload.data?.rateLimit?.resetAt ?? null;
      if (rateLimitRemaining !== null && rateLimitRemaining > RATE_LIMIT_FLOOR) {
        globalRateLimitResetMs = 0;
      } else if (
        rateLimitRemaining !== null &&
        rateLimitRemaining <= RATE_LIMIT_FLOOR &&
        rateLimitResetAt
      ) {
        globalRateLimitResetMs = Math.max(globalRateLimitResetMs, Date.parse(rateLimitResetAt));
      }
      const viewerLogin = payload.data?.viewer?.login ?? null;
      const repo = payload.data?.repository;

      const byId = new Map<string, TrackerIssue>();
      const previousOpenTotal = this.openIssuesTotal;
      if (typeof repo?.openIssues?.totalCount === "number") this.openIssuesTotal = repo.openIssues.totalCount;
      if (repo) {
        const allNodes = [
          ...(repo.openIssues?.nodes ?? []),
          ...(repo.closedIssues?.nodes ?? []),
        ];
        for (const node of allNodes) {
          if (!node) continue;
          byId.set(node.id, this.mapGraphQlIssue(repo.id, node, this.issuesById.get(node.id)));
        }
      }

      // Pin active local cards strictly for THIS repository scope
      const activeIds = new Set(this.runtime.listActiveCardIds(this.scope));
      const missingActiveIds = [...activeIds].filter((id) => !byId.has(id));
      if (missingActiveIds.length > 0 && repo) {
        const extra = await this.fetchIssuesByNodeIds(repo.id, missingActiveIds).catch(() => []);
        for (const issue of extra) {
          byId.set(issue.id, issue);
        }
      }

      // If any active card couldn't be re-fetched, keep its existing cached copy rather than dropping it
      for (const id of activeIds) {
        if (!byId.has(id) && this.issuesById.has(id)) {
          byId.set(id, this.issuesById.get(id)!);
        }
      }

      // Re-merge any fresher dependency verification that completed while sync was awaiting network!
      for (const [id, incoming] of byId) {
        byId.set(id, mergeFresherDependencies(incoming, this.issuesById.get(id)));
      }

      const fetched = [...byId.values()];
      const digest = (list: readonly TrackerIssue[]) =>
        JSON.stringify(
          list
            .map((i) => [
              i.id,
              i.updatedAt,
              i.closedAt ?? null,
              i.author ?? null,
              i.state,
              i.assignees,
              i.dependencyStatus,
              i.pullRequests.map((p) => [
                p.id,
                p.state,
                p.isDraft,
                p.author ?? null,
                p.updatedAt ?? null,
                p.closedAt ?? null,
                p.mergedAt ?? null,
                p.isClosingPr,
                p.isFork ?? false,
                p.checksState,
                p.reviewState,
                p.mergeable,
              ]),
            ])
            .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
        );

      const changed =
        digest([...this.issuesById.values()]) !== digest(fetched) || previousOpenTotal !== this.openIssuesTotal;
      this.issuesById = byId;
      this.runtime.saveSnapshot(this.scope, fetched, {
        rateLimitRemaining,
        rateLimitResetAt,
        viewerLogin,
        preserveIds: activeIds,
      });

      return { changed, issues: fetched, health: this.getSyncHealth() };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.runtime.recordSyncError(this.scope, msg);
      throw err;
    }
  }

  async listIssues(): Promise<readonly TrackerIssue[]> {
    return [...this.issuesById.values()];
  }

  async getIssue(cardIdOrKey: string): Promise<TrackerIssue | null> {
    const direct = this.issuesById.get(cardIdOrKey);
    if (direct) return direct;
    const normalized = cardIdOrKey.trim().toLowerCase().replace(/^#/, "");
    for (const issue of this.issuesById.values()) {
      if (String(issue.number) === normalized || issue.key.toLowerCase() === cardIdOrKey.toLowerCase()) {
        return issue;
      }
    }
    return null;
  }

  async verifyDependencies(cardId: string): Promise<TrackerIssue | null> {
    const initial = await this.getIssue(cardId);
    if (!initial) return null;

    const deps: IssueDependency[] = [];
    let page = 1;
    let verifiedOk = true;
    try {
      while (page <= 10) {
        const res = await this.fetchImpl(
          `${API_BASE}/repos/${this.owner}/${this.repo}/issues/${initial.number}/dependencies/blocked_by?per_page=100&page=${page}`,
          { headers: this.baseHeaders() },
        );
        if (!res.ok) {
          verifiedOk = false;
          break;
        }
        const rows = (await res.json()) as readonly {
          readonly node_id?: string;
          readonly number: number;
          readonly title?: string;
          readonly state?: "open" | "closed";
          readonly repository_url?: string;
        }[];
        for (const r of rows) {
          const repoMatch = /\/repos\/([^/]+\/[^/]+)$/.exec(r.repository_url ?? "");
          const repoName = repoMatch?.[1] ?? this.scope;
          const st = r.state === "closed" ? "closed" : "open";
          deps.push({
            id: r.node_id ?? `${repoName}#${r.number}`,
            key: repoName === this.scope ? `#${r.number}` : `${repoName}#${r.number}`,
            repository: repoName,
            title: r.title,
            state: st,
            met: st === "closed",
          });
        }
        if (rows.length < 100) break;
        page++;
      }
    } catch {
      verifiedOk = false;
    }

    const latest = this.issuesById.get(initial.id) ?? initial;
    const now = new Date().toISOString();
    const merged: TrackerIssue = verifiedOk
      ? { ...latest, dependencyStatus: "verified", dependenciesCheckedAt: now, dependencies: deps }
      : { ...latest, dependencyStatus: "unknown", dependenciesCheckedAt: now };

    this.issuesById.set(merged.id, merged);
    this.runtime.upsertCachedIssue(this.scope, merged);
    return merged;
  }

  /** Targeted 1-call GraphQL fetch for failing checks, top-level reviews, AND inline diff reviewThreads. */
  async fetchPrFixContext(prNumber: number, prRepository?: string): Promise<PrFixContext | null> {
    let targetOwner = this.owner;
    let targetRepo = this.repo;
    if (prRepository && prRepository.includes("/")) {
      const [o, r] = prRepository.split("/");
      if (o && r) {
        targetOwner = o;
        targetRepo = r;
      }
    }
    const res = await this.fetchImpl(`${API_BASE}/graphql`, {
      method: "POST",
      headers: this.baseHeaders(),
      body: JSON.stringify({
        query: PR_FIX_CONTEXT_QUERY,
        variables: { owner: targetOwner, repo: targetRepo, number: prNumber },
      }),
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      readonly data?: {
        readonly repository?: {
          readonly pullRequest?: {
            readonly number: number;
            readonly url: string;
            readonly headRefName: string;
            readonly headRefOid: string | null;
            readonly mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
            readonly commits?: {
              readonly nodes?: readonly {
                readonly commit?: {
                  readonly statusCheckRollup?: {
                    readonly contexts?: {
                      readonly nodes?: readonly ({
                        readonly name?: string;
                        readonly context?: string;
                        readonly conclusion?: string;
                        readonly state?: string;
                      } | null)[];
                    };
                  } | null;
                };
              }[];
            };
            readonly reviews?: {
              readonly nodes?: readonly ({
                readonly state?: string;
                readonly body?: string;
                readonly author?: { readonly login?: string } | null;
              } | null)[];
            };
            readonly reviewThreads?: {
              readonly nodes?: readonly ({
                readonly isResolved?: boolean;
                readonly path?: string;
                readonly line?: number | null;
                readonly comments?: {
                  readonly nodes?: readonly ({
                    readonly body?: string;
                    readonly author?: { readonly login?: string } | null;
                  } | null)[];
                };
              } | null)[];
            };
          } | null;
        };
      };
    };

    const pr = payload.data?.repository?.pullRequest;
    if (!pr) return null;

    const failingChecks: string[] = [];
    for (const ctx of pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes ?? []) {
      if (!ctx) continue;
      const status = (ctx.conclusion ?? ctx.state ?? "").toUpperCase();
      if (status === "FAILURE" || status === "ERROR" || status === "TIMED_OUT") {
        failingChecks.push(`${ctx.name ?? ctx.context ?? "check"} (${status})`);
      }
    }

    const reviewComments: string[] = [];
    for (const rev of pr.reviews?.nodes ?? []) {
      if (!rev?.body?.trim()) continue;
      if (rev.state === "CHANGES_REQUESTED" || rev.state === "COMMENTED") {
        reviewComments.push(`@${rev.author?.login ?? "reviewer"} (${rev.state}): ${rev.body.trim().slice(0, 400)}`);
      }
    }
    for (const thread of pr.reviewThreads?.nodes ?? []) {
      if (!thread || thread.isResolved) continue;
      const loc = thread.path ? `${thread.path}${thread.line ? `:${thread.line}` : ""}` : "inline";
      for (const c of thread.comments?.nodes ?? []) {
        if (!c?.body?.trim()) continue;
        reviewComments.push(`@${c.author?.login ?? "reviewer"} [${loc}]: ${c.body.trim().slice(0, 400)}`);
      }
    }

    return {
      prNumber: pr.number,
      prUrl: pr.url,
      headRef: pr.headRefName,
      headSha: pr.headRefOid,
      failingChecks,
      reviewComments,
      mergeable: mapMergeable(pr.mergeable),
    };
  }

  async createIssue(input: CreateIssueInput): Promise<TrackerIssue> {
    const res = await this.fetchImpl(`${API_BASE}/repos/${this.owner}/${this.repo}/issues`, {
      method: "POST",
      headers: this.baseHeaders(),
      body: JSON.stringify({ title: input.title, body: input.body }),
    });
    if (!res.ok) {
      throw new Error(`GitHub create issue failed (${res.status}): ${await res.text()}`);
    }
    const created = (await res.json()) as {
      readonly node_id: string;
      readonly number: number;
      readonly title: string;
      readonly body: string | null;
      readonly state: "open" | "closed";
      readonly html_url: string;
      readonly user?: { readonly login?: string } | null;
      readonly created_at: string;
      readonly updated_at: string;
    };

    const issue: TrackerIssue = {
      id: created.node_id,
      repoNodeId: this.scope,
      number: created.number,
      key: `#${created.number}`,
      tracker: "github",
      scope: this.scope,
      url: created.html_url,
      title: created.title,
      body: created.body ?? "",
      state: created.state,
      author: created.user?.login ?? this.runtime.getSyncState(this.scope).viewerLogin ?? null,
      labels: [],
      assignees: [],
      projectStatus: null,
      parentKey: null,
      subIssueProgress: null,
      dependencyStatus: "verified",
      dependenciesCheckedAt: created.created_at,
      dependencies: [],
      pullRequests: [],
      createdAt: created.created_at,
      updatedAt: created.updated_at,
    };
    this.issuesById.set(issue.id, issue);
    this.runtime.upsertCachedIssue(this.scope, issue);
    return issue;
  }

  async setIssueState(cardId: string, state: "open" | "closed"): Promise<TrackerIssue> {
    const existing = await this.getIssue(cardId);
    if (!existing) throw new Error(`Issue not found: ${cardId}`);
    const res = await this.fetchImpl(
      `${API_BASE}/repos/${this.owner}/${this.repo}/issues/${existing.number}`,
      {
        method: "PATCH",
        headers: this.baseHeaders(),
        body: JSON.stringify({ state }),
      },
    );
    if (!res.ok) {
      throw new Error(`GitHub update issue state failed (${res.status}): ${await res.text()}`);
    }
    const patched = (await res.json()) as {
      readonly state?: "open" | "closed";
      readonly updated_at?: string;
      readonly closed_at?: string | null;
    };
    const latest = this.issuesById.get(existing.id) ?? existing;
    const nextState = patched.state === "closed" ? "closed" : "open";
    const updated: TrackerIssue = {
      ...latest,
      state: nextState,
      updatedAt: patched.updated_at ?? new Date().toISOString(),
      closedAt: nextState === "closed" ? (patched.closed_at ?? new Date().toISOString()) : null,
    };
    this.issuesById.set(updated.id, updated);
    this.runtime.upsertCachedIssue(this.scope, updated);
    return updated;
  }

  async markPullRequestReady(cardId: string, prId: string): Promise<TrackerIssue> {
    const existing = await this.getIssue(cardId);
    if (!existing) throw new Error(`Issue not found: ${cardId}`);
    const pr = existing.pullRequests.find((p) => p.id === prId);
    if (!pr) throw new Error(`Pull request not found on ${existing.key}: ${prId}`);
    if (pr.state !== "open") {
      throw new Error(`Cannot mark PR #${pr.number} ready: PR is ${pr.state}.`);
    }
    if (!pr.isDraft) return existing;

    const res = await this.fetchImpl(`${API_BASE}/graphql`, {
      method: "POST",
      headers: this.baseHeaders(),
      body: JSON.stringify({
        query: MARK_PR_READY_MUTATION,
        variables: { pullRequestId: pr.id },
      }),
    });
    if (!res.ok) {
      throw new Error(`GitHub mark PR ready failed (${res.status}): ${await res.text()}`);
    }
    const payload = (await res.json()) as {
      readonly data?: {
        readonly markPullRequestReadyForReview?: {
          readonly pullRequest?: { readonly id: string; readonly isDraft: boolean };
        };
      };
      readonly errors?: readonly { readonly message: string }[];
    };
    if (payload.errors && payload.errors.length > 0) {
      throw new Error(`GitHub GraphQL error: ${payload.errors.map((e) => e.message).join("; ")}`);
    }

    const latest = this.issuesById.get(existing.id) ?? existing;
    const confirmedDraft = payload.data?.markPullRequestReadyForReview?.pullRequest?.isDraft ?? false;
    const updated: TrackerIssue = {
      ...latest,
      pullRequests: latest.pullRequests.map((p) =>
        p.id === pr.id ? { ...p, isDraft: confirmedDraft } : p,
      ),
      updatedAt: new Date().toISOString(),
    };
    this.issuesById.set(updated.id, updated);
    this.runtime.upsertCachedIssue(this.scope, updated);
    return updated;
  }

  getSyncHealth(): SyncHealth {
    const st = this.runtime.getSyncState(this.scope);
    return {
      lastSyncedAt: st.lastSyncedAt,
      lastError: st.lastError,
      rateLimitRemaining: st.rateLimitRemaining,
      rateLimitResetAt: st.rateLimitResetAt,
      issueCount: this.issuesById.size,
      viewerLogin: st.viewerLogin,
      openIssuesTotal: this.openIssuesTotal,
      openIssuesWindow: OPEN_ISSUES_WINDOW,
    };
  }

  private async fetchIssuesByNodeIds(
    repoNodeId: string,
    ids: readonly string[],
  ): Promise<readonly TrackerIssue[]> {
    const res = await this.fetchImpl(`${API_BASE}/graphql`, {
      method: "POST",
      headers: this.baseHeaders(),
      body: JSON.stringify({ query: ISSUES_BY_IDS_QUERY, variables: { ids } }),
    });
    if (!res.ok) return [];
    const payload = (await res.json()) as {
      readonly data?: { readonly nodes?: readonly (GraphQlIssueNode | null)[] };
    };
    const out: TrackerIssue[] = [];
    for (const node of payload.data?.nodes ?? []) {
      if (!node || typeof node.number !== "number") continue;
      // STRICT repository isolation: reject nodes from any other repository!
      const nodeRepo = node.repository?.nameWithOwner;
      if (nodeRepo && nodeRepo.toLowerCase() !== this.scope.toLowerCase()) {
        continue;
      }
      out.push(this.mapGraphQlIssue(repoNodeId, node, this.issuesById.get(node.id)));
    }
    return out;
  }

  private mapGraphQlIssue(
    repoNodeId: string,
    node: GraphQlIssueNode,
    prev?: TrackerIssue,
  ): TrackerIssue {
    const prsById = new Map<string, IssuePullRequest>();

    const addPr = (src: GraphQlPrNode, isClosingPr: boolean) => {
      const repoName = src.repository?.nameWithOwner ?? this.scope;
      const prId = src.id ?? `${repoName}#${src.number}`;
      const existing = prsById.get(prId);
      const rollup = src.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
      prsById.set(prId, {
        id: prId,
        number: src.number,
        repository: repoName,
        url: src.url,
        title: src.title,
        state: src.state === "MERGED" ? "merged" : src.state === "CLOSED" ? "closed" : "open",
        isDraft: src.isDraft,
        author: src.author?.login ?? existing?.author ?? null,
        isClosingPr: isClosingPr || Boolean(existing?.isClosingPr),
        isFork: src.isCrossRepository ?? existing?.isFork ?? false,
        headRef: src.headRefName,
        headSha: src.headRefOid,
        checksState: mapChecksState(rollup),
        reviewState: mapReviewState(src.reviewDecision),
        mergeable: mapMergeable(src.mergeable),
        updatedAt: src.updatedAt ?? existing?.updatedAt ?? null,
        mergedAt: src.mergedAt ?? existing?.mergedAt ?? null,
        closedAt: src.closedAt ?? existing?.closedAt ?? null,
      });
    };

    for (const pr of node.closedByPullRequestsReferences?.nodes ?? []) {
      if (pr && typeof pr.number === "number") addPr(pr, true);
    }
    for (const item of node.timelineItems?.nodes ?? []) {
      const src = item?.source;
      if (src && typeof src.number === "number") addPr(src, false);
    }

    return {
      id: node.id,
      repoNodeId,
      number: node.number,
      key: `#${node.number}`,
      tracker: "github",
      scope: this.scope,
      url: node.url,
      title: node.title,
      body: node.body ?? "",
      state: node.state === "CLOSED" ? "closed" : "open",
      author: node.author?.login ?? prev?.author ?? null,
      labels: (node.labels?.nodes ?? []).map((l) => l.name),
      assignees: (node.assignees?.nodes ?? []).map((a) => a.login),
      projectStatus: prev?.projectStatus ?? null,
      parentKey: prev?.parentKey ?? null,
      subIssueProgress: prev?.subIssueProgress ?? null,
      dependencyStatus: prev?.dependencyStatus ?? "unknown",
      dependenciesCheckedAt: prev?.dependenciesCheckedAt ?? null,
      dependencies: prev?.dependencies ?? [],
      pullRequests: [...prsById.values()],
      createdAt: node.createdAt,
      updatedAt: node.updatedAt,
      closedAt: node.closedAt ?? null,
    };
  }

  private baseHeaders(): Record<string, string> {
    return {
      Authorization: `Bearer ${this.token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
      "User-Agent": "t3-board/0.1.0",
    };
  }
}

const PR_FIELDS_FRAGMENT = `
  id
  number
  url
  title
  state
  isDraft
  author { login }
  headRefName
  headRefOid
  isCrossRepository
  repository { nameWithOwner }
  reviewDecision
  mergeable
  updatedAt
  mergedAt
  closedAt
  commits(last: 1) {
    nodes {
      commit {
        statusCheckRollup { state }
      }
    }
  }
`;

const ISSUE_FIELDS_FRAGMENT = `
  id
  number
  title
  body
  state
  url
  author { login }
  createdAt
  updatedAt
  closedAt
  repository { nameWithOwner }
  labels(first: 10) { nodes { name } }
  assignees(first: 5) { nodes { login } }
  closedByPullRequestsReferences(last: 5, includeClosedPrs: true) {
    nodes { ${PR_FIELDS_FRAGMENT} }
  }
  timelineItems(last: 5, itemTypes: [CROSS_REFERENCED_EVENT]) {
    nodes {
      ... on CrossReferencedEvent {
        source {
          ... on PullRequest { ${PR_FIELDS_FRAGMENT} }
        }
      }
    }
  }
`;

const CLOSED_ISSUE_FIELDS_FRAGMENT = `
  id
  number
  title
  body
  state
  url
  author { login }
  createdAt
  updatedAt
  closedAt
  repository { nameWithOwner }
  labels(first: 5) { nodes { name } }
  assignees(first: 3) { nodes { login } }
  closedByPullRequestsReferences(last: 2, includeClosedPrs: true) {
    nodes {
      id
      number
      url
      title
      state
      isDraft
      author { login }
      updatedAt
      mergedAt
      closedAt
      repository { nameWithOwner }
    }
  }
`;

const BATCHED_ISSUES_QUERY = `
query($owner: String!, $repo: String!) {
  viewer { login }
  rateLimit { remaining resetAt }
  repository(owner: $owner, name: $repo) {
    id
    openIssues: issues(first: ${OPEN_ISSUES_WINDOW}, states: [OPEN], orderBy: { field: UPDATED_AT, direction: DESC }) {
      totalCount
      nodes { ${ISSUE_FIELDS_FRAGMENT} }
    }
    closedIssues: issues(first: 30, states: [CLOSED], orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { ${CLOSED_ISSUE_FIELDS_FRAGMENT} }
    }
  }
}
`;

const ISSUES_BY_IDS_QUERY = `
query($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on Issue { ${ISSUE_FIELDS_FRAGMENT} }
  }
}
`;

const MARK_PR_READY_MUTATION = `
mutation($pullRequestId: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $pullRequestId }) {
    pullRequest {
      id
      isDraft
    }
  }
}
`;

const PR_FIX_CONTEXT_QUERY = `
query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      number
      url
      headRefName
      headRefOid
      mergeable
      commits(last: 1) {
        nodes {
          commit {
            statusCheckRollup {
              contexts(last: 30) {
                nodes {
                  ... on CheckRun { name conclusion }
                  ... on StatusContext { context state }
                }
              }
            }
          }
        }
      }
      reviews(last: 10) {
        nodes {
          state
          body
          author { login }
        }
      }
      reviewThreads(last: 20) {
        nodes {
          isResolved
          path
          line
          comments(last: 5) {
            nodes {
              body
              author { login }
            }
          }
        }
      }
    }
  }
}
`;
