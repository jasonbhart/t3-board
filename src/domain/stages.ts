import type { StageState } from "./artifacts.ts";
import type {
  AnyLaneId,
  BoardLaneView,
  CardExecution,
  CustomLaneAnchor,
  CustomLaneDropAction,
  CustomLaneId,
  CustomLaneRecord,
  IssuePullRequest,
  TrackerIssue,
  TransitionKey,
} from "./types.ts";

/**
 * Select the primary open PR for an issue, preferring:
 * 1. Ready (`!isDraft`) closing PR
 * 2. Any ready (`!isDraft`) open PR
 * 3. Draft (`isDraft`) closing PR
 * 4. Any open PR
 */
export function selectPrimaryOpenPr(
  pullRequests: readonly IssuePullRequest[],
): IssuePullRequest | undefined {
  const open = pullRequests.filter((pr) => pr.state === "open");
  if (open.length === 0) return undefined;
  return (
    open.find((pr) => !pr.isDraft && pr.isClosingPr) ??
    open.find((pr) => !pr.isDraft) ??
    open.find((pr) => pr.isClosingPr) ??
    open[0]
  );
}

export const BOARD_LANES = ["queue", "in_progress", "in_review", "done"] as const;
export type BoardLane = (typeof BOARD_LANES)[number];

export interface LaneDefinition {
  readonly id: BoardLane;
  readonly label: string;
}

export const LANE_DEFINITIONS: Readonly<Record<BoardLane, LaneDefinition>> = {
  queue: { id: "queue", label: "Queue" },
  in_progress: { id: "in_progress", label: "In Progress" },
  in_review: { id: "in_review", label: "In Review" },
  done: { id: "done", label: "Done" },
};

export function isBoardLane(value: string): value is BoardLane {
  return (BOARD_LANES as readonly string[]).includes(value);
}

export function isCustomLaneId(value: string): value is CustomLaneId {
  return /^custom:[a-z0-9_-]{3,40}$/.test(value);
}

export function isCustomLaneAnchor(value: string): value is CustomLaneAnchor {
  return value === "before_queue" || value === "after_queue" || value === "before_done";
}

export function isCustomLaneDropAction(value: string): value is CustomLaneDropAction {
  return value === "park" || value === "plan" || value === "build";
}

export function isTransitionKey(value: string): value is TransitionKey {
  return value === "plan" || value === "build" || value === "fix" || value === "resume";
}

/**
 * Check whether a card is eligible to be parked in a local custom column:
 * - Idle cards whose derived system lane is `queue`, OR
 * - Confirmed `stopped` cards with no open PR (e.g., paused while waiting on client input).
 * Live agents, open PRs, and closed/merged cards always stay in their authoritative system lanes.
 */
export function canParkCardInCustomLane(
  systemLane: BoardLane,
  issue: TrackerIssue,
  exec: CardExecution,
): boolean {
  if (systemLane === "queue" && exec.status === "idle") return true;
  const hasOpenPr = issue.pullRequests.some((pr) => pr.state === "open");
  if (exec.status === "stopped" && !hasOpenPr) {
    return true;
  }
  // C9: a finished stage step (no worktree, no PR) may be parked without losing its stage context.
  if (
    (exec.status === "plan_ready" || exec.status === "failed") &&
    exec.stageLaneId !== null &&
    exec.worktreePath === null &&
    !hasOpenPr &&
    systemLane !== "done"
  ) {
    return true;
  }
  return false;
}

/** Resolve presentation lane without mutating authoritative `deriveCardLane()`. */
export function resolveDisplayLane(
  systemLane: BoardLane,
  issue: TrackerIssue,
  exec: CardExecution,
  parkedLaneId: CustomLaneId | null,
  validCustomLaneIds: ReadonlySet<string>,
  stageLaneIds: ReadonlySet<string> = new Set(),
): AnyLaneId {
  // Stage placements are sticky (C11): they hold until a worktree, an open PR or Done takes over.
  if (parkedLaneId && stageLaneIds.has(parkedLaneId)) {
    const pinnedElsewhere =
      exec.worktreePath !== null ||
      issue.pullRequests.some((pr) => pr.state === "open") ||
      systemLane === "done";
    return pinnedElsewhere ? systemLane : parkedLaneId;
  }
  if (
    parkedLaneId &&
    validCustomLaneIds.has(parkedLaneId) &&
    canParkCardInCustomLane(systemLane, issue, exec)
  ) {
    return parkedLaneId;
  }
  return systemLane;
}

/** Combine the 4 built-in system lanes with anchored custom lanes in visual display order. */
export function buildOrderedBoardLanes(customLanes: readonly CustomLaneRecord[]): readonly BoardLaneView[] {
  const byAnchor = (anchor: CustomLaneAnchor): BoardLaneView[] =>
    customLanes
      .filter((l) => l.anchor === anchor)
      .sort((a, b) => a.position - b.position || a.id.localeCompare(b.id))
      .map((l) => ({
        id: l.id,
        label: l.label,
        kind: "custom" as const,
        anchor: l.anchor,
        onDrop: l.onDrop,
        instruction: l.instruction,
        stageKind: l.stageKind,
        artifactPath: l.artifactPath,
      }));

  const sys = (id: BoardLane): BoardLaneView => ({
    id,
    label: LANE_DEFINITIONS[id].label,
    kind: "system",
  });

  return [
    ...byAnchor("before_queue"),
    sys("queue"),
    ...byAnchor("after_queue"),
    sys("in_progress"),
    sys("in_review"),
    ...byAnchor("before_done"),
    sys("done"),
  ];
}

