import {
  artifactLabel,
  planSend,
  stageLaneRefs,
  stageSnapshots,
  type SendPlan,
  type StageLaneRef,
  type StageSnapshot,
} from "./artifacts.ts";
import type { BoardLane } from "./stages.ts";
import type { AnyLaneId, BoardLaneView, CardArtifact, CustomLaneId, ExecutionStatus } from "./types.ts";

export interface DropCard {
  readonly displayLane: AnyLaneId;
  readonly lane: BoardLane;
  readonly status: ExecutionStatus;
  readonly hasWorktree: boolean;
  readonly hasOpenPr: boolean; // closed is lane === "done" (C11)
  /** Unmet dependency keys, e.g. ["#12"]. */
  readonly blockedBy: readonly string[];
  /** planMarkdown present and planRevision >= 1. */
  readonly hasLegacyPlan: boolean;
  readonly artifacts: readonly CardArtifact[];
  /** `exec.stageLaneId`: the last step ran in this stage (kept while the card is parked, C9). */
  readonly stageLaneId?: CustomLaneId | null;
}

export type DropConsequence =
  | { readonly kind: "reorder"; readonly rule: 0 }
  | { readonly kind: "legacy"; readonly rule: 1 | 3 | 8; readonly label?: string }
  | { readonly kind: "refused"; readonly rule: 2 | 3 | 4 | 8; readonly label: string }
  | {
      readonly kind: "review";
      readonly rule: 6;
      readonly label: string;
      readonly artifactId: string;
      readonly target: AnyLaneId;
    }
  | {
      readonly kind: "move";
      readonly rule: 5 | 7;
      readonly label: string;
      readonly importLegacyPlan: boolean;
      readonly offerStart: boolean;
      readonly approves: string | null;
      readonly confirm: boolean;
    }
  | {
      readonly kind: "launch_stage";
      readonly rule: 7;
      readonly label: string;
      readonly laneId: CustomLaneId;
      readonly send: SendPlan;
      readonly approves: string | null;
      readonly confirm: boolean;
    }
  | {
      readonly kind: "build";
      readonly rule: 8;
      readonly label: string;
      readonly target: AnyLaneId;
      readonly send: SendPlan;
      readonly approves: string | null;
      readonly confirm: boolean;
    };

const label = (a: CardArtifact): string => artifactLabel(a.stageKind, a.revision);
const labels = (xs: readonly CardArtifact[]): string => xs.map(label).join(", ");

/** "Add a Plan stage column" when the board has no Plan stage to point at (F4). */
export function planStageRefusal(lanes: readonly BoardLaneView[]): string {
  return stageLaneRefs(lanes).some((r) => r.stageKind === "plan") ? "Use the Plan stage" : "Add a Plan stage column";
}

/**
 * The latest approved artifact of each deleted column that `send` does not carry (C3 never walks a
 * deleted column). Shown as "spec v1 (column deleted) not sent", so it never vanishes silently.
 */
function deletedNotSent(
  all: readonly CardArtifact[],
  lanes: readonly BoardLaneView[],
  send: SendPlan,
  kinds: ReadonlySet<string>,
): readonly CardArtifact[] {
  const live = new Set<string>(lanes.map((l) => l.id));
  const sent = new Set<string>(send.send.map((a) => a.id));
  const byLane = new Map<string, CardArtifact>();
  for (const a of all) {
    if (live.has(a.laneId) || a.approvedAt === null || !kinds.has(a.stageKind)) continue;
    const cur = byLane.get(a.laneId);
    if (!cur || a.revision > cur.revision) byLane.set(a.laneId, a);
  }
  return [...byLane.values()].filter((a) => !sent.has(a.id));
}
const deletedPart = (a: CardArtifact): string => `${label(a)} (column deleted) not sent`;

const BUSY_LABEL: Partial<Record<ExecutionStatus, string>> = {
  starting: "Busy",
  running: "Busy",
  stopping: "Busy",
  needs_you: "Answer the agent first",
  orphaned: "Confirm stop first",
};

type TargetClass = "stage" | "park" | "plan_column" | "build_column" | "in_progress" | "in_review" | "done" | "queue";

function classify(target: AnyLaneId, lanes: readonly BoardLaneView[], stageIds: ReadonlySet<string>): TargetClass {
  if (target === "queue" || target === "in_progress" || target === "in_review" || target === "done") return target;
  if (stageIds.has(target)) return "stage";
  const view = lanes.find((l) => l.id === target);
  if (view?.onDrop === "plan") return "plan_column";
  if (view?.onDrop === "build") return "build_column";
  return "park";
}

