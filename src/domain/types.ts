import type { StageState } from "./artifacts.ts";
import type { DropConsequence } from "./dropConsequence.ts";
import type { AttentionBucket, BoardLane } from "./stages.ts";

export type CustomLaneId = `custom:${string}`;
export type AnyLaneId = BoardLane | CustomLaneId;
export type CustomLaneAnchor = "before_queue" | "after_queue" | "before_done";
export type CustomLaneDropAction = "park" | "plan" | "build";
export type TransitionKey = "plan" | "build" | "fix" | "resume";
export type StageKind = "design" | "plan";

export interface CustomLaneRecord {
  readonly id: CustomLaneId;
  readonly label: string;
  readonly anchor: CustomLaneAnchor;
  readonly position: number;
  readonly onDrop: CustomLaneDropAction;
  readonly instruction: string;
  readonly stageKind: StageKind | null;
  readonly artifactPath: string | null;
}

export interface BoardLaneView {
  readonly id: AnyLaneId;
  readonly label: string;
  readonly kind: "system" | "custom";
  readonly anchor?: CustomLaneAnchor;
  readonly onDrop?: CustomLaneDropAction;
  readonly instruction?: string;
  readonly stageKind?: StageKind | null;
  readonly artifactPath?: string | null;
}

export type ArtifactSource = "agent" | "legacy";

export interface CardArtifact {
  readonly id: string;
  readonly scope: string;
  readonly cardId: string;
  readonly laneId: CustomLaneId;
  readonly stageKind: StageKind;
  readonly revision: number;
  readonly markdown: string;
  readonly source: ArtifactSource;
  readonly feedback: string | null;
  readonly threadId: string | null;
  readonly threadUrl: string | null;
  readonly upstreamArtifactId: string | null;
  readonly viewedAt: string | null;
  readonly approvedAt: string | null;
  readonly createdAt: string;
}

export type TransitionInstructions = Readonly<Partial<Record<TransitionKey, string>>>;

export type TrackerKind = "github" | "memory";

export type DependencyVerificationState = "verified" | "unknown";

export interface IssueDependency {
  readonly id: string;
  readonly key: string;
  readonly repository: string;
  readonly title?: string;
  readonly state: "open" | "closed" | "unknown";
  readonly met: boolean;
}

export interface IssuePullRequest {
  /** Globally unique PR node ID (prevents cross-repo `#number` collisions). */
  readonly id: string;
  readonly number: number;
  readonly repository: string;
  readonly url: string;
  readonly title: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly author?: string | null;
  /** True only when GitHub marks this PR as closing the issue (`closedByPullRequestsReferences`). */
  readonly isClosingPr: boolean;
  /** True when the PR's head branch lives in a fork (not fetchable/pushable via `origin`). */
  readonly isFork?: boolean;
  readonly headRef: string | null;
  readonly headSha: string | null;
  readonly checksState: "pending" | "passing" | "failing" | "unknown";
  readonly reviewState: "pending" | "approved" | "changes_requested" | "unknown";
  readonly mergeable: "mergeable" | "conflicting" | "unknown";
  readonly updatedAt?: string | null;
  readonly mergedAt?: string | null;
  readonly closedAt?: string | null;
}

export interface PrFixContext {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly headRef: string;
  readonly headSha: string | null;
  readonly failingChecks: readonly string[];
  readonly reviewComments: readonly string[];
  readonly mergeable: IssuePullRequest["mergeable"];
}

/**
 * Read-only truth hydrated from the issue tracker (zero proprietary writes).
 */
