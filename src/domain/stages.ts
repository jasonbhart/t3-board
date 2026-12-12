import type { CardExecution, IssuePullRequest, TrackerIssue } from "./types.ts";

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

export function deriveAttentionBucket(issue: TrackerIssue, exec: CardExecution): AttentionBucket {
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
    exec.status === "plan_ready" ||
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