/** Decides what dropping `card` on `target` does. Pure; rules are evaluated in the order 0, 1, 3, 2, 4, 5, 6, 7, 8 (C1). */
export function dropConsequence(card: DropCard, target: AnyLaneId, lanes: readonly BoardLaneView[]): DropConsequence {
  const refs = stageLaneRefs(lanes);
  const stageIds = new Set<string>(refs.map((r) => r.id));
  const pos = (id: AnyLaneId): number => lanes.findIndex((l) => l.id === id);
  const targetClass = classify(target, lanes, stageIds);
  const source: StageLaneRef | null = refs.find((r) => r.id === card.displayLane) ?? null;
  const hasArtifacts = card.artifacts.length > 0;

  // Rule 0
  if (target === card.displayLane) return { kind: "reorder", rule: 0 };

  // Rule 1
  if (targetClass === "queue") {
    // Orphaned (refused) and Done (reopens the issue) keep today's hints, which say so.
    if (card.status === "orphaned" || card.lane === "done") return { kind: "legacy", rule: 1 };
    const kept = refs
      .map((r) => stageSnapshots([r], card.artifacts).get(r.id)?.latest ?? null)
      .filter((a): a is CardArtifact => a !== null);
    // A live agent is stopped and the card stays where it is (plan: "Not adopted from round 6"): say so.
    const live = card.status === "starting" || card.status === "running" || card.status === "stopping";
    return kept.length > 0
      ? { kind: "legacy", rule: 1, label: `${live ? "Stop agent" : "Return to Queue"} · keeps ${labels(kept)}` }
      : { kind: "legacy", rule: 1 };
  }

  // Rule 3
  if (targetClass === "plan_column" && (hasArtifacts || source !== null)) {
    return { kind: "refused", rule: 3, label: planStageRefusal(lanes) };
  }
  if (
    targetClass === "park" ||
    targetClass === "plan_column" ||
    targetClass === "in_review" ||
    targetClass === "done" ||
    (card.lane === "in_review" && targetClass === "in_progress")
  ) {
    return { kind: "legacy", rule: 3 };
  }
  const buildTarget = targetClass === "in_progress" || targetClass === "build_column";
  if (buildTarget && source === null) {
    if (!hasArtifacts) return { kind: "legacy", rule: 3 };
    // C2: a card that left the stage flow is delegated to the legacy path. A parked stage step (C9)
    // has not left it: it keeps rule 8, so an unsent draft is named and confirmed.
    const parkedStage =
      (card.stageLaneId ?? null) !== null && !card.hasWorktree && !card.hasOpenPr && card.lane !== "done";
    if (card.lane !== "queue" && !parkedStage) return { kind: "legacy", rule: 8 };
  }

  // Rule 2
  const busy = BUSY_LABEL[card.status];
  if (busy !== undefined) return { kind: "refused", rule: 2, label: busy };

  // Rule 4
  if (targetClass === "stage" && (card.hasWorktree || card.hasOpenPr || card.lane === "done")) {
    return { kind: "refused", rule: 4, label: "Already building · revise in its T3 thread" };
  }

  const targetRef = targetClass === "stage" ? refs.find((r) => r.id === target)! : null;
  const sourcePos = source === null ? -1 : pos(source.id);
  const snapshotOf = (ref: StageLaneRef, all: readonly CardArtifact[]): StageSnapshot =>
    stageSnapshots([ref], all).get(ref.id)!;

  // Rule 5
  if (source !== null && targetRef !== null && pos(targetRef.id) < sourcePos) {
    const latest = snapshotOf(targetRef, card.artifacts).latest;
    const noun = targetRef.stageKind === "design" ? "spec" : "plan";
    return {
      kind: "move",
      rule: 5,
      label:
        latest === null
          ? `Move back to ${targetRef.label} · no ${noun} yet`
          : `Move back to ${targetRef.label} · shows ${label(latest)}`,
      importLegacyPlan: false,
      offerStart: latest === null,
      approves: null,
      confirm: false,
    };
  }

  // Rule 6
  let all = card.artifacts;
  let approves: string | null = null;
  let prefix = "";
  if (source !== null) {
    const forward = buildTarget || (targetRef !== null && pos(targetRef.id) > sourcePos);
    const snap = snapshotOf(source, card.artifacts);
    if (forward && snap.latest !== null) {
      const latest = snap.latest;
      if (snap.state === "stale" || snap.state === "unviewed") {
        return {
          kind: "review",
          rule: 6,
          label: `Review ${label(latest)} first`,
          artifactId: latest.id,
          target,
        };
      }
      if (snap.state === "viewed") {
        approves = latest.id;
        prefix = `Approve ${label(latest)} & `;
        all = card.artifacts.map((a) => (a.id === latest.id ? { ...a, approvedAt: a.viewedAt ?? "approved" } : a));
      }
    }
  }
  const approvedFlag = approves !== null;

  // Stage lanes strictly between the source and `endPos` (exclusive); every stage lane when the card is not in a stage.
  const between = (endPos: number): readonly StageLaneRef[] =>
    refs.filter((r) => pos(r.id) > sourcePos && pos(r.id) < endPos);

  // Rule 7
  if (targetRef !== null) {
    const snap = snapshotOf(targetRef, all);
    if (snap.latest !== null) {
      return {
        kind: "move",
        rule: 7,
        label: `${prefix}Move to ${targetRef.label} · ${
          snap.state === "stale" ? `${label(snap.latest)} stale` : `shows ${label(snap.latest)}`
        }`,
        importLegacyPlan: false,
        offerStart: false,
        approves,
        confirm: approvedFlag,
      };
    }
    if (card.hasLegacyPlan && targetRef.stageKind === "plan") {
      return {
        kind: "move",
        rule: 7,
        label: `${prefix}Move to ${targetRef.label} · imports plan as v1`,
        importLegacyPlan: true,
        offerStart: false,
        approves,
        confirm: approvedFlag,
      };
    }
    const left = refs.filter((r) => pos(r.id) < pos(targetRef.id));
    const send = planSend(left, all);
    const betweenIds = new Set<string>(between(pos(targetRef.id)).map((r) => r.id));
    const omitted = send.notSent.filter((n) => n.why !== "unlinked" && betweenIds.has(n.artifact.laneId));
    const deleted =
      targetRef.stageKind === "plan" ? deletedNotSent(all, lanes, send, new Set(["design"])) : [];
    const parts: string[] = [];
    if (send.send.length > 0) parts.push(`uses ${labels(send.send)}`);
    else if (targetRef.stageKind === "plan" && omitted.length === 0 && deleted.length === 0) parts.push("no spec");
    for (const n of omitted) {
      parts.push(`${label(n.artifact)} ${n.why === "draft" ? "draft not sent" : "stale, not sent"}`);
    }
    for (const a of deleted) parts.push(deletedPart(a));
    parts.push("agent, no worktree");
    const verb = targetRef.stageKind === "design" ? "designing" : "planning";
    return {
      kind: "launch_stage",
      rule: 7,
      label: `${prefix}Start ${verb} · ${parts.join(" · ")}`,
      laneId: targetRef.id,
      send,
      approves,
      confirm: approvedFlag || omitted.length > 0,
    };
  }

  // Rule 8
  if (card.blockedBy.length > 0) {
    return { kind: "refused", rule: 8, label: `Blocked by ${card.blockedBy.join(", ")}` };
  }
  const send = planSend(refs, all);
  const betweenRefs = between(Number.POSITIVE_INFINITY);
  const betweenIds = new Set<string>(betweenRefs.map((r) => r.id));
  const skips = betweenRefs.filter((r) => snapshotOf(r, all).latest === null);
  const headLabel = send.send.length > 0 ? label(send.send[send.send.length - 1]!) : "";
  const parts: string[] = [send.send.length > 0 ? `Build with ${labels(send.send)}` : "Build"];
  for (const r of skips) parts.push(`skips ${r.label}`);
  for (const n of send.notSent) {
    if (n.why === "draft") parts.push(`${label(n.artifact)} draft not sent`);
    else if (n.why === "stale") parts.push(`${label(n.artifact)} stale, not sent`);
    else parts.push(`${label(n.artifact)} not used by ${headLabel}`);
  }
  const deleted = deletedNotSent(all, lanes, send, new Set(["design", "plan"]));
  for (const a of deleted) parts.push(deletedPart(a));
  if (skips.length === 0 && send.notSent.length === 0 && deleted.length === 0) parts.push("creates worktree");
  const omitted = send.notSent.some((n) => n.why !== "unlinked" && betweenIds.has(n.artifact.laneId));
  return {
    kind: "build",
    rule: 8,
    label: `${prefix}${parts.join(" · ")}`,
    target,
    send,
    approves,
    confirm: omitted || approvedFlag,
  };
}