export interface TrackerIssue {
  readonly id: string;
  readonly repoNodeId: string;
  readonly number: number;
  readonly key: string;
  readonly tracker: TrackerKind;
  readonly scope: string;
  readonly url: string | null;
  readonly title: string;
  readonly body: string;
  readonly state: "open" | "closed";
  readonly author?: string | null;
  readonly labels: readonly string[];
  readonly assignees: readonly string[];
  readonly projectStatus: string | null;
  readonly parentKey: string | null;
  readonly subIssueProgress: { readonly completed: number; readonly total: number } | null;
  readonly dependencyStatus: DependencyVerificationState;
  readonly dependenciesCheckedAt: string | null;
  readonly dependencies: readonly IssueDependency[];
  readonly pullRequests: readonly IssuePullRequest[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt?: string | null;
}

export type ExecutionMode = "plan" | "build" | "fix";

export type ExecutionStatus =
  | "idle"
  | "starting"
  | "running"
  | "stopping"
  | "plan_ready"
  | "needs_you"
  | "failed"
  | "stopped"
  | "orphaned";

export interface ExecutionEvent {
  readonly id: string;
  readonly at: string;
  readonly kind: "dispatched" | "status_report" | "stopped" | "approved" | "error" | "orphaned";
  readonly summary: string;
}

/**
 * Local-only Mission Control execution state persisted in SQLite.
 */
export interface CardExecution {
  readonly cardId: string;
  readonly status: ExecutionStatus;
  readonly mode: ExecutionMode | null;
  readonly stepId: string | null;
  readonly attempt: number;
  readonly summary: string | null;
  readonly planMarkdown: string | null;
  readonly planRevision: number;
  readonly approvedPlanRevision: number | null;
  readonly activeThreadId: string | null;
  readonly activeThreadUrl: string | null;
  readonly worktreePath: string | null;
  readonly branchName: string | null;
  readonly baseSha: string | null;
  readonly targetPrId: string | null;
  readonly targetPrNumber: number | null;
  readonly reportedPrUrl: string | null;
  readonly reportedPrAt: string | null;
  readonly stageLaneId: CustomLaneId | null;
  readonly stageKind: StageKind | null;
  readonly stageUpstreamArtifactId: string | null;
  readonly stageFeedback: string | null;
  readonly costUsd: number;
  readonly startedAt: string | null;
  readonly updatedAt: string;
  readonly events: readonly ExecutionEvent[];
}

export type PrRelationship = "closing" | "associated" | "reference";

export interface BoardCardView extends TrackerIssue {
  readonly pullRequests: readonly (IssuePullRequest & { readonly relationship: PrRelationship })[];
  readonly canPark: boolean;
  readonly primaryOpenPrId: string | null;
  readonly pendingPrUrl: string | null;
  /** Authoritative derived system lane (`queue` | `in_progress` | `in_review` | `done`). */
  readonly lane: BoardLane;
  /** Presentation lane (either `lane` or an eligible local custom column ID). */
  readonly displayLane: AnyLaneId;
  readonly attention: AttentionBucket;
  readonly priorityRank: number | null;
  readonly execution: CardExecution;
  /** Stage view for the stage lane the card is displayed in; null otherwise. */
  readonly stage: {
    readonly laneId: CustomLaneId;
    readonly kind: StageKind;
    readonly state: StageState;
    readonly latestRevision: number | null;
    readonly latestArtifactId: string | null;
  } | null;
  /** Number of artifact rows for this card. */
  readonly artifactCount: number;
  /**
   * What a drop on each board lane (except the card's own) would do, keyed by lane id.
   * Unlabeled `legacy` drops are omitted: the UI falls through to today's code for a missing entry.
   */
  readonly drops: Readonly<Record<string, DropView>>;
}

/** Artifact ids of a send plan, without the markdown (it would be repeated for every target). */
export interface DropSendView {
  readonly sendIds: readonly string[];
  readonly notSent: readonly { readonly id: string; readonly why: string }[];
}

type WithSendView<T> = T extends { readonly send: unknown } ? Omit<T, "send"> & { readonly send: DropSendView } : T;

/** `DropConsequence` as the board view and HTTP responses carry it. */
export type DropView = WithSendView<DropConsequence>;

export interface SyncHealth {
  readonly lastSyncedAt: string | null;
  readonly lastError: string | null;
  readonly rateLimitRemaining: number | null;
  readonly rateLimitResetAt: string | null;
  readonly issueCount: number;
  readonly viewerLogin: string | null;
  /** Total open issues on the tracker, when the sync only fetches a recent window of them. */
  readonly openIssuesTotal?: number | null;
  /** How many of the most recently updated open issues each sync fetches. */
  readonly openIssuesWindow?: number;
}