/** Safe literal placeholder substitution for custom transition/column instructions (no eval). */
export function interpolateInstruction(
  template: string,
  vars: {
    readonly issueKey: string;
    readonly issueTitle: string;
    readonly repo: string;
    readonly lane: string;
    readonly branch?: string | null;
  },
): string {
  return template
    .replaceAll("{{issue.key}}", vars.issueKey)
    .replaceAll("{{issue.title}}", vars.issueTitle)
    .replaceAll("{{repo}}", vars.repo)
    .replaceAll("{{lane}}", vars.lane)
    .replaceAll("{{branch}}", vars.branch ?? "")
    .trim();
}

/**
 * Derive a card's lane from authoritative tracker state + local execution state:
 * 1. Closed issue OR a merged *closing* PR -> `done` (never from a casual mention PR!)
 * 2. Active local execution (`starting`, `running`, `stopping`, `plan_ready`, `needs_you`,
 *    `failed`, `stopped`, `orphaned`) -> `in_progress`
 * 3. Ready (non-draft) open PR attached -> `in_review`
 * 4. Draft open PR attached -> `in_progress` (WIP; overrides `reportedPrUrl` fallback)
 * 5. Agent reported `reportedPrUrl` awaiting GitHub sync -> `in_review`
 * 6. Otherwise -> `queue`
 */
export function deriveCardLane(issue: TrackerIssue, exec: CardExecution): BoardLane {
  if (
    issue.state === "closed" ||
    issue.pullRequests.some((pr) => pr.state === "merged" && pr.isClosingPr)
  ) {
    return "done";
  }

  // Any active / waiting / failed / stopped / orphaned execution stays visibly in In Progress
  // (including `fix` runs, which automatically return to `in_review` once idle!)
  if (
    exec.status === "starting" ||
    exec.status === "running" ||
    exec.status === "stopping" ||
    exec.status === "plan_ready" ||
    exec.status === "needs_you" ||
    exec.status === "failed" ||
    exec.status === "stopped" ||
    exec.status === "orphaned"
  ) {
    return "in_progress";
  }

  const primaryOpenPr = selectPrimaryOpenPr(issue.pullRequests);
  if (primaryOpenPr) {
    return primaryOpenPr.isDraft ? "in_progress" : "in_review";
  }

  if (exec.reportedPrUrl) {
    return "in_review";
  }

  if (issue.projectStatus) {
    const mapped = mapExternalStatusToLane(issue.projectStatus);
    if (mapped) return mapped;
  }

  return "queue";
}

export function mapExternalStatusToLane(statusName: string): BoardLane | null {
  const key = statusName.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (key === "backlog" || key === "todo" || key === "queue" || key === "triage" || key === "ready") {
    return "queue";
  }
  if (key === "in_progress" || key === "building" || key === "planning" || key === "doing") {
    return "in_progress";
  }
  if (key === "in_review" || key === "code_review" || key === "review" || key === "ready_for_merge") {
    return "in_review";
  }
  if (key === "done" || key === "completed" || key === "closed" || key === "shipped") {
    return "done";
  }
  return null;
}

export type AttentionBucket = "needs_you" | "running" | "in_review" | "queue" | "done";

export function deriveAttentionBucket(
  issue: TrackerIssue,
  exec: CardExecution,
  stageState?: StageState,
): AttentionBucket {
  const lane = deriveCardLane(issue, exec);
  if (lane === "done") return "done";

  // Draft PR CI failures / conflicts are normal WIP noise and never alarm Needs You
  const readyOpenPrs = issue.pullRequests.filter((pr) => pr.state === "open" && !pr.isDraft);
  const prNeedsAttention = readyOpenPrs.some(
    (pr) =>
      pr.checksState === "failing" ||
      pr.reviewState === "changes_requested" ||
      pr.mergeable === "conflicting",
  );

  if (
    exec.status === "needs_you" ||
    (exec.status === "plan_ready" && stageState !== "approved" && stageState !== "stale") ||
    exec.status === "failed" ||
    exec.status === "orphaned" ||
    (prNeedsAttention && exec.status !== "running" && exec.status !== "starting")
  ) {
    return "needs_you";
  }

  if (exec.status === "starting" || exec.status === "running" || exec.status === "stopping") {
    return "running";
  }

  if (lane === "in_review") {
    return "in_review";
  }

  // Idle draft PRs appear quietly at the bottom of Now's In Review section rather than buried in Queue
  if (exec.status === "idle" && issue.pullRequests.some((pr) => pr.state === "open" && pr.isDraft)) {
    return "in_review";
  }

  // Intentional `stopped` stays visible in `in_progress` lane on Board without inflating the urgent Needs You badge
  return "queue";
}
