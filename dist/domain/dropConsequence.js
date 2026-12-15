import { artifactLabel, planSend, stageLaneRefs, stageSnapshots, } from "./artifacts.js";
const label = (a) => artifactLabel(a.stageKind, a.revision);
const labels = (xs) => xs.map(label).join(", ");
const BUSY_LABEL = {
    starting: "Busy",
    running: "Busy",
    stopping: "Busy",
    needs_you: "Answer the agent first",
    orphaned: "Confirm stop first",
};
function classify(target, lanes, stageIds) {
    if (target === "queue" || target === "in_progress" || target === "in_review" || target === "done")
        return target;
    if (stageIds.has(target))
        return "stage";
    const view = lanes.find((l) => l.id === target);
    if (view?.onDrop === "plan")
        return "plan_column";
    if (view?.onDrop === "build")
        return "build_column";
    return "park";
}
/** Decides what dropping `card` on `target` does. Pure; rules are evaluated in the order 0, 1, 3, 2, 4, 5, 6, 7, 8 (C1). */
export function dropConsequence(card, target, lanes) {
    const refs = stageLaneRefs(lanes);
    const stageIds = new Set(refs.map((r) => r.id));
    const pos = (id) => lanes.findIndex((l) => l.id === id);
    const targetClass = classify(target, lanes, stageIds);
    const source = refs.find((r) => r.id === card.displayLane) ?? null;
    const hasArtifacts = card.artifacts.length > 0;
    // Rule 0
    if (target === card.displayLane)
        return { kind: "reorder", rule: 0 };
    // Rule 1
    if (targetClass === "queue") {
        const kept = refs
            .map((r) => stageSnapshots([r], card.artifacts).get(r.id)?.latest ?? null)
            .filter((a) => a !== null);
        return kept.length > 0
            ? { kind: "legacy", rule: 1, label: `Return to Queue · keeps ${labels(kept)}` }
            : { kind: "legacy", rule: 1 };
    }
    // Rule 3
    if (targetClass === "plan_column" && (hasArtifacts || source !== null)) {
        return { kind: "refused", rule: 3, label: "Use the Plan stage" };
    }
    if (targetClass === "park" ||
        targetClass === "plan_column" ||
        targetClass === "in_review" ||
        targetClass === "done" ||
        (card.lane === "in_review" && targetClass === "in_progress")) {
        return { kind: "legacy", rule: 3 };
    }
    const buildTarget = targetClass === "in_progress" || targetClass === "build_column";
    if (buildTarget && source === null) {
        if (!hasArtifacts)
            return { kind: "legacy", rule: 3 };
        // C2: a card that left the stage flow is delegated to the legacy path.
        if (card.lane !== "queue")
            return { kind: "legacy", rule: 8 };
    }
    // Rule 2
    const busy = BUSY_LABEL[card.status];
    if (busy !== undefined)
        return { kind: "refused", rule: 2, label: busy };
    // Rule 4
    if (targetClass === "stage" && (card.hasWorktree || card.hasOpenPr || card.lane === "done")) {
        return { kind: "refused", rule: 4, label: "Already building · revise in its T3 thread" };
    }
    const targetRef = targetClass === "stage" ? refs.find((r) => r.id === target) : null;
    const sourcePos = source === null ? -1 : pos(source.id);
    const snapshotOf = (ref, all) => stageSnapshots([ref], all).get(ref.id);
    // Rule 5
    if (source !== null && targetRef !== null && pos(targetRef.id) < sourcePos) {
        const latest = snapshotOf(targetRef, card.artifacts).latest;
        const noun = targetRef.stageKind === "design" ? "spec" : "plan";
        return {
            kind: "move",
            rule: 5,
            label: latest === null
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
    let approves = null;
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
    const between = (endPos) => refs.filter((r) => pos(r.id) > sourcePos && pos(r.id) < endPos);
    // Rule 7
    if (targetRef !== null) {
        const snap = snapshotOf(targetRef, all);
        if (snap.latest !== null) {
            return {
                kind: "move",
                rule: 7,
                label: `${prefix}Move to ${targetRef.label} · ${snap.state === "stale" ? `${label(snap.latest)} stale` : `shows ${label(snap.latest)}`}`,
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
        const betweenIds = new Set(between(pos(targetRef.id)).map((r) => r.id));
        const omitted = send.notSent.filter((n) => n.why !== "unlinked" && betweenIds.has(n.artifact.laneId));
        const parts = [];
        if (send.send.length > 0)
            parts.push(`uses ${labels(send.send)}`);
        else if (targetRef.stageKind === "plan" && omitted.length === 0)
            parts.push("no spec");
        for (const n of omitted) {
            parts.push(`${label(n.artifact)} ${n.why === "draft" ? "draft not sent" : "stale, not sent"}`);
        }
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
    const betweenIds = new Set(betweenRefs.map((r) => r.id));
    const skips = betweenRefs.filter((r) => snapshotOf(r, all).latest === null);
    const headLabel = send.send.length > 0 ? label(send.send[send.send.length - 1]) : "";
    const parts = [send.send.length > 0 ? `Build with ${labels(send.send)}` : "Build"];
    for (const r of skips)
        parts.push(`skips ${r.label}`);
    for (const n of send.notSent) {
        if (n.why === "draft")
            parts.push(`${label(n.artifact)} draft not sent`);
        else if (n.why === "stale")
            parts.push(`${label(n.artifact)} stale, not sent`);
        else
            parts.push(`${label(n.artifact)} not used by ${headLabel}`);
    }
    if (skips.length === 0 && send.notSent.length === 0)
        parts.push("creates worktree");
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
