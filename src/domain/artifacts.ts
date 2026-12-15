import type { CardArtifact, CustomLaneId, StageKind } from "./types.ts";

export type StageState = "none" | "unviewed" | "viewed" | "approved" | "stale";

export interface StageLaneRef {
  readonly id: CustomLaneId;
  readonly stageKind: StageKind;
  readonly label: string;
}

export interface StageSnapshot {
  readonly laneId: CustomLaneId;
  readonly kind: StageKind;
  readonly state: StageState;
  /** Highest revision in the lane. */
  readonly latest: CardArtifact | null;
  /** Highest approved revision in the lane. */
  readonly latestApproved: CardArtifact | null;
}

export interface SendPlan {
  /** Oldest ancestor first, head last. */
  readonly send: readonly CardArtifact[];
  readonly notSent: readonly {
    readonly artifact: CardArtifact;
    readonly why: "draft" | "stale" | "unlinked";
  }[];
  /** Empty stage lanes walked past (C3). */
  readonly skipped: readonly CustomLaneId[];
  /** C4: id of the head, or null. */
  readonly headId: string | null;
}

/** Structural lane shape accepted by `stageLaneRefs` (`BoardLaneView` and `CustomLaneRecord` both fit). */
export interface StageLaneSource {
  readonly id: string;
  readonly label: string;
  readonly kind?: "system" | "custom";
  readonly stageKind?: StageKind | null;
}

function highest(rows: readonly CardArtifact[]): CardArtifact | null {
  let best: CardArtifact | null = null;
  for (const r of rows) if (best === null || r.revision > best.revision) best = r;
  return best;
}

function laneRows(laneId: CustomLaneId, all: readonly CardArtifact[]): readonly CardArtifact[] {
  return all.filter((a) => a.laneId === laneId);
}

function latestApprovedOf(rows: readonly CardArtifact[]): CardArtifact | null {
  return highest(rows.filter((a) => a.approvedAt !== null));
}

/** C5: stale when the upstream is not the highest approved revision of its own lane for the card. */
export function isArtifactStale(a: CardArtifact, all: readonly CardArtifact[]): boolean {
  if (a.upstreamArtifactId === null) return false;
  const upstream = all.find((x) => x.id === a.upstreamArtifactId);
  if (!upstream) return true;
  const best = latestApprovedOf(all.filter((x) => x.cardId === upstream.cardId && x.laneId === upstream.laneId));
  return best === null || best.id !== upstream.id;
}

export function deriveStageState(laneId: CustomLaneId, all: readonly CardArtifact[]): StageState {
  const latest = highest(laneRows(laneId, all));
  if (latest === null) return "none";
  if (isArtifactStale(latest, all)) return "stale";
  if (latest.approvedAt !== null) return "approved";
  if (latest.viewedAt !== null) return "viewed";
  return "unviewed";
}

export function stageSnapshots(
  stageLanes: readonly StageLaneRef[],
  all: readonly CardArtifact[],
): ReadonlyMap<CustomLaneId, StageSnapshot> {
  const out = new Map<CustomLaneId, StageSnapshot>();
  for (const lane of stageLanes) {
    const rows = laneRows(lane.id, all);
    out.set(lane.id, {
      laneId: lane.id,
      kind: lane.stageKind,
      state: deriveStageState(lane.id, all),
      latest: highest(rows),
      latestApproved: latestApprovedOf(rows),
    });
  }
  return out;
}

/** C3: find the head by walking stage lanes right to left, then follow lineage for ancestors. */
export function planSend(stageLanesLeftOfTarget: readonly StageLaneRef[], all: readonly CardArtifact[]): SendPlan {
  const notSent: { artifact: CardArtifact; why: "draft" | "stale" | "unlinked" }[] = [];
  const skipped: CustomLaneId[] = [];
  let head: CardArtifact | null = null;
  let headIndex = -1;

  for (let i = stageLanesLeftOfTarget.length - 1; i >= 0; i--) {
    const lane = stageLanesLeftOfTarget[i]!;
    const rows = laneRows(lane.id, all);
    const latest = highest(rows);
    if (latest === null) {
      skipped.push(lane.id);
      continue;
    }
    if (latest.approvedAt === null) notSent.push({ artifact: latest, why: "draft" });
    const approved = latestApprovedOf(rows);
    if (approved === null) continue;
    if (isArtifactStale(approved, all)) {
      notSent.push({ artifact: approved, why: "stale" });
      continue;
    }
    head = approved;
    headIndex = i;
    break;
  }

  if (head === null) return { send: [], notSent, skipped, headId: null };

  const send: CardArtifact[] = [];
  const seen = new Set<string>();
  let cur: CardArtifact | undefined = head;
  while (cur && !seen.has(cur.id) && cur.approvedAt !== null && !isArtifactStale(cur, all)) {
    seen.add(cur.id);
    send.unshift(cur);
    cur = cur.upstreamArtifactId === null ? undefined : all.find((x) => x.id === cur!.upstreamArtifactId);
  }

  for (let i = headIndex - 1; i >= 0; i--) {
    const approved = latestApprovedOf(laneRows(stageLanesLeftOfTarget[i]!.id, all));
    if (approved !== null && !seen.has(approved.id)) notSent.push({ artifact: approved, why: "unlinked" });
  }

  return { send, notSent, skipped, headId: head.id };
}

export function artifactLabel(kind: StageKind, revision: number): string {
  return `${kind === "design" ? "spec" : "plan"} v${revision}`;
}

/** Stage lanes in board order. Accepts both `BoardLaneView[]` and `CustomLaneRecord[]`. */
export function stageLaneRefs(lanes: readonly StageLaneSource[]): readonly StageLaneRef[] {
  const out: StageLaneRef[] = [];
  for (const l of lanes) {
    if (l.kind === "system" || !l.stageKind || !l.id.startsWith("custom:")) continue;
    out.push({ id: l.id as CustomLaneId, stageKind: l.stageKind, label: l.label });
  }
  return out;
}
