function highest(rows) {
    let best = null;
    for (const r of rows)
        if (best === null || r.revision > best.revision)
            best = r;
    return best;
}
function laneRows(laneId, all) {
    return all.filter((a) => a.laneId === laneId);
}
function latestApprovedOf(rows) {
    return highest(rows.filter((a) => a.approvedAt !== null));
}
/** C5: stale when the upstream is not the highest approved revision of its own lane for the card. */
export function isArtifactStale(a, all) {
    if (a.upstreamArtifactId === null)
        return false;
    const upstream = all.find((x) => x.id === a.upstreamArtifactId);
    if (!upstream)
        return true;
    const best = latestApprovedOf(all.filter((x) => x.cardId === upstream.cardId && x.laneId === upstream.laneId));
    return best === null || best.id !== upstream.id;
}
export function deriveStageState(laneId, all) {
    const latest = highest(laneRows(laneId, all));
    if (latest === null)
        return "none";
    if (isArtifactStale(latest, all))
        return "stale";
    if (latest.approvedAt !== null)
        return "approved";
    if (latest.viewedAt !== null)
        return "viewed";
    return "unviewed";
}
export function stageSnapshots(stageLanes, all) {
    const out = new Map();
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
export function planSend(stageLanesLeftOfTarget, all) {
    const notSent = [];
    const skipped = [];
    let head = null;
    let headIndex = -1;
    for (let i = stageLanesLeftOfTarget.length - 1; i >= 0; i--) {
        const lane = stageLanesLeftOfTarget[i];
        const rows = laneRows(lane.id, all);
        const latest = highest(rows);
        if (latest === null) {
            skipped.push(lane.id);
            continue;
        }
        if (latest.approvedAt === null)
            notSent.push({ artifact: latest, why: "draft" });
        const approved = latestApprovedOf(rows);
        if (approved === null)
            continue;
        if (isArtifactStale(approved, all)) {
            notSent.push({ artifact: approved, why: "stale" });
            continue;
        }
        head = approved;
        headIndex = i;
        break;
    }
    if (head === null)
        return { send: [], notSent, skipped, headId: null };
    const send = [];
    const seen = new Set();
    let cur = head;
    while (cur && !seen.has(cur.id) && cur.approvedAt !== null && !isArtifactStale(cur, all)) {
        seen.add(cur.id);
        send.unshift(cur);
        cur = cur.upstreamArtifactId === null ? undefined : all.find((x) => x.id === cur.upstreamArtifactId);
    }
    for (let i = headIndex - 1; i >= 0; i--) {
        const approved = latestApprovedOf(laneRows(stageLanesLeftOfTarget[i].id, all));
        if (approved !== null && !seen.has(approved.id))
            notSent.push({ artifact: approved, why: "unlinked" });
    }
    return { send, notSent, skipped, headId: head.id };
}
export function artifactLabel(kind, revision) {
    return `${kind === "design" ? "spec" : "plan"} v${revision}`;
}
/** Stage lanes in board order. Accepts both `BoardLaneView[]` and `CustomLaneRecord[]`. */
export function stageLaneRefs(lanes) {
    const out = [];
    for (const l of lanes) {
        if (l.kind === "system" || !l.stageKind || !l.id.startsWith("custom:"))
            continue;
        out.push({ id: l.id, stageKind: l.stageKind, label: l.label });
    }
    return out;
}
